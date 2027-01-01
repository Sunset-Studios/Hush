//! Frame-local record arenas. A stable (owner, ordinal) addresses each
//! record independently of the order of SIMD group reservations.
use super::*;
use sparse::{Ty::*, expr};

pub(super) fn allocate(
    pass: &Pass,
    slot: usize,
    prior: &[Stage],
    s: &mut Stage,
    body: &mut String,
) -> Result<()> {
    let edge_fields;
    let (capacity, input, filter, length, fields, wrap) = match pass {
        Pass::Edges {
            degree,
            target,
            weight,
            capacity,
            wrap,
            ..
        } => {
            ensure!(!degree.is_empty(), "missing edge degree");
            edge_fields = BTreeMap::from([
                ("target".into(), target.clone()),
                ("weight".into(), weight.clone()),
            ]);
            (capacity, &None, &[][..], degree, &edge_fields, Some(*wrap))
        }
        Pass::Arena {
            capacity,
            input,
            filter,
            length,
            fields,
            ..
        } => (capacity, input, filter.as_slice(), length, fields, None),
        _ => unreachable!(),
    };
    ensure!(
        (1..=1_000_000).contains(capacity) && (1..=8).contains(&fields.len()),
        "invalid arena capacity or field count"
    );
    let mut scope = vec!["x", "y", "vx", "vy", "index", "mass", "time"];
    let mut source = String::new();
    if wrap.is_some() {
        scope.push("count");
        source = "float count=float(c.count);".into();
    }
    if let Some(name) = input {
        let k = prior
            .iter()
            .position(|p| p.name == *name && p.format == Format::ParticleF32x2)
            .context("arena requires a particle float2 input")?;
        s.reads.insert(k);
        scope.extend(["u", "v"]);
        source = format!("float u=b{k}[i].x,v=b{k}[i].y;");
    }
    let predicate = if filter.is_empty() {
        "true".into()
    } else {
        expr(filter, &scope, Bool)?
    };
    if let [Value::Number(n)] = length.as_slice() {
        ensure!(
            (0.0..=64.0).contains(n) && n.fract() == 0.0,
            "invalid literal record length"
        );
    }
    let size = if length.is_empty() {
        "1.f".into()
    } else {
        expr(length, &scope, Scalar)?
    };
    scope.push("ordinal");
    let mut stores = String::new();
    for (j, (name, tokens)) in fields.iter().enumerate() {
        ensure!(
            crate::spec::identifier(name) && !scope.contains(&name.as_str()),
            "invalid arena field {name}"
        );
        s.fields.push(name.clone());
        let value = expr(tokens, &scope, Scalar)?;
        if let Some(wrap) = wrap.filter(|_| name == "target") {
            // Integer identities are exactly representable in this range.
            writeln!(
                stores,
                "float dest={value};
                if(!(abs(dest)<=16777216.f && floor(dest)==dest)){{fault(stats);return;}}"
            )?;
            if wrap {
                stores += "dest=float((int(dest)%int(c.count)+int(c.count))%int(c.count));";
            }
            stores += "if(!(dest>=0 && dest<float(c.count))){fault(stats);return;}
                atomic_store_explicit(record+2,uint(dest),memory_order_relaxed);";
            continue;
        }
        writeln!(
            stores,
            "float field{j}={value};
            if(!isfinite(field{j})){{fault(stats);return;}}
            atomic_store_explicit(record+{},as_type<uint>(field{j}),memory_order_relaxed);",
            j + 2
        )?;
    }
    let stride = 2 + fields.len() as u32;
    s.format = if wrap.is_some() {
        Format::Adjacency
    } else {
        Format::Records
    };
    s.elements = *capacity;
    s.storage = 4 * (4 + 2 * s.threads + stride * capacity);
    s.dispatches = vec![s.threads, 1];
    *body = include_str!("arena.metal")
        .replace("@dst", &format!("b{slot}"))
        .replace("@capacity", &format!("{capacity}u"))
        .replace("@stride", &format!("{stride}u"))
        .replace("@source", &source)
        .replace("@filter", &predicate)
        .replace("@length", &size)
        .replace("@stores", &stores);
    Ok(())
}

pub(super) fn bind(
    k: usize,
    prior: &[Stage],
    body: &mut String,
    regs: &mut BTreeMap<String, String>,
) -> Result<()> {
    let fields = &prior[k].fields;
    writeln!(
        body,
        "if(i>=b{k}[3] || atomic_load_explicit(stats+1,memory_order_relaxed))return;
        if(i%128u==0)atomic_fetch_add_explicit(stats+7,1u,memory_order_relaxed);
        device const uint *record=b{k}+4+2*c.count+i*{}u;
        i=record[0];",
        fields.len() + 2
    )?;
    register("ordinal", "float(record[1])".into(), regs, body)?;
    for (j, name) in fields.iter().enumerate() {
        register(
            name,
            format!("as_type<float>(record[{}])", j + 2),
            regs,
            body,
        )?;
    }
    Ok(())
}

pub(super) fn lookup(
    step: &Instruction,
    k: usize,
    s: &Stage,
    owner: &str,
    regs: &BTreeMap<String, String>,
    body: &mut String,
    n: usize,
) -> Result<String> {
    let len = format!("b{k}[5+2*{owner}]");
    let Instruction::Get(_, _, field, _, element) = step else {
        return Ok(format!("float({len})"));
    };
    let j = s
        .fields
        .iter()
        .position(|f| f == field)
        .context("unknown record field")?;
    if let Value::Number(n) = element {
        ensure!(
            (0.0..64.0).contains(n) && n.fract() == 0.0,
            "invalid literal record ordinal"
        );
    }
    let ord = read(element, regs)?;
    writeln!(body,"float element{n}={ord};
        if(!(element{n}>=0 && element{n}<float({len}) && floor(element{n})==element{n})){{fault(stats);return;}}")?;
    Ok(format!(
        "as_type<float>(b{k}[4+2*c.count+(b{k}[4+2*{owner}]+uint(element{n}))*{}u+{}u])",
        s.fields.len() + 2,
        j + 2
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn records_require_typed_fields_and_matching_dispatch() {
        let spec = json!({"passes":[
            {"op":"arena","name":"jobs","capacity":300,"fields":{"charge":["mass"]}},
            {"op":"dispatch","name":"output","input":"jobs","steps":[["store","index","charge",0]]}
        ]});
        let lower = |v| {
            serde_json::from_value::<Graph>(v)
                .unwrap()
                .lower(640, 480, 200)
        };
        let plan = lower(spec.clone()).unwrap();
        assert_eq!(plan.stages[0].storage, 4 * (4 + 400 + 900));
        assert_eq!(plan.stages[1].indirect[&0].buffer, 0);
        for (i, key, val) in [
            (0, "capacity", json!(0)),
            (0, "capacity", json!(1000001)),
            (0, "length", json!([65])),
            (0, "length", json!([1.5])),
            (0, "fields", json!({"index":[1]})),
            (0, "fields", json!({"charge":["u"]})),
            (0, "filter", json!(["x"])),
            (1, "input", json!("output")),
            (
                1,
                "steps",
                json!([
                    ["get", "q", "jobs", "charge", 0, 64],
                    ["store", "index", "q", 0]
                ]),
            ),
            (
                1,
                "steps",
                json!([
                    ["get", "q", "jobs", "missing", 0, 0],
                    ["store", "index", "q", 0]
                ]),
            ),
            (
                1,
                "steps",
                json!([["load", "a", "b", "jobs", 0], ["store", "index", "a", "b"]]),
            ),
        ] {
            let mut bad = spec.clone();
            bad["passes"][i][key] = val;
            assert!(lower(bad).is_err(), "{i} {key}");
        }
    }
}
