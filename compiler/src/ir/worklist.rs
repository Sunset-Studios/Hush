//! A round gathers from the previous vertex values, then commits its
//! candidates in a separate encoder. Queue entries never cross a tick.
use super::*;
use sparse::{Ty::*, expr};

fn pair(v: &[Vec<Value>; 2], scope: &[&str]) -> Result<String> {
    Ok(format!(
        "float2({},{})",
        expr(&v[0], scope, Scalar)?,
        expr(&v[1], scope, Scalar)?
    ))
}

pub(super) fn lower(
    pass: &Pass,
    slot: usize,
    prior: &[Stage],
    s: &mut Stage,
    body: &mut String,
) -> Result<()> {
    let n = s.threads;
    let mut scope = vec![
        "index", "x", "y", "vx", "vy", "mass", "time", "hx", "hy", "age",
    ];
    if let Pass::Heap {
        update,
        live,
        capacity,
        ..
    } = pass
    {
        let enabled = if live.is_empty() {
            "true".into()
        } else {
            expr(live, &scope, Bool)?
        };
        let next = pair(update, &scope)?;
        s.format = Format::HeapState;
        let cap = capacity.unwrap_or(n);
        ensure!((1..=n).contains(&cap), "invalid persistent heap capacity");
        s.elements = cap;
        s.storage = 16 * (cap + 1) + 4 * (n + cap + 2);
        s.dispatches = vec![n, cap, n];
        *body = include_str!("heap.metal")
            .replace("@capacity", &format!("{cap}u"))
            .replace("@dst", &format!("b{slot}"))
            .replace("@live", &enabled)
            .replace("@update", &next);
        return Ok(());
    }
    if matches!(pass, Pass::Edges { .. }) {
        return arena::allocate(pass, slot, prior, s, body);
    }
    let Pass::Iterate {
        input,
        heap,
        base,
        rounds,
        seed,
        enqueue,
        keep,
        update,
        output,
        ..
    } = pass
    else {
        unreachable!()
    };
    ensure!((1..=8).contains(rounds), "expected 1–8 queue rounds");
    let find = |name: &str, ty| {
        prior
            .iter()
            .position(|p| p.name == name && p.format == ty)
            .with_context(|| format!("missing or mistyped queue input {name}"))
    };
    let edges = find(input, Format::Adjacency)?;
    let state = find(heap, Format::HeapState)?;
    s.reads.extend([edges, state]);
    let mut extra = String::new();
    if let Some(name) = base {
        let k = find(name, Format::ParticleF32x2)?;
        s.reads.insert(k);
        scope.extend(["u", "v"]);
        extra = format!("float u=b{k}[id].x,v=b{k}[id].y;");
    }
    // Float2 candidate/output array, 8 indirect argument records, membership
    // bits per vertex and two alternating queues with at most n entries.
    s.storage = 4 * (5 * n + 32);
    s.dispatches.push(n);
    for r in 0..*rounds {
        for _ in 0..2 {
            s.indirect.insert(
                s.dispatches.len(),
                Indirect {
                    buffer: slot,
                    offset: 8 * n + 16 * r,
                },
            );
            s.dispatches.push(n);
        }
    }
    s.dispatches.push(n);
    scope.push("degree");
    let start = expr(seed, &scope, Bool)?;
    let result = pair(output, &scope)?;
    scope.extend(["sx", "sy", "weights", "round"]);
    let next = pair(update, &scope)?;
    scope.extend(["nx", "ny"]);
    let again = if keep.is_empty() {
        "true".into()
    } else {
        expr(keep, &scope, Bool)?
    };
    *body = include_str!("iterate.metal")
        .replace("@rounds", &format!("{rounds}u"))
        .replace(
            "@self",
            if matches!(enqueue, Enqueue::Neighbors) {
                "false"
            } else {
                "true"
            },
        )
        .replace(
            "@neighbors",
            if matches!(enqueue, Enqueue::SelfOnly) {
                "false"
            } else {
                "true"
            },
        )
        .replace("@extra", &extra)
        .replace("@seed", &start)
        .replace("@output", &result)
        .replace("@update", &next)
        .replace("@keep", &again)
        .replace("@edges", &format!("b{edges}"))
        .replace("@capacity", &format!("{}u", prior[state].elements))
        .replace("@heap", &format!("b{state}"))
        .replace("@dst", &format!("b{slot}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn typecheck_and_schedule() {
        let graph = json!({"passes":[
            {"op":"heap","name":"state","update":[["hx"],["vy"]]},
            {"op":"edges","name":"links","degree":[1],"target":["index"],"weight":[1],"capacity":129},
            {"op":"iterate","name":"out","input":"links","heap":"state","rounds":8,
             "seed":["age",0,"gt"],"enqueue":"self_only","update":[["sx"],["hy"]],"output":[["hx"],["hy"]]}
        ]});
        let lower = |v| {
            serde_json::from_value::<Graph>(v)
                .unwrap()
                .lower(512, 512, 129)
        };
        let plan = lower(graph.clone()).unwrap();
        let stage = &plan.stages[2];
        assert_eq!(stage.dispatches.len(), 18);
        assert_eq!(stage.indirect.len(), 16);
        assert_eq!(stage.reads, BTreeSet::from([0, 1]));
        for r in 0..8 {
            for phase in [1 + 2 * r, 2 + 2 * r] {
                assert_eq!(stage.indirect[&phase].offset, 8 * 129 + 16 * r as u32);
            }
        }
        for (i, key, value) in [
            (0, "capacity", json!(130)),
            (0, "live", json!(["hx"])),
            (1, "degree", json!([])),
            (1, "target", json!(["untrusted"])),
            (2, "rounds", json!(9)),
            (2, "rounds", json!(0)),
            (2, "seed", json!(["sx", 0, "gt"])),
            (2, "heap", json!("links")),
            (2, "base", json!("state")),
            (2, "update", json!([["nx"], ["ny"]])),
        ] {
            let mut bad = graph.clone();
            bad["passes"][i][key] = value;
            assert!(lower(bad).is_err(), "{i} {key}");
        }
        let mut bad = graph;
        let mut other = bad["passes"][2].clone();
        other["name"] = json!("second");
        bad["passes"].as_array_mut().unwrap().push(other);
        assert!(lower(bad).is_err());
    }
}
