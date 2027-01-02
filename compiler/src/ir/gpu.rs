//! Edges reference earlier outputs. Each heap has one exclusive iterative
//! consumer, which writes only the pending bank at round boundaries.
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fmt::Write,
};

fn default_spacing() -> u32 {
    32
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Graph {
    #[serde(default = "default_spacing")]
    pub spacing: u32,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub functions: Vec<typed::Function>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub maintenance: Option<Maintenance>,
    pub passes: Vec<Pass>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Maintenance {
    pub interval: u32,
    pub roots: Vec<String>,
    pub compact: bool,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum Pass {
    Records {
        name: String,
        #[serde(default)]
        capacity: Option<u32>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_capacity: Option<u32>,
        fields: typed::Schema,
        #[serde(default)]
        allocate: typed::Expr,
        #[serde(default)]
        delete: typed::Expr,
        update: typed::Assignments,
    },
    Links {
        name: String,
        records: String,
        degree: u32,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        initial_degree: Option<u32>,
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        demand: typed::Expr,
        target: typed::Expr,
        weight: typed::Expr,
        #[serde(default)]
        wrap: bool,
        #[serde(default)]
        insert: typed::Expr,
        #[serde(default)]
        remove: typed::Expr,
        #[serde(default)]
        rewire: typed::Expr,
    },
    Solve {
        name: String,
        input: String,
        #[serde(default)]
        base: Option<String>,
        limit: u32,
        tolerance: f32,
        update: typed::Assignments,
        output: [typed::Expr; 2],
    },
    Heap {
        name: String,
        #[serde(default)]
        live: Vec<Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        capacity: Option<u32>,
        update: [Vec<Value>; 2],
    },
    Edges {
        name: String,
        capacity: u32,
        degree: Vec<Value>,
        target: Vec<Value>,
        weight: Vec<Value>,
        #[serde(default)]
        wrap: bool,
    },
    Iterate {
        name: String,
        input: String,
        heap: String,
        #[serde(default)]
        base: Option<String>,
        rounds: u32,
        seed: Vec<Value>,
        enqueue: Enqueue,
        #[serde(default)]
        keep: Vec<Value>,
        update: [Vec<Value>; 2],
        output: [Vec<Value>; 2],
    },
    Arena {
        name: String,
        #[serde(default)]
        input: Option<String>,
        capacity: u32,
        #[serde(default)]
        filter: Vec<Value>,
        #[serde(default)]
        length: Vec<Value>,
        fields: BTreeMap<String, Vec<Value>>,
    },
    Dispatch {
        name: String,
        input: String,
        #[serde(deserialize_with = "instructions")]
        steps: Vec<Instruction>,
    },
    Histogram {
        name: String,
        depth: u32,
    },
    Scan {
        name: String,
        input: String,
    },
    Scatter {
        name: String,
        input: String,
    },
    Reduce {
        name: String,
        input: String,
    },
    BuildTree {
        name: String,
        input: String,
        split: Vec<Value>,
    },
    Aggregate {
        name: String,
        input: String,
        weight: Vec<Value>,
        value: Vec<Value>,
        combine: Combine,
    },
    Traverse {
        name: String,
        input: String,
        accept: Vec<Value>,
        #[serde(default)]
        prune: Vec<Value>,
        softening: f32,
        force: [Vec<Value>; 2],
    },
    BarnesHut {
        name: String,
        input: String,
        theta: f32,
        strength: f32,
        softening: f32,
    },
    Deposit {
        name: String,
    },
    Gravity {
        name: String,
        input: String,
        strength: f32,
        softening: f32,
    },
    Sample {
        name: String,
        input: String,
    },
    Kernel {
        name: String,
        #[serde(deserialize_with = "instructions")]
        steps: Vec<Instruction>,
    },
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum Value {
    Number(f32),
    Register(String),
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Instruction {
    Add(String, Value, Value),
    Sub(String, Value, Value),
    Mul(String, Value, Value),
    Load(String, String, String, Value),
    Length(String, String, Value),
    Get(String, String, String, Value, Value),
    Store(Value, Value, Value),
    AtomicAdd(Value, Value, Value),
}

// Accept the compact model tuples and the tagged representation saved in locks.
fn instructions<'de, D: serde::Deserializer<'de>>(
    d: D,
) -> std::result::Result<Vec<Instruction>, D::Error> {
    use serde::de::Error;
    use serde_json::Value as Json;
    Vec::<Json>::deserialize(d)?
        .into_iter()
        .map(|v| {
            let tagged = if let Json::Array(mut args) = v {
                let op = args
                    .first()
                    .and_then(Json::as_str)
                    .ok_or_else(|| D::Error::custom("missing GPU operation"))?
                    .to_owned();
                args.remove(0);
                serde_json::json!({(op):args})
            } else {
                v
            };
            serde_json::from_value(tagged).map_err(D::Error::custom)
        })
        .collect()
}

#[derive(Clone, Copy, Serialize, PartialEq)]
pub enum Format {
    TypedPool,
    PersistentLinks,
    HeapState,
    Adjacency,
    Records,
    HistogramU32,
    OffsetsU32,
    MortonIndices,
    SparseTopology,
    SparseAggregate,
    QuadtreeMoments,
    SumF32x2,
    MassU32,
    GridF32x2,
    ParticleF32x2,
    ParticleI32x2,
}
impl Format {
    pub fn persistent(self) -> bool {
        matches!(
            self,
            Self::HeapState | Self::TypedPool | Self::PersistentLinks
        )
    }
}
#[derive(Serialize)]
pub struct Indirect {
    pub buffer: usize,
    pub offset: u32,
}
#[derive(Serialize)]
pub struct Stage {
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub indirect: BTreeMap<usize, Indirect>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub fields: Vec<String>,
    pub dispatches: Vec<u32>,
    pub storage: u32,
    pub name: String,
    pub format: Format,
    pub threads: u32,
    pub elements: u32,
    pub reads: BTreeSet<usize>,
}
pub struct Schedule {
    pub stages: Vec<Stage>,
    pub shader: String,
}

impl Pass {
    pub(super) fn name(&self) -> &str {
        match self {
            Self::Records { name, .. }
            | Self::Links { name, .. }
            | Self::Solve { name, .. }
            | Self::Heap { name, .. }
            | Self::Edges { name, .. }
            | Self::Iterate { name, .. }
            | Self::Arena { name, .. }
            | Self::Dispatch { name, .. }
            | Self::Histogram { name, .. }
            | Self::Scan { name, .. }
            | Self::Scatter { name, .. }
            | Self::Reduce { name, .. }
            | Self::BuildTree { name, .. }
            | Self::Aggregate { name, .. }
            | Self::Traverse { name, .. }
            | Self::BarnesHut { name, .. }
            | Self::Deposit { name }
            | Self::Gravity { name, .. }
            | Self::Sample { name, .. }
            | Self::Kernel { name, .. } => name,
        }
    }
}

fn read(v: &Value, regs: &BTreeMap<String, String>) -> Result<String> {
    match v {
        Value::Number(x) => {
            ensure!(x.is_finite() && x.abs() <= 1e6, "invalid GPU literal");
            Ok(format!("{x:?}f"))
        }
        Value::Register(s) => regs
            .get(s)
            .cloned()
            .with_context(|| format!("undefined GPU register {s}")),
    }
}
fn register(
    s: &str,
    expr: String,
    regs: &mut BTreeMap<String, String>,
    body: &mut String,
) -> Result<()> {
    ensure!(
        crate::spec::identifier(s) && !regs.contains_key(s),
        "duplicate or invalid register {s}"
    );
    let r = format!("r{}", regs.len());
    writeln!(body, "float {r}={expr};")?;
    regs.insert(s.into(), r);
    Ok(())
}
fn address(
    v: &Value,
    len: u32,
    regs: &BTreeMap<String, String>,
    body: &mut String,
    n: usize,
) -> Result<String> {
    if let Value::Number(x) = v {
        ensure!(
            *x >= 0. && *x < len as f32 && x.fract() == 0.,
            "GPU address out of bounds"
        );
    }
    let expr = read(v, regs)?;
    writeln!(
        body,
        "float addr{n}={expr};
    if(!(addr{n}>=0.f && addr{n}<{len}.f && floor(addr{n})==addr{n})){{fault(stats);return;}}"
    )?;
    Ok(format!("uint(addr{n})"))
}

fn kernel(
    steps: &[Instruction],
    stage: &mut Stage,
    prior: &[Stage],
    slot: usize,
    body: &mut String,
) -> Result<()> {
    ensure!((1..=48).contains(&steps.len()), "invalid kernel length");
    let mut regs = BTreeMap::from([
        ("index".into(), "float(i)".into()),
        ("x".into(), "src[i].x".into()),
        ("y".into(), "src[i].y".into()),
        ("vx".into(), "(src[i].z*60.f)".into()),
        ("vy".into(), "(src[i].w*60.f)".into()),
        ("mass".into(), "inertia(i)".into()),
        ("time".into(), "c.time".into()),
    ]);
    if let Some(indirect) = stage.indirect.get(&0) {
        arena::bind(indirect.buffer, prior, body, &mut regs)?;
    }
    let mut writes = None;
    let mut endpoints = BTreeMap::from([("index".to_string(), [0f32, (stage.threads - 1) as f32])]);
    use Instruction::*;
    for (n, step) in steps.iter().enumerate() {
        // Evaluate known lanes early so a bad index can enter the model repair loop.
        let known = |v: &Value| match v {
            Value::Number(x) => Some([*x; 2]),
            Value::Register(s) => endpoints.get(s).copied(),
        };
        let check = |v: &Value, len: u32| -> Result<()> {
            if let Some(points) = known(v) {
                ensure!(
                    points
                        .iter()
                        .all(|x| *x >= 0. && *x < len as f32 && x.fract() == 0.),
                    "invalid address in {} step {n}: first and last lanes produce {points:?}, expected integers in 0..{len}",
                    stage.name
                );
            }
            Ok(())
        };
        match step {
            Add(r, a, b) | Sub(r, a, b) | Mul(r, a, b) => {
                if let (Some(l), Some(rvalues)) = (known(a), known(b)) {
                    let result = [0, 1].map(|i| match step {
                        Add(..) => l[i] + rvalues[i],
                        Sub(..) => l[i] - rvalues[i],
                        _ => l[i] * rvalues[i],
                    });
                    endpoints.insert(r.clone(), result);
                }
                let op = match step {
                    Add(..) => "+",
                    Sub(..) => "-",
                    _ => "*",
                };
                register(
                    r,
                    format!("{} {op} {}", read(a, &regs)?, read(b, &regs)?),
                    &mut regs,
                    body,
                )?;
            }
            Length(dst, name, v) | Get(dst, name, _, v, _) => {
                let k = prior
                    .iter()
                    .position(|s| s.name == *name && s.format == Format::Records)
                    .context("expected record arena")?;
                stage.reads.insert(k);
                check(v, stage.threads)?;
                let owner = address(v, stage.threads, &regs, body, n)?;
                let value = arena::lookup(step, k, &prior[k], &owner, &regs, body, n)?;
                register(dst, value, &mut regs, body)?;
            }
            Load(x, y, name, v) => {
                if matches!(name.as_str(), "positions" | "velocities") {
                    check(v, stage.threads)?;
                    let index = address(v, stage.threads, &regs, body, n)?;
                    let lanes = if name == "positions" { "xy" } else { "zw*60.f" };
                    writeln!(body, "float2 data{n}=src[{index}].{lanes};")?;
                    register(x, format!("data{n}.x"), &mut regs, body)?;
                    register(y, format!("data{n}.y"), &mut regs, body)?;
                    continue;
                }
                let k = prior
                    .iter()
                    .position(|p| &p.name == name)
                    .with_context(|| format!("unavailable GPU buffer {name}"))?;
                check(v, prior[k].elements)?;
                stage.reads.insert(k);
                let index = address(v, prior[k].elements, &regs, body, n)?;
                let value = match prior[k].format {
                    Format::HistogramU32 | Format::OffsetsU32 | Format::MortonIndices => {
                        format!("float2(float(b{k}[{index}]),0.f)")
                    }
                    Format::TypedPool | Format::PersistentLinks => {
                        anyhow::bail!("use solve for persistent graphs")
                    }
                    Format::HeapState | Format::Adjacency => {
                        anyhow::bail!("use iterate for heap and adjacency buffers")
                    }
                    Format::Records => anyhow::bail!("use length or get for record arenas"),
                    Format::SparseTopology | Format::SparseAggregate => {
                        anyhow::bail!("use traverse for sparse buffers")
                    }
                    Format::QuadtreeMoments => format!("b{k}[{index}].xy"),
                    Format::ParticleI32x2 => format!("float2(b{k}[{index}])/4096.f"),
                    Format::MassU32 => format!("float2(float(b{k}[{index}])/256.f,0.f)"),
                    _ => format!("b{k}[{index}]"),
                };
                writeln!(body, "float2 data{n}={value};")?;
                register(x, format!("data{n}.x"), &mut regs, body)?;
                register(y, format!("data{n}.y"), &mut regs, body)?;
            }
            Store(v, x, y) | AtomicAdd(v, x, y) => {
                check(v, stage.elements)?;
                let atomic = matches!(step, AtomicAdd(..));
                ensure!(
                    writes.replace(atomic).is_none_or(|a| a == atomic),
                    "cannot mix stores and atomics"
                );
                let index = address(v, stage.elements, &regs, body, n)?;
                writeln!(
                    body,
                    "float2 val{n}=float2({},{});
                    if(!all(isfinite(val{n}))){{fault(stats);return;}}",
                    read(x, &regs)?,
                    read(y, &regs)?
                )?;
                if atomic {
                    stage.format = Format::ParticleI32x2;
                    writeln!(body, "accumulate(b{slot}+2*{index},val{n},stats);")?;
                } else {
                    let mask = 1u32 << slot;
                    writeln!(body,"if(atomic_fetch_or_explicit(claims+{index},{mask}u,memory_order_relaxed)&{mask}u){{fault(stats);return;}}
                        b{slot}[{index}]=val{n};")?;
                }
            }
        }
    }
    ensure!(writes.is_some(), "GPU pass has no writes");
    Ok(())
}

impl Graph {
    pub fn lower(&self, width: usize, height: usize, count: u32) -> Result<Schedule> {
        use Format::*;
        ensure!(
            (1..=12).contains(&self.passes.len()) && (4..=512).contains(&self.spacing),
            "invalid graph size or mesh spacing"
        );
        let cols = (width as u32).div_ceil(self.spacing) + 1;
        let rows = (height as u32).div_ceil(self.spacing) + 1;
        let nodes = cols * rows;
        if let Some(policy) = &self.maintenance {
            ensure!(
                policy.interval > 0 && !policy.roots.is_empty(),
                "invalid collection interval or roots"
            );
            let mut names = BTreeSet::new();
            for root in &policy.roots {
                let (pool, key) = root
                    .split_once('.')
                    .map_or((root.as_str(), None), |(p, k)| (p, Some(k)));
                let Some(Pass::Records { fields, .. }) =
                    self.passes.iter().find(|p| p.name() == pool)
                else {
                    anyhow::bail!("unknown root pool {pool}")
                };
                ensure!(names.insert(pool), "duplicate root pool {pool}");
                if let Some(k) = key {
                    ensure!(
                        fields.flatten()?.fields.get(k) == Some(&typed::Scalar::Bool),
                        "expected boolean root field {root}"
                    );
                }
            }
        }
        let mut budget = 0u64;
        let mut stages: Vec<Stage> = vec![];
        let mut shader = format!(
            "constant uint COLS={cols}u,NODES={nodes}u; constant float SPACING={}.f;\n",
            self.spacing
        );
        shader += include_str!("mesh.metal");
        let functions = typed::functions(&self.functions, &mut shader)?;
        let mut consumed = BTreeSet::new();
        if self
            .passes
            .iter()
            .any(|p| matches!(p, Pass::Iterate { .. }))
        {
            shader += include_str!("queue.metal");
        }
        if self.passes.iter().any(|p| {
            matches!(
                p,
                Pass::Histogram { .. } | Pass::Scan { .. } | Pass::Reduce { .. }
            )
        }) {
            shader += include_str!("tree.metal");
        }
        for (slot, pass) in self.passes.iter().enumerate() {
            let name = pass.name();
            ensure!(
                crate::spec::identifier(name)
                    && !matches!(name, "positions" | "velocities")
                    && !stages.iter().any(|s| s.name == name),
                "duplicate or invalid GPU buffer {name}"
            );
            let mut stage = Stage {
                indirect: BTreeMap::new(),
                fields: vec![],
                dispatches: vec![],
                storage: 0,
                name: name.into(),
                format: ParticleF32x2,
                threads: count,
                elements: count,
                reads: BTreeSet::new(),
            };
            let mut body = String::new();
            let input = |s: &str, f| {
                stages
                    .iter()
                    .position(|p| p.name == s && p.format == f)
                    .with_context(|| format!("missing, forward or mistyped input {s}"))
            };
            match pass {
                Pass::Records { .. } | Pass::Links { .. } | Pass::Solve { .. } => {
                    typed::lower(
                        &functions,
                        &self.passes,
                        slot,
                        &stages,
                        &mut stage,
                        &mut body,
                    )?;
                    if let Pass::Solve { input, .. } = pass {
                        let Pass::Links { records, .. } =
                            self.passes.iter().find(|p| p.name() == input).unwrap()
                        else {
                            unreachable!()
                        };
                        ensure!(
                            consumed.insert(records),
                            "multiple writers for records {records}"
                        );
                    }
                }
                Pass::Heap { .. } | Pass::Edges { .. } | Pass::Iterate { .. } => {
                    if let Pass::Iterate { heap, .. } = pass {
                        ensure!(consumed.insert(heap), "multiple writers for heap {heap}");
                    }
                    worklist::lower(pass, slot, &stages, &mut stage, &mut body)?;
                }
                Pass::Arena { .. } => arena::allocate(pass, slot, &stages, &mut stage, &mut body)?,
                Pass::Dispatch {
                    input: name, steps, ..
                } => {
                    let k = input(name, Records)?;
                    stage.reads.insert(k);
                    stage.indirect.insert(
                        0,
                        Indirect {
                            buffer: k,
                            offset: 0,
                        },
                    );
                    stage.dispatches.push(stages[k].elements);
                    kernel(steps, &mut stage, &stages, slot, &mut body)?;
                }
                Pass::BuildTree { .. } | Pass::Aggregate { .. } | Pass::Traverse { .. } => {
                    sparse::lower(
                        pass,
                        &self.passes,
                        slot,
                        &stages,
                        &mut stage,
                        &mut body,
                        count,
                    )?;
                }
                Pass::Histogram { .. }
                | Pass::Scan { .. }
                | Pass::Scatter { .. }
                | Pass::Reduce { .. }
                | Pass::BarnesHut { .. } => {
                    hierarchy::lower(pass, slot, &stages, &mut stage, &mut body, count)?;
                }
                Pass::Deposit { .. } => {
                    ensure!(nodes <= 65536, "mesh exceeds storage budget");
                    stage.elements = nodes;
                    stage.format = MassU32;
                    writeln!(body, "deposit(src[i].xy,inertia(i),b{slot},stats);")?;
                }
                Pass::Gravity {
                    input: key,
                    strength,
                    softening,
                    ..
                } => {
                    let k = input(key, MassU32)?;
                    stage.reads.insert(k);
                    budget += u64::from(nodes) * u64::from(nodes);
                    ensure!(
                        budget <= 32_000_000
                            && (0.01..=4096.).contains(softening)
                            && strength.abs() <= 10000.,
                        "invalid gravity parameters or mesh budget exceeded"
                    );
                    stage.threads = nodes;
                    stage.elements = nodes;
                    stage.format = GridF32x2;
                    writeln!(
                        body,
                        "b{slot}[i]=gravity(i,b{k},{strength:?}f,{softening:?}f);"
                    )?;
                }
                Pass::Sample { input: key, .. } => {
                    let k = input(key, GridF32x2)?;
                    stage.reads.insert(k);
                    writeln!(body, "b{slot}[i]=interpolate(src[i].xy,b{k});")?;
                }
                Pass::Kernel { steps, .. } => kernel(steps, &mut stage, &stages, slot, &mut body)?,
            }
            write!(
                shader,
                "kernel void graph{slot}(uint lane_id [[thread_position_in_grid]],constant Config &c [[buffer(0)]],constant uint &phase [[buffer(6)]],device const float4 *src [[buffer(1)]],device atomic_uint *stats [[buffer(5)]],device atomic_uint *claims [[buffer(7)]]"
            )?;
            if matches!(
                pass,
                Pass::Records { .. } | Pass::Links { .. } | Pass::Solve { .. }
            ) {
                shader += ",constant uint *widths [[buffer(3)]]";
            }
            if matches!(stage.format, TypedPool | PersistentLinks) {
                shader += ",device const uint *previous [[buffer(2)]]";
            }
            if stage.format == HeapState {
                shader += ",device const float4 *previous [[buffer(2)]]";
            }
            for &r in &stage.reads {
                if r == slot {
                    continue;
                }
                if r > slot {
                    write!(shader, ",device const uint *b{r} [[buffer({})]]", 8 + r)?;
                    continue;
                }
                let ty = match stages[r].format {
                    MassU32 | HistogramU32 | OffsetsU32 | MortonIndices => "uint",
                    PersistentLinks => "uint",
                    TypedPool => {
                        let mode = if matches!(pass, Pass::Solve { .. } | Pass::Records { .. }) {
                            ""
                        } else {
                            "const "
                        };
                        write!(shader, ",device {mode}uint *b{r} [[buffer({})]]", 8 + r)?;
                        continue;
                    }
                    HeapState => {
                        write!(shader, ",device float4 *b{r} [[buffer({})]]", 8 + r)?;
                        continue;
                    }
                    Adjacency | Records | SparseTopology => "uint",
                    SparseAggregate | QuadtreeMoments => "float4",
                    ParticleI32x2 => "int2",
                    _ => "float2",
                };
                write!(shader, ",device const {ty} *b{r} [[buffer({})]]", 8 + r)?;
            }
            let output = match stage.format {
                HistogramU32 | MassU32 => "atomic_uint",
                OffsetsU32 | MortonIndices => "uint",
                PersistentLinks | TypedPool => "uint",
                HeapState => "float4",
                Adjacency | Records | SparseTopology => "atomic_uint",
                SparseAggregate | QuadtreeMoments => "float4",
                ParticleI32x2 => "atomic_int",
                _ => "float2",
            };
            writeln!(
                shader,
                ",device {output} *b{slot} [[buffer({})]]){{\nuint i=lane_id;\n{body}}}",
                8 + slot
            )?;
            if stage.dispatches.is_empty() {
                stage.dispatches.push(stage.threads);
            }
            ensure!(stage.dispatches.len() <= 33, "too many hierarchy levels");
            if stage.storage == 0 {
                stage.storage = stage.elements * if stage.format == MassU32 { 4 } else { 8 };
            }
            stages.push(stage);
        }
        ensure!(
            stages.last().unwrap().format == ParticleF32x2,
            "graph result must be float2 acceleration per particle"
        );
        Ok(Schedule { stages, shader })
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Enqueue {
    SelfOnly,
    Neighbors,
    Both,
}
#[path = "arena.rs"]
mod arena;
#[path = "sparse.rs"]
mod sparse;
#[path = "typed.rs"]
pub mod typed;
#[path = "worklist.rs"]
mod worklist;
#[derive(Clone, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Combine {
    Sum,
    Min,
    Max,
}
#[path = "hierarchy.rs"]
mod hierarchy;

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    fn make(passes: serde_json::Value) -> Graph {
        serde_json::from_value(json!({"spacing":32,"passes":passes})).unwrap()
    }

    #[test]
    fn type_and_schedule_dependencies() {
        let graph = make(json!([
            {"op":"deposit","name":"rho"},
            {"op":"gravity","name":"grid","input":"rho","strength":8,"softening":48},
            {"op":"sample","name":"pull","input":"grid"},
            {"op":"kernel","name":"sum","steps":[["load","a","b","pull","index"],["atomic_add",0,"a","b"]]},
            {"op":"kernel","name":"out","steps":[["load","a","b","pull","index"],["load","u","v","sum",0],["add","p","a","u"],["store","index","p","v"]]}
        ]));
        let bytes = serde_json::to_vec(&graph).unwrap();
        let saved: Graph = serde_json::from_slice(&bytes).unwrap();
        let plan = saved.lower(1280, 720, 100000).unwrap();
        assert_eq!(plan.stages[0].elements, 984);
        assert_eq!(plan.stages[1].threads, 984);
        assert_eq!(plan.stages[4].reads, BTreeSet::from([2, 3]));
        assert!(plan.stages[3].format == Format::ParticleI32x2);
        assert_eq!(plan.shader, graph.lower(1280, 720, 100000).unwrap().shader);
        assert!(graph.lower(4096, 4096, 100000).is_err());
    }
    #[test]
    fn invalid_graphs_fail_before_codegen() {
        for steps in [
            json!([
                ["load", "a", "b", "out", "index"],
                ["store", "index", "a", "b"]
            ]),
            json!([["store", "index", "u", 0]]),
            json!([["store", 4, 1, 0]]),
            json!([["sub", "wrong", "index", 3], ["store", "wrong", 1, 0]]),
            json!([["mul", "index", 1, 2], ["store", "index", 0, 0]]),
            json!([["store", "index", 0, 1], ["atomic_add", 1, 0, 1]]),
            json!([
                ["load", "a", "b", "velocities", -1],
                ["store", "index", "a", "b"]
            ]),
        ] {
            let g = make(json!([{"op":"kernel","name":"out","steps":steps}]));
            assert!(g.lower(64, 64, 4).is_err(), "{steps}");
        }
        for passes in [
            json!([{"op":"sample","name":"pull","input":"unknown"}]),
            json!([{"op":"deposit","name":"rho"},{"op":"sample","name":"pull","input":"rho"}]),
            json!([{"op":"deposit","name":"rho"},{"op":"deposit","name":"rho"}]),
            json!([{"op":"deposit","name":"rho"}]),
            json!([{"op":"kernel","name":"positions","steps":[["store","index",1,2]]}]),
            json!([{"op":"kernel","name":"sum","steps":[["atomic_add",0,1,2]]}]),
        ] {
            assert!(make(passes).lower(64, 64, 4).is_err());
        }
    }
}
