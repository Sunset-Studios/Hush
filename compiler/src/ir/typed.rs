//! Persistent, schema-defined pools. Record words keep exact integer bits.
//! Only compiler-generated identifiers and checked constants reach Metal.
use super::*;

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
pub enum Scalar {
    F32,
    U32,
    I32,
    Bool,
}
use Scalar::*;
impl Scalar {
    pub fn code(self) -> u8 {
        match self {
            F32 => 1,
            U32 => 2,
            I32 => 3,
            Bool => 4,
        }
    }
    fn metal(self) -> &'static str {
        match self {
            F32 => "float",
            U32 => "uint",
            I32 => "int",
            Bool => "bool",
        }
    }
    fn load(self, v: String) -> String {
        if self == Bool {
            format!("({v}!=0u)")
        } else {
            format!("as_type<{}>({v})", self.metal())
        }
    }
    fn store(self, v: &str) -> String {
        if self == Bool {
            format!("uint({v})")
        } else {
            format!("as_type<uint>({v})")
        }
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Token {
    Call { call: String },
    Unsigned { u32: u32 },
    Signed { i32: i32 },
    Flag(bool),
    V(Value),
}
pub type Expr = Vec<Token>;
pub type Assignments = BTreeMap<String, control::Program>;
#[path = "control.rs"]
mod control;
#[path = "schema.rs"]
mod schema;
pub use schema::Schema;
type Variables = BTreeMap<String, (Scalar, String)>;
pub(super) type Functions = BTreeMap<String, (usize, Vec<Scalar>, Scalar)>;
#[derive(Clone, Default)]
struct Env {
    vars: Variables,
    functions: Functions,
}
impl std::ops::Deref for Env {
    type Target = Variables;
    fn deref(&self) -> &Variables {
        &self.vars
    }
}
impl std::ops::DerefMut for Env {
    fn deref_mut(&mut self) -> &mut Variables {
        &mut self.vars
    }
}
impl FromIterator<(String, (Scalar, String))> for Env {
    fn from_iter<I: IntoIterator<Item = (String, (Scalar, String))>>(i: I) -> Self {
        Self {
            vars: i.into_iter().collect(),
            ..Default::default()
        }
    }
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Function {
    name: String,
    params: Vec<Scalar>,
    result: Scalar,
    body: control::Program,
}

pub(super) fn functions(defs: &[Function], shader: &mut String) -> Result<Functions> {
    ensure!(defs.len() <= 16, "too many GPU functions");
    let mut env = Env::default();
    let mut costs = BTreeMap::new();
    for (j, f) in defs.iter().enumerate() {
        // Bound expanded work too. A short chain of nested calls inside
        // loops could otherwise multiply the per-function iteration caps.
        let mut cost = 0usize;
        f.body.visit(1, &mut |tokens, weight| {
            for token in tokens {
                let ops = match token {
                    Token::Call { call } => costs.get(call).copied().unwrap_or(1),
                    _ => 1,
                };
                cost = cost.saturating_add(weight.saturating_mul(ops));
            }
        });
        ensure!(cost <= 4096, "expanded function exceeds GPU work budget");
        costs.insert(f.name.clone(), cost);
        ensure!(
            crate::spec::identifier(&f.name)
                && !env.functions.contains_key(&f.name)
                && f.params.len() <= 8,
            "invalid GPU function {}",
            f.name
        );
        env.vars.clear();
        let mut args = vec![];
        for (i, t) in f.params.iter().enumerate() {
            args.push(format!("{} arg{i}", t.metal()));
            env.insert(format!("arg{i}"), (*t, format!("arg{i}")));
        }
        writeln!(
            shader,
            "inline {} userFn{j}({}){{ {} result;",
            f.result.metal(),
            args.join(","),
            f.result.metal()
        )?;
        f.body.emit(shader, "result", f.result, &env, 0, 1)?;
        shader.push_str("return result;}\n");
        env.functions
            .insert(f.name.clone(), (j, f.params.clone(), f.result));
    }
    Ok(env.functions)
}

fn expression(tokens: &Expr, env: &Env, want: Scalar) -> Result<String> {
    ensure!(
        (1..=48).contains(&tokens.len()),
        "invalid record expression length"
    );
    let mut stack: Vec<(Scalar, String)> = Vec::new();
    for token in tokens {
        let op = match token {
            Token::Call { call } => {
                let (j, params, result) = env
                    .functions
                    .get(call)
                    .with_context(|| format!("unknown or recursive GPU call {call}"))?;
                let start = stack
                    .len()
                    .checked_sub(params.len())
                    .context("missing function arguments")?;
                let mut args = vec![];
                for ((ty, value), expected) in stack.drain(start..).zip(params) {
                    ensure!(ty == *expected, "wrong argument type for {call}");
                    args.push(value);
                }
                stack.push((*result, format!("userFn{j}({})", args.join(","))));
                continue;
            }
            Token::Unsigned { u32: v } => {
                stack.push((U32, format!("{v}u")));
                continue;
            }
            Token::Signed { i32: v } => {
                stack.push((I32, format!("as_type<int>({}u)", *v as u32)));
                continue;
            }
            Token::Flag(v) => {
                stack.push((Bool, v.to_string()));
                continue;
            }
            Token::V(v @ Value::Number(_)) => {
                stack.push((F32, read(v, &BTreeMap::new())?));
                continue;
            }
            Token::V(Value::Register(word)) => word.as_str(),
        };
        if let Some(v) = env.get(op) {
            stack.push(v.clone());
            continue;
        }
        let (ty, b) = stack.pop().context("missing typed operand")?;
        if op == "float" {
            stack.push((F32, format!("float({b})")));
            continue;
        }
        if op == "not" {
            ensure!(ty == Bool, "expected bool");
            stack.push((Bool, format!("(!{b})")));
            continue;
        }
        if op == "select" {
            let (other, a) = stack.pop().context("missing true branch")?;
            let (test, c) = stack.pop().context("missing select condition")?;
            ensure!(test == Bool && ty == other, "incompatible select branches");
            stack.push((ty, format!("({c}?{a}:{b})")));
            continue;
        }
        let (other, a) = stack.pop().context("missing typed operand")?;
        ensure!(ty == other, "mixed record operand types");
        let (result, symbol) = match op {
            "eq" => (Bool, "=="),
            "and" if ty == Bool => (Bool, "&&"),
            "or" if ty == Bool => (Bool, "||"),
            "lt" if ty != Bool => (Bool, "<"),
            "gt" if ty != Bool => (Bool, ">"),
            "add" if ty != Bool => (ty, "+"),
            "sub" if ty != Bool => (ty, "-"),
            "mul" if ty != Bool => (ty, "*"),
            _ => anyhow::bail!("unknown or mistyped record operation {op}"),
        };
        // Integer arithmetic is modulo 2^32, including signed overflow.
        let code = if result == I32 {
            format!("as_type<int>(as_type<uint>({a}){symbol}as_type<uint>({b}))")
        } else {
            format!("({a}{symbol}({b}))")
        };
        stack.push((result, code));
    }
    ensure!(
        stack.len() == 1 && stack[0].0 == want,
        "expected one {want:?} record result"
    );
    Ok(stack.pop().unwrap().1)
}

fn environment(fields: &BTreeMap<String, Scalar>, ptr: &str, body: &mut String) -> Result<Env> {
    let mut env: Env = ["x", "y", "vx", "vy", "mass", "time", "age", "index"]
        .iter()
        .map(|k| (k.to_string(), (F32, k.to_string())))
        .collect();
    env.insert("id".into(), (U32, "i".into()));
    for (j, (key, ty)) in fields.iter().enumerate() {
        ensure!(
            key.split('.').all(crate::spec::identifier)
                && !env.contains_key(key)
                && !key.starts_with("sum_")
                && !matches!(
                    key.as_str(),
                    "u" | "v"
                        | "round"
                        | "add"
                        | "sub"
                        | "mul"
                        | "lt"
                        | "gt"
                        | "eq"
                        | "not"
                        | "and"
                        | "or"
                        | "select"
                        | "acc"
                        | "step"
                        | "null"
                        | "float"
                ),
            "invalid record field {key}"
        );
        writeln!(
            body,
            "{} f{j}={};",
            ty.metal(),
            ty.load(format!("{ptr}[{}]", j + 1))
        )?;
        env.insert(key.clone(), (*ty, format!("f{j}")));
    }
    Ok(env)
}

fn assignments(
    fields: &BTreeMap<String, Scalar>,
    updates: &Assignments,
    env: &Env,
    solve: bool,
    refs: &BTreeMap<String, String>,
) -> Result<String> {
    ensure!(
        !updates.is_empty() && updates.keys().all(|k| fields.contains_key(k)),
        "invalid record assignment"
    );
    let mut code = String::new();
    for (j, (key, ty)) in fields.iter().enumerate() {
        let position = j + 1;
        let Some(program) = updates.get(key) else {
            if !solve {
                if let Some(handles) = refs.get(key).filter(|s| !s.is_empty()) {
                    writeln!(
                        code,
                        "dest[{position}]=(f{j} && {handles}[f{j}-1])?f{j}:0u;"
                    )?;
                } else {
                    writeln!(code, "dest[{position}]=row[{position}];")?;
                }
            }
            continue;
        };
        let name = format!("t{j}");
        writeln!(code, "{} {name};", ty.metal())?;
        program.emit(&mut code, &name, *ty, env, 0, 1)?;
        if let Some(handles) = refs.get(key) {
            ensure!(!solve, "reference changes must occur in the records pass");
            let live = if handles.is_empty() {
                String::new()
            } else {
                format!(" && {handles}[t{j}]")
            };
            writeln!(
                code,
                "if(t{j}!=0xffffffffu && t{j}>=c.count){{fault(stats);return;}}
                dest[{position}]=(t{j}!=0xffffffffu{live})?t{j}+1u:0u;"
            )?;
            continue;
        }
        if *ty == F32 {
            writeln!(code, "if(!isfinite(t{j})){{fault(stats);return;}}")?;
        }
        if solve {
            let delta = if *ty == F32 {
                format!("abs(t{j}-f{j})>@epsilon")
            } else {
                format!("t{j}!=f{j}")
            };
            writeln!(code, "changed |= ({delta});")?;
        }
        writeln!(code, "dest[{position}]={};", ty.store(&format!("t{j}")))?;
    }
    Ok(code)
}

pub(super) fn lower(
    functions: &Functions,
    passes: &[Pass],
    slot: usize,
    prior: &[Stage],
    s: &mut Stage,
    body: &mut String,
) -> Result<()> {
    let n = s.threads;
    let mut usage = BTreeSet::new();
    let mut collect = |tokens: &Expr, _weight: usize| {
        for t in tokens {
            if let Token::V(Value::Register(path)) = t {
                for (i, _) in path.match_indices('.') {
                    usage.insert(path[..i].to_owned());
                }
            }
        }
    };
    let updates = match &passes[slot] {
        Pass::Records {
            allocate,
            delete,
            update,
            ..
        } => {
            collect(allocate, 1);
            collect(delete, 1);
            Some(update)
        }
        Pass::Solve { output, update, .. } => {
            for e in output {
                collect(e, 1);
            }
            Some(update)
        }
        _ => None,
    };
    if let Some(assignments) = updates {
        for program in assignments.values() {
            program.visit(1, &mut collect);
        }
    }
    let find = |name: &str, kind| {
        prior
            .iter()
            .position(|p| p.name == name && p.format == kind)
            .with_context(|| format!("missing or mistyped input {name}"))
    };
    let code = match &passes[slot] {
        Pass::Records {
            fields,
            allocate,
            delete,
            capacity,
            initial_capacity,
            update,
            ..
        } => {
            let schema = fields.flatten()?;
            let fields = &schema.fields;
            let cap = capacity.unwrap_or(n);
            ensure!(
                (1..=n).contains(&cap) && (1..=16).contains(&fields.len()),
                "invalid pool size or record schema"
            );
            let stride = 1 + fields.len() as u32;
            s.format = Format::TypedPool;
            let initial = initial_capacity.unwrap_or(cap);
            ensure!(
                (1..=cap).contains(&initial),
                "invalid initial heap capacity"
            );
            s.storage = 4 * ((cap + 1) * stride + n + cap + 3);
            s.dispatches = vec![n, cap, n];
            s.elements = cap;
            s.fields = fields.keys().cloned().collect();
            let mut read_fields = String::new();
            let mut env = environment(fields, "row", &mut read_fields)?;
            let refs = {
                env.functions = functions.clone();
                schema.bind(passes, slot, s, &mut env, &mut read_fields, &usage)?
            };
            let alloc = if allocate.is_empty() {
                "true".into()
            } else {
                expression(allocate, &env, Bool)?
            };
            let free = if delete.is_empty() {
                "false".into()
            } else {
                expression(delete, &env, Bool)?
            };
            include_str!("records.metal")
                .replace("@fixups", &schema::fixups(passes, slot, s)?)
                .replace("@slot", &format!("{slot}u"))
                .replace("@stride", &format!("{stride}u"))
                .replace("@cap", &format!("widths[{}]", 12 + slot))
                .replace("@read", &read_fields)
                .replace("@allocate", &alloc)
                .replace("@delete", &free)
                .replace("@write", &assignments(fields, update, &env, false, &refs)?)
        }
        Pass::Links {
            records,
            degree,
            initial_degree,
            demand,
            target,
            weight,
            wrap,
            insert,
            remove,
            rewire,
            ..
        } => {
            let pool = find(records, Format::TypedPool)?;
            ensure!(
                (1..=64).contains(degree) && n * degree <= 1_000_000,
                "invalid persistent edge capacity"
            );
            ensure!(
                (1..=*degree).contains(&initial_degree.unwrap_or(*degree)),
                "invalid initial degree"
            );
            s.format = Format::PersistentLinks;
            s.reads.insert(pool);
            s.elements = n * degree;
            s.threads = s.elements;
            s.storage = s.elements * 8;
            let Pass::Records { fields, .. } = &passes[pool] else {
                unreachable!()
            };
            let schema = fields.flatten()?;
            let fields = &schema.fields;
            let mut env: Env = [
                "x", "y", "vx", "vy", "time", "index", "count", "ordinal", "target", "weight",
                "age",
            ]
            .into_iter()
            .map(|k| (k.to_string(), (F32, k.to_string())))
            .collect();
            env.functions = functions.clone();
            env.insert("exists".into(), (Bool, "(link!=0)".into()));
            env.insert("id".into(), (U32, "owner".into()));
            for (j, (name, ty)) in fields.iter().enumerate() {
                if schema.refs.contains_key(name) {
                    continue;
                }
                env.insert(
                    format!("field_{name}"),
                    (*ty, ty.load(format!("row[{}]", j + 1))),
                );
            }
            let pred = |p: &Expr, default: &str| {
                if p.is_empty() {
                    Ok(default.to_string())
                } else {
                    expression(p, &env, Bool)
                }
            };
            let handles = format!(
                "((widths[{}]+1u)*{}u)",
                12 + pool,
                prior[pool].fields.len() + 1
            );
            let requested = if demand.is_empty() {
                format!("{degree}.f")
            } else {
                let mut demand_env = env.clone();
                for k in ["ordinal", "target", "weight", "exists"] {
                    demand_env.remove(k);
                }
                expression(demand, &demand_env, F32)?
            };
            include_str!("links.metal")
                .replace("@slot", &format!("{slot}u"))
                .replace("@demand", &requested)
                .replace("@pool", &format!("b{pool}"))
                .replace("@handles", &handles)
                .replace("@stride", &format!("{}u", prior[pool].fields.len() + 1))
                .replace("@degree", &format!("{degree}u"))
                .replace("@insert", &pred(insert, "true")?)
                .replace("@remove", &pred(remove, "false")?)
                .replace("@rewire", &pred(rewire, "false")?)
                .replace("@target", &expression(target, &env, F32)?)
                .replace("@weight", &expression(weight, &env, F32)?)
                .replace(
                    "@wrap",
                    if *wrap {
                        "dest=float((int(dest)%int(c.count)+int(c.count))%int(c.count));"
                    } else {
                        ""
                    },
                )
        }
        Pass::Solve {
            input,
            limit,
            tolerance,
            base,
            update,
            output,
            ..
        } => {
            ensure!(
                (1..=16).contains(limit) && tolerance.is_finite() && *tolerance >= 0.,
                "invalid convergence bounds"
            );
            let graph = find(input, Format::PersistentLinks)?;
            let pool = *prior[graph].reads.first().context("missing record pool")?;
            let Pass::Records { fields, .. } = &passes[pool] else {
                unreachable!()
            };
            let schema = fields.flatten()?;
            let fields = &schema.fields;
            s.reads.extend([graph, pool]);
            let stride = 1 + fields.len() as u32;
            let mut loads = String::new();
            let mut env = environment(fields, "row", &mut loads)?;
            let refs = {
                env.functions = functions.clone();
                schema.bind(passes, slot, s, &mut env, &mut loads, &usage)?
            };
            if let Some(name) = base {
                let k = find(name, Format::ParticleF32x2)?;
                s.reads.insert(k);
                env.insert("u".into(), (F32, format!("b{k}[i].x")));
                env.insert("v".into(), (F32, format!("b{k}[i].y")));
            }
            let result = format!(
                "float2({},{})",
                expression(&output[0], &env, F32)?,
                expression(&output[1], &env, F32)?
            );
            env.insert("round".into(), (F32, "float(r)".into()));
            let mut sums = String::new();
            let mut commit = String::new();
            for (j, (key, ty)) in fields.iter().enumerate() {
                let pos = j + 1;
                if update.contains_key(key) {
                    writeln!(commit, "row[{pos}]=dest[{pos}];")?;
                }
                if *ty == F32 {
                    writeln!(loads, "float sum{j}=0;")?;
                    writeln!(sums, "sum{j}+=w*as_type<float>(other[{pos}]);")?;
                    env.insert(format!("sum_{key}"), (F32, format!("sum{j}")));
                }
            }
            // One indirect triple per possible next round, plus a cap flag.
            s.storage = 4 * (2 * n + 64 + stride * n);
            for r in 0..*limit {
                for _ in 0..2 {
                    if r > 0 {
                        s.indirect.insert(
                            s.dispatches.len(),
                            Indirect {
                                buffer: slot,
                                offset: 8 * n + 16 * (r - 1),
                            },
                        );
                    }
                    s.dispatches.push(n);
                }
            }
            s.dispatches.push(n);
            include_str!("solve.metal")
                .replace("@pool", &format!("b{pool}"))
                .replace("@edges", &format!("b{graph}"))
                .replace(
                    "@handles",
                    &format!("((widths[{}]+1u)*{stride}u)", 12 + pool),
                )
                .replace("@stride", &format!("{stride}u"))
                .replace("@degree", &format!("widths[{graph}]"))
                .replace("@limit", &format!("{limit}u"))
                .replace("@read", &loads)
                .replace("@commit", &commit)
                .replace("@result", &result)
                .replace("@sums", &sums)
                .replace("@write", &assignments(fields, update, &env, true, &refs)?)
                .replace("@epsilon", &format!("{tolerance:?}f"))
        }
        _ => unreachable!(),
    };
    *body = code.replace("@dst", &format!("b{slot}"));
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    #[test]
    fn collection_roots_are_typed_and_unique() {
        let mut graph = json!({"passes":[
            {"op":"records","name":"data","fields":{"keep":"bool","val":"f32"},"update":{"keep":[true]}},
            {"op":"links","name":"edges","records":"data","degree":1,"target":["index"],"weight":[1]},
            {"op":"solve","name":"out","input":"edges","limit":1,"tolerance":0,"update":{"val":[0]},"output":[[0],[0]]}
        ]});
        for (interval, roots, valid) in [
            (1, vec!["data.keep"], true),
            (2, vec!["data"], true),
            (0, vec!["data"], false),
            (1, vec!["data", "data.keep"], false),
            (1, vec!["edges"], false),
            (1, vec![], false),
            (1, vec!["data.val"], false),
        ] {
            graph["maintenance"] = json!({"interval":interval,"roots":roots,"compact":true});
            let plan = serde_json::from_value::<Graph>(graph.clone())
                .unwrap()
                .lower(64, 64, 4);
            assert_eq!(plan.is_ok(), valid, "{graph}");
        }
    }
    #[test]
    fn cyclic_paths_and_calls_are_bounded() {
        let spec = json!({"functions":[{"name":"keep","params":["f32"],"result":"f32","body":["arg0"]}],
            "passes":[{"op":"records","name":"nodes","initial_capacity":1,
            "fields":{"next":{"ref":"nodes"},"val":"f32"},
            "update":{"next":["id"],"val":["next.next.val",{"call":"keep"}]}},
            {"op":"links","name":"edges","records":"nodes","degree":1,"target":["index"],"weight":[1]},
            {"op":"solve","name":"out","input":"edges","limit":2,"tolerance":0,
             "update":{"val":["next.next.val"]},"output":[["val"],[0]]}]});
        let lower = |v| {
            serde_json::from_value::<Graph>(v)
                .unwrap()
                .lower(128, 128, 4)
        };
        assert!(lower(spec.clone()).unwrap().shader.contains("userFn0"));
        for (path, value) in [
            ("/functions/0/body", json!(["arg0",{"call":"keep"}])),
            ("/functions/0/body", json!(["vx"])),
            ("/functions/0/result", json!("bool")),
            ("/passes/0/update/val", json!([true,{"call":"keep"}])),
            ("/passes/0/update/val", json!([{"call":"keep"}])),
            (
                "/passes/0/update/val",
                json!(["next.next.next.next.next.next.next.next.next.val"]),
            ),
            ("/passes/0/initial_capacity", json!(0)),
            ("/passes/0/initial_capacity", json!(5)),
        ] {
            let mut bad = spec.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(lower(bad).is_err(), "{path}");
        }
    }
    #[test]
    fn nested_records_require_matching_paths_and_bounded_control_flow() {
        let spec = json!({"passes":[
            {"op":"records","name":"source","fields":{"motion":{"speed":"f32"}},"update":{"motion.speed":["vx"]}},
            {"op":"records","name":"pool","fields":{"peer":{"ref":"source"},"point":{"value":"f32"}},
             "update":{"peer":["id"],"point.value":{"if":["peer.valid"],"then":["peer.motion.speed"],"else":[0]}}},
            {"op":"links","name":"graph","records":"pool","degree":4,"initial_degree":1,
             "demand":[2],"target":["index"],"weight":[1]},
            {"op":"solve","name":"out","input":"graph","limit":3,"tolerance":0.1,
             "update":{"point.value":["sum_point.value"]},"output":[["peer.motion.speed"],["point.value"]]}
        ]});
        let lower = |v| {
            serde_json::from_value::<Graph>(v)
                .unwrap()
                .lower(128, 128, 4)
        };
        let plan = lower(spec.clone()).unwrap();
        assert_eq!(plan.stages[1].reads, BTreeSet::from([0]));
        assert_eq!(plan.stages[3].reads, BTreeSet::from([0, 1, 2]));
        assert!(!plan.shader.contains('@'));
        for (path, value) in [
            ("/passes/1/fields/peer/ref", json!("pool")),
            ("/passes/1/fields/peer/ref", json!("out")),
            ("/passes/1/update/peer", json!(["index"])),
            ("/passes/1/update/point.value/if", json!(["id"])),
            (
                "/passes/1/update/point.value/then",
                json!(["peer.motion.unknown"]),
            ),
            ("/passes/1/update/point.value/else", json!([false])),
            (
                "/passes/1/update/point.value",
                json!({"init":[0],"while":[true],"limit":65,"next":["acc"]}),
            ),
            (
                "/passes/1/update/point.value",
                json!({"init":[0],"while":[true],"limit":9,
                "next":{"init":[0],"while":[true],"limit":9,"next":["acc"]}}),
            ),
            ("/passes/2/initial_degree", json!(5)),
            ("/passes/2/demand", json!(["ordinal"])),
            ("/passes/3/update", json!({"peer":["id"]})),
        ] {
            let mut bad = spec.clone();
            *bad.pointer_mut(path).unwrap() = value;
            assert!(lower(bad).is_err(), "{path}");
        }
    }

    #[test]
    fn schemas_control_types_scopes_and_indirect_rounds() {
        let graph = json!({"passes":[
            {"op":"records","name":"nodes","fields":{"z":"f32","mark":"bool"},"update":{"z":[0],"mark":[true]}},
            {"op":"links","name":"edges","records":"nodes","degree":1,"target":["index"],"weight":[1]},
            {"op":"solve","name":"out","input":"edges","limit":16,"tolerance":0,
             "update":{"z":["sum_z"]},"output":[["z"],[0]]}
        ]});
        let lower = |v| {
            serde_json::from_value::<Graph>(v)
                .unwrap()
                .lower(128, 128, 129)
        };
        let schedule = lower(graph.clone()).unwrap();
        let stage = &schedule.stages[2];
        assert_eq!(stage.indirect.len(), 30);
        assert_eq!(stage.dispatches.len(), 33);
        assert_eq!(stage.reads, BTreeSet::from([0, 1]));
        assert!(!schedule.shader.contains('@'));
        for (i, key, val) in [
            (0, "allocate", json!([1])),
            (0, "delete", json!(["missing"])),
            (0, "update", json!({"mark":[0]})),
            (0, "update", json!({"z":["mark",1,"add"]})),
            (0, "capacity", json!(130)),
            (1, "degree", json!(0)),
            (1, "insert", json!(["field_z"])),
            (2, "limit", json!(17)),
            (2, "limit", json!(0)),
            (2, "tolerance", json!(-1)),
            (2, "input", json!("nodes")),
            (2, "base", json!("nodes")),
            (2, "update", json!({"unknown":[0]})),
            (2, "output", json!([["mark"], [0]])),
        ] {
            let mut bad = graph.clone();
            bad["passes"][i][key] = val;
            assert!(lower(bad).is_err(), "{i} {key}");
        }
    }
}
