//! Typed postfix programs. Only fixed symbols and checked literals reach Metal.
use super::*;
use Format::*;

#[derive(PartialEq, Clone, Copy)]
pub(super) enum Ty {
    Scalar,
    Bool,
}
use Ty::*;

pub(super) fn expr(tokens: &[Value], scope: &[&str], expected: Ty) -> Result<String> {
    ensure!(
        (1..=32).contains(&tokens.len()),
        "expected 1–32 traversal tokens"
    );
    let mut stack: Vec<(Ty, String)> = vec![];
    for token in tokens {
        let Value::Register(op) = token else {
            stack.push((Scalar, read(token, &BTreeMap::new())?));
            continue;
        };
        if scope.contains(&op.as_str()) {
            stack.push((Scalar, op.clone()));
            continue;
        }
        let (input, output, symbol) = match op.as_str() {
            "add" => (Scalar, Scalar, "+"),
            "sub" => (Scalar, Scalar, "-"),
            "mul" => (Scalar, Scalar, "*"),
            "lt" => (Scalar, Bool, "<"),
            "gt" => (Scalar, Bool, ">"),
            "and" => (Bool, Bool, "&&"),
            "or" => (Bool, Bool, "||"),
            _ => anyhow::bail!("unknown tree operand {op}"),
        };
        let (b, r) = stack.pop().context("missing right operand")?;
        let (a, l) = stack.pop().context("missing left operand")?;
        ensure!(a == input && b == input, "invalid operands for {op}");
        let text = format!("({l}{symbol}({r}))");
        // Walks and queues may cross processors. Preserve the register boundary
        // before a following add, including the final acceleration.
        let text = if op == "mul" && scope.contains(&"vx") {
            format!("as_type<float>(min(as_type<uint>({text}),0xff7fffffu))")
        } else {
            text
        };
        stack.push((output, text));
    }
    ensure!(
        stack.len() == 1 && stack[0].0 == expected,
        "invalid tree expression result"
    );
    Ok(stack.pop().unwrap().1)
}

pub(super) fn lower(
    pass: &Pass,
    passes: &[Pass],
    slot: usize,
    prior: &[Stage],
    s: &mut Stage,
    body: &mut String,
    count: u32,
) -> Result<()> {
    let (input, kind) = match pass {
        Pass::BuildTree { input, .. } => (input, MortonIndices),
        Pass::Aggregate { input, .. } => (input, SparseTopology),
        Pass::Traverse { input, .. } => (input, SparseAggregate),
        _ => unreachable!(),
    };
    let k = prior
        .iter()
        .position(|p| p.name == *input && p.format == kind)
        .context("missing or mistyped sparse input")?;
    let parent = |index: usize, ty| {
        prior[index]
            .reads
            .iter()
            .copied()
            .find(|&j| prior[j].format == ty)
            .context("missing tree dependency")
    };
    let topology = match kind {
        SparseAggregate => parent(k, SparseTopology)?,
        SparseTopology => k,
        _ => slot,
    };
    let order = if kind == MortonIndices {
        k
    } else {
        parent(topology, MortonIndices)?
    };
    let offsets = parent(order, OffsetsU32)?;
    let depth = prior[offsets].elements.trailing_zeros() / 2;
    let levels: Vec<_> = (0..=depth).map(|d| count.min(1 << (2 * d))).collect();
    let capacity: u32 = levels.iter().sum();
    let particle = &["x", "y", "vx", "vy", "mass", "index"];
    let program = match pass {
        Pass::BuildTree { split, .. } => {
            s.reads.extend([order, offsets]);
            s.format = SparseTopology;
            s.elements = capacity;
            // Header: eight counts followed by eight aligned indirect argument triples.
            s.storage = 160 + 16 * capacity;
            for d in 1..=depth {
                s.indirect.insert(
                    d as usize,
                    Indirect {
                        buffer: slot,
                        offset: 32 + 16 * d,
                    },
                );
            }
            s.dispatches = levels;
            include_str!("split.metal").replace(
                "@split",
                &expr(split, &["population", "level", "size2"], Bool)?,
            )
        }
        Pass::Aggregate {
            weight,
            value,
            combine,
            ..
        } => {
            s.reads.extend([order, topology]);
            s.format = SparseAggregate;
            s.elements = capacity;
            s.storage = 32 * capacity;
            for d in 0..=depth {
                s.indirect.insert(
                    (depth - d) as usize,
                    Indirect {
                        buffer: topology,
                        offset: 32 + 16 * d,
                    },
                );
            }
            s.dispatches = levels.into_iter().rev().collect();
            let fold = match combine {
                Combine::Sum => "scalar+item",
                Combine::Min => "min(scalar,item)",
                Combine::Max => "max(scalar,item)",
            };
            include_str!("aggregate.metal")
                .replace("@fold", fold)
                .replace("@weight", &expr(weight, particle, Scalar)?)
                .replace("@value", &expr(value, particle, Scalar)?)
        }
        Pass::Traverse {
            accept,
            prune,
            softening,
            force,
            ..
        } => {
            ensure!(
                (0.01..=4096.).contains(softening),
                "invalid traversal softening"
            );
            s.reads.extend([order, topology, k]);
            let mut scope = vec![
                "population",
                "level",
                "size2",
                "distance2",
                "weight",
                "scalar",
                "dx",
                "dy",
                "x",
                "y",
                "mass",
                "vx",
                "vy",
                "index",
            ];
            let pred = expr(accept, &scope, Bool)?;
            let skip = if prune.is_empty() {
                "false".into()
            } else {
                expr(prune, &scope, Bool)?
            };
            scope.extend(["gx", "gy"]);
            // Direct sources evaluate the very same leaf programs as aggregation.
            let Pass::Aggregate { weight, value, .. } = &passes[k] else {
                unreachable!()
            };
            include_str!("traverse.metal")
                .replace("@accept", &pred)
                .replace("@prune", &skip)
                .replace("@eps", &format!("{:?}f", softening * softening))
                .replace("@weight", &expr(weight, particle, Scalar)?)
                .replace("@value", &expr(value, particle, Scalar)?)
                .replace("@fx", &expr(&force[0], &scope, Scalar)?)
                .replace("@fy", &expr(&force[1], &scope, Scalar)?)
        }
        _ => unreachable!(),
    };
    *body = program
        .replace("@depth", &format!("{depth}u"))
        .replace("@dst", &format!("b{slot}"))
        .replace("@top", &format!("b{topology}"))
        .replace("@order", &format!("b{order}"))
        .replace("@offsets", &format!("b{offsets}"))
        .replace("@agg", &format!("b{k}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn sparse_programs_check_domains_types_and_topology() {
        let graph = json!({"passes":[{"op":"histogram","name":"counts","depth":7},{"op":"scan","name":"offsets","input":"counts"},{"op":"scatter","name":"order","input":"offsets"},{"op":"build_tree","name":"tree","input":"order","split":["population",16,"gt"]},{"op":"aggregate","name":"nodes","input":"tree","weight":["mass"],"value":["mass"],"combine":"sum"},{"op":"traverse","name":"acceleration","input":"nodes","softening":48,"accept":["size2","distance2",0.36,"mul","lt"],"force":[["gx",8,"mul"],["gy",8,"mul"]]}]});
        let lower = |v| {
            serde_json::from_value::<Graph>(v)
                .unwrap()
                .lower(1280, 720, 100000)
        };
        let plan = lower(graph.clone()).unwrap();
        assert_eq!(plan.stages[3].indirect.len(), 7);
        assert_eq!(plan.stages[4].indirect.len(), 8);
        for d in 1..=7 {
            let build = &plan.stages[3].indirect[&d];
            let aggregate = &plan.stages[4].indirect[&(7 - d)];
            assert_eq!((build.buffer, build.offset), (3, 32 + 16 * d as u32));
            assert_eq!(
                (aggregate.buffer, aggregate.offset),
                (build.buffer, build.offset)
            );
        }
        assert!(!plan.shader.contains('@'));
        assert_eq!(
            plan.stages[3].dispatches,
            [1, 4, 16, 64, 256, 1024, 4096, 16384]
        );
        assert_eq!(
            plan.stages[4].dispatches,
            [16384, 4096, 1024, 256, 64, 16, 4, 1]
        );
        assert_eq!(plan.stages[5].reads, BTreeSet::from([2, 3, 4]));
        for (i, key, v) in [
            (3, "split", json!(["population"])),
            (3, "split", json!(["dx", 0, "gt"])),
            (4, "input", json!("order")),
            (4, "weight", json!(["mass", 1, "lt"])),
            (4, "value", json!(["x;return"])),
            (5, "accept", json!(["gx", 0, "gt"])),
            (5, "prune", json!(["x", "y", "and"])),
            (5, "force", json!([["add"], ["gy"]])),
            (5, "input", json!("tree")),
            (5, "softening", json!(0)),
        ] {
            let mut bad = graph.clone();
            bad["passes"][i][key] = v;
            assert!(lower(bad).is_err(), "{i} {key}");
        }
    }
}
