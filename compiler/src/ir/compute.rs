//! Data-parallel f32 map over stable invocation IDs. The vertex stage reads
//! the resulting float4 stream directly. No model-provided code or addresses.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Op {
    Add,
    Sub,
    Mul,
    Min,
    Max,
    Sin,
    Cos,
    Fract,
    Sqrt,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
pub enum Scalar {
    Reg(u32),
    Constant(f32),
}
#[derive(Clone, Copy, Serialize, Deserialize)]
pub enum Blend {
    Additive,
    Replace,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Points {
    pub xy: [u32; 2],
    pub tint: u32,
    pub colors: [[u8; 3]; 2],
    pub size: u32,
    pub blend: Blend,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Float4Buffer {
    pub elements: u32,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Dispatch {
    pub output: Float4Buffer,
    pub workgroup: u32,
    pub instructions: Vec<(Op, Scalar, Scalar)>,
    pub points: Points,
}

impl Dispatch {
    // Little endian word ABI shared by the CPU reference and Metal encoders.
    // Sources below 32 are registers. A tag in the opcode marks immediate bits.
    pub fn words(&self, clear: [u8; 3]) -> Result<Vec<u32>> {
        let p = &self.points;
        let n = self.instructions.len();
        ensure!(
            (1..=250000).contains(&self.output.elements)
                && (1..=4).contains(&p.size)
                && matches!(self.workgroup, 32 | 64 | 128 | 256)
                && (1..=26).contains(&n),
            "invalid compute extent"
        );
        ensure!(
            [p.xy[0], p.xy[1], p.tint].iter().all(|i| *i < 6 + n as u32),
            "invalid vertex binding"
        );
        let rgb = |[r, g, b]: [u8; 3]| u32::from_be_bytes([0, r, g, b]);
        let mut words = vec![
            self.output.elements,
            p.size,
            matches!(p.blend, Blend::Additive) as u32,
            rgb(p.colors[0]),
            rgb(p.colors[1]),
            p.xy[0],
            p.xy[1],
            p.tint,
            n as u32,
            rgb(clear),
            self.workgroup,
            0,
        ];
        for (i, &(op, a, b)) in self.instructions.iter().enumerate() {
            let mut code = match op {
                Op::Add => 0,
                Op::Sub => 1,
                Op::Mul => 2,
                Op::Min => 3,
                Op::Max => 4,
                Op::Sin => 5,
                Op::Cos => 6,
                Op::Fract => 7,
                Op::Sqrt => 8,
            };
            let mut operand = |s, tag| -> Result<u32> {
                Ok(match s {
                    Scalar::Reg(r) => {
                        ensure!(r < 6 + i as u32, "read before definition");
                        r
                    }
                    Scalar::Constant(v) => {
                        ensure!(v.is_finite() && v.abs() <= 1e6, "invalid GPU literal");
                        code |= tag;
                        v.to_bits()
                    }
                })
            };
            let x = operand(a, 16)?;
            let y = operand(b, 32)?;
            words.extend([code, x, y]);
        }
        Ok(words)
    }
}

/// Two float4 streams. Each invocation reads the current generation and
/// writes its own (x,y,vx,vy) in the other stream. Stable IDs are indices.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PingPong {
    pub position_velocity: Float4Buffer,
    pub seed: u32,
    pub speed_per_second: f32,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct UniformGrid {
    pub cell_pixels: u32,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct DiskCollisions {
    pub radius: u32,
    pub restitution: f32,
}
/// Ordered batches of concurrent linked-list cursors. No shader text,
/// addresses or loop bounds are accepted from the planning model.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Traversals {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub spatial: Option<SpatialIndex>,
    pub compact: Vec<Vec<u8>>,
    pub wide: Vec<Vec<u8>>,
}

/// A blocked grid of linked-list heads. Edge tiles include unused padding.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SpatialIndex {
    pub tile_width: u32,
    pub tile_height: u32,
    pub column_major: bool,
    pub prepare_width: u32,
}

impl SpatialIndex {
    pub fn validate(&self) -> Result<()> {
        ensure!(
            matches!(self.tile_width, 2 | 4 | 8 | 16)
                && matches!(self.tile_height, 2 | 4 | 8 | 16)
                && matches!(self.prepare_width, 64 | 128 | 256),
            "invalid tile dimensions or prepare dispatch"
        );
        Ok(())
    }
}

impl Traversals {
    pub fn validate(&self) -> Result<()> {
        if let Some(index) = &self.spatial {
            index.validate()?;
        }
        for (batches, widths) in [(&self.compact, 1..=3), (&self.wide, 4..=8)] {
            let mut cells: Vec<_> = batches.iter().flatten().copied().collect();
            cells.sort_unstable();
            ensure!(
                cells == [0, 1, 2, 3, 4, 5, 6, 7, 8] && batches.iter().all(|b| !b.is_empty()),
                "each traversal must cover cells 0 through 8 exactly once in nonempty batches"
            );
            ensure!(
                widths.contains(&batches.iter().map(Vec::len).max().unwrap()),
                "compact maximum batch size must be 1–3 and wide maximum must be 4–8"
            );
        }
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
pub struct ParticlePipeline {
    // Derived only at graphics lowering. Never execute a model-supplied host plan.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_program: Option<Vec<Vec<[u32; 4]>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_program: Option<Vec<Vec<[u32; 4]>>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub traversals: Option<Traversals>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graph: Option<super::gpu::Graph>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub collections: Vec<Species>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub kernels: Vec<ForceKernel>,
    pub buffers: PingPong,
    pub partition: UniformGrid,
    pub collisions: DiskCollisions,
    pub velocity_colors: [[u8; 3]; 2],
}
mod host;
impl ParticlePipeline {
    pub fn validate(&self, width: usize, height: usize) -> Result<()> {
        self.force_source()?;
        if self.pass_program.is_some() {
            ensure!(
                self.pass_program == self.pass_lowering(),
                "stale pass placement"
            );
        }
        if self.host_program.is_some() {
            ensure!(
                self.host_program == self.host_lowering(),
                "stale host program"
            );
        }
        if let Some(programs) = &self.traversals {
            programs.validate()?;
            ensure!(
                self.graph.is_none() || self.host_lowering().is_some(),
                "graph traversal plans require indexed kernel passes"
            );
            ensure!(
                !self.kernels.iter().any(|k| k.from.is_some()),
                "batched traversal requires independent collision search"
            );
        }
        let r = self.collisions.radius;
        let cell = self.partition.cell_pixels;
        let count = self.buffers.position_velocity.elements;
        ensure!(
            (32..=4096).contains(&width)
                && (32..=4096).contains(&height)
                && (2..=250000).contains(&count)
                && (1..=2).contains(&r),
            "invalid disk extent"
        );
        if let Some(graph) = &self.graph {
            graph.lower(width, height, count)?;
        }
        let diameter = 2 * r as usize;
        ensure!(
            count as usize <= (width / diameter) * (height / diameter),
            "disks exceed lattice capacity"
        );
        ensure!(
            (2 * r..=8).contains(&cell),
            "grid cell must cover one diameter and be at most 8 pixels"
        );
        ensure!(
            (0.0..=1.).contains(&self.collisions.restitution)
                && (0.0..=60. * r as f32).contains(&self.buffers.speed_per_second),
            "invalid restitution or speed above one radius per tick"
        );
        Ok(())
    }
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Species {
    pub name: String,
    pub count: u32,
    pub mass: f32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub end_mass: Option<f32>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ForceKernel {
    pub on: String,
    pub from: Option<String>,
    pub instructions: Vec<(Op, Scalar, Scalar)>,
    pub force: [Scalar; 2],
}

pub fn force_inputs(pair: bool) -> &'static [&'static str] {
    let inputs = &[
        "x",
        "y",
        "vx",
        "vy",
        "mass",
        "time",
        "index",
        "dx",
        "dy",
        "distance",
        "dvx",
        "dvy",
        "other_mass",
    ];
    &inputs[..if pair { inputs.len() } else { 7 }]
}

impl ParticlePipeline {
    /// Lower typed registers to straight-line MSL. Only compiler-owned tokens,
    /// checked numeric literals and bounded integer indices reach the shader.
    pub fn force_source(&self) -> Result<String> {
        use anyhow::Context;
        use std::fmt::Write;
        ensure!(
            self.collections.len() <= 8 && self.kernels.len() <= 16,
            "too many collections or kernels"
        );
        let mut s = String::from("uint species(uint id) {\n");
        let mut total = 0u32;
        for (i, c) in self.collections.iter().enumerate() {
            ensure!(
                crate::spec::identifier(&c.name)
                    && !self.collections[..i].iter().any(|a| a.name == c.name),
                "invalid or duplicate collection"
            );
            ensure!(
                c.count > 0
                    && (0.001..=1e4).contains(&c.mass)
                    && c.end_mass
                        .is_none_or(|m| c.count > 1 && (0.001..=1e4).contains(&m)),
                "invalid collection size or mass"
            );
            total = total.checked_add(c.count).context("collection overflow")?;
            writeln!(s, "if(id<{total}u) return {i}u;")?;
        }
        ensure!(
            (total == 0 && self.kernels.is_empty())
                || total == self.buffers.position_velocity.elements,
            "invalid GPU population"
        );
        s.push_str("return 0u; }\nfloat inertia(uint id) { uint group=species(id);\n");
        for (i, c) in self.collections.iter().enumerate() {
            if let Some(end) = c.end_mass {
                let start: u32 = self.collections[..i].iter().map(|c| c.count).sum();
                writeln!(
                    s,
                    "if(group=={i}u) return fma({end:?}f-{:?}f,float(id-{start}u)/{}.f,{:?}f);",
                    c.mass,
                    c.count - 1,
                    c.mass
                )?;
            } else {
                writeln!(s, "if(group=={i}u) return {:?}f;", c.mass)?;
            }
        }
        s.push_str("return 1.f; }\n");
        let condition = |name: &str, variable: &str| -> Result<String> {
            if name == "*" {
                return Ok("true".into());
            }
            let id = self
                .collections
                .iter()
                .position(|c| c.name == name)
                .with_context(|| format!("unknown GPU collection {name}"))?;
            Ok(format!("{variable}=={id}u"))
        };
        for pair in [false, true] {
            let function = if pair { "pair_force" } else { "body_force" };
            writeln!(
                s,
                "float2 {function}(uint i,uint j,float4 a,float4 b,float time) {{
                uint g=species(i),h=species(j);
                float2 value=float2(0);"
            )?;
            let args = [
                "a.x",
                "a.y",
                "(a.z*60.f)",
                "(a.w*60.f)",
                "inertia(i)",
                "time",
                "float(i)",
                "(b.x-a.x)",
                "(b.y-a.y)",
                "length(b.xy-a.xy)",
                "((b.z-a.z)*60.f)",
                "((b.w-a.w)*60.f)",
                "inertia(j)",
            ];
            let inputs = &args[..force_inputs(pair).len()];
            for k in self.kernels.iter().filter(|k| k.from.is_some() == pair) {
                ensure!(k.instructions.len() <= 26, "force program too large");
                let mut cond = condition(&k.on, "g")?;
                if let Some(from) = &k.from {
                    cond += " && ";
                    cond += &condition(from, "h")?;
                }
                writeln!(s, "if({cond}) {{")?;
                let read = |v: Scalar, n: usize| -> Result<String> {
                    match v {
                        Scalar::Constant(x) => {
                            ensure!(x.is_finite() && x.abs() <= 1e6, "invalid force literal");
                            Ok(format!("{x:?}f"))
                        }
                        Scalar::Reg(id) => {
                            let id = id as usize;
                            ensure!(id < inputs.len() + n, "unbound force register");
                            Ok(if id < inputs.len() {
                                inputs[id].to_string()
                            } else {
                                format!("r{}", id - inputs.len())
                            })
                        }
                    }
                };
                for (n, &(op, l, r)) in k.instructions.iter().enumerate() {
                    let x = read(l, n)?;
                    let y = read(r, n)?;
                    let expr = match op {
                        Op::Add => format!("{x} + {y}"),
                        Op::Sub => format!("{x} - {y}"),
                        Op::Mul => format!("{x} * {y}"),
                        Op::Min => format!("min({x},{y})"),
                        Op::Max => format!("max({x},{y})"),
                        Op::Sin => format!("sin({x})"),
                        Op::Cos => format!("cos({x})"),
                        Op::Fract => format!("fract({x})"),
                        Op::Sqrt => format!("sqrt(max({x},0.f))"),
                    };
                    writeln!(s, "float r{n}={expr};")?;
                }
                let n = k.instructions.len();
                writeln!(
                    s,
                    "value+=float2({},{}); }}",
                    read(k.force[0], n)?,
                    read(k.force[1], n)?
                )?;
            }
            s.push_str("return value; }\n");
        }
        Ok(s)
    }
}

impl ParticlePipeline {
    /// Persistent payload ordering is independent of dispatch order and physical buffers.
    pub fn checkpoint_schema(&self) -> Result<String> {
        use super::gpu::Pass;
        let p = self;
        let mut schema = if p.collections.is_empty() {
            format!(" gas1:{}", p.buffers.position_velocity.elements)
        } else {
            format!(
                " gas2:{}",
                p.collections
                    .iter()
                    .map(|c| format!("{}={}", c.name, c.count))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        };

        let mut heaps = Vec::new();
        let mut pools = std::collections::BTreeMap::new();
        let mut links = std::collections::BTreeMap::new();
        if let Some(g) = &self.graph {
            for op in &g.passes {
                match op {
                    Pass::Heap { name, .. } => heaps.push(name),
                    Pass::Records {
                        name,
                        fields,
                        capacity,
                        initial_capacity,
                        ..
                    } => {
                        pools.insert(
                            name,
                            (
                                fields,
                                capacity.unwrap_or(self.buffers.position_velocity.elements),
                                initial_capacity,
                            ),
                        );
                    }
                    Pass::Links {
                        name,
                        records,
                        degree,
                        initial_degree,
                        ..
                    } => {
                        links.insert(name, (records, degree, initial_degree.is_some()));
                    }
                    _ => (),
                }
            }
        }
        heaps.sort();
        for name in heaps {
            schema.push_str(&format!(":heap1={name}"));
        }
        let mut layout = vec![];
        for (name, (fields, cap, initial)) in pools {
            if let Some(initial) = initial {
                layout.push(format!("elastic:{cap}:{initial}"));
            }
            layout.push(serde_json::to_string(&("pool", name, fields))?);
        }
        for (name, (records, degree, dynamic)) in links {
            if dynamic {
                layout.push("dynamic".into());
            }
            layout.push(serde_json::to_string(&("links", name, records, degree))?);
        }
        if !layout.is_empty() {
            schema.push_str(&format!(
                ":records1={}",
                blake3::hash(&serde_json::to_vec(&layout)?)
            ));
        }
        Ok(schema)
    }
}
