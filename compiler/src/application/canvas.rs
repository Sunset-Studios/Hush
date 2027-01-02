//! Lower validated callbacks to typed numeric functions. The Rust
//! runtime receives only descriptors, never expressions or executable text.
use super::*;
use crate::ir::collection::{Index, ObjectRead};
use crate::ir::graphics::{Draw, Field, Format, InstanceBuffer, Operand, Pass, Target};
use std::collections::BTreeMap;
use std::collections::BTreeSet;

pub(super) type Assignments = BTreeMap<String, Expr>;
const CONTEXT: [&str; 4] = ["i", "tick", "dt", "value"];

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum Expr {
    Uniform([f64; 2]),
    Text(String),
    Number(Number),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Rect {
    x: Expr,
    y: Expr,
    w: Expr,
    h: Expr,
    color: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Circle {
    pub(super) x: String,
    pub(super) y: String,
    pub(super) radius: f64,
    pub(super) color: String,
}

#[derive(Serialize, Deserialize)]
pub struct Plan {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) dispatch: Option<crate::ir::compute::Dispatch>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) particles: Option<crate::ir::compute::ParticlePipeline>,
    #[serde(skip)]
    pub(super) imports: std::collections::BTreeSet<String>,
    pub(super) width: usize,
    pub(super) height: usize,
    pub(super) background: String,
    #[serde(flatten)]
    pub(super) layout: Layout,
}

#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Layout {
    Single(Collection),
    Named {
        collections: BTreeMap<String, Collection>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        physics: Option<crate::ir::physics::Scene>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Collection {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) ids: Vec<String>,
    pub(super) count: usize,
    pub(super) init: Assignments,
    pub(super) update: Assignments,
    pub(super) actions: BTreeMap<String, Assignments>,
    pub(super) draw: Vec<Rect>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) circles: Vec<Circle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) space: Option<spatial::Space>,
}

pub(super) fn color(s: &str) -> Result<[u8; 3]> {
    let s = s.strip_prefix('#').unwrap_or(s);
    ensure!(
        s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit()),
        "expected six RGB hex digits"
    );
    let [_, r, g, b] = u32::from_str_radix(s, 16)?.to_be_bytes();
    Ok([r, g, b])
}

pub(super) fn identifier(s: &str) -> bool {
    s.len() <= 32
        && s.starts_with(|c: char| c.is_ascii_alphabetic())
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

#[derive(Default)]
pub(super) struct Kernels {
    imports: std::collections::BTreeSet<String>,
    fields: Vec<String>,
    local: BTreeSet<String>,
    pub(super) collections: BTreeMap<String, crate::ir::collection::Layout>,
    count: usize,
    reads: Vec<ObjectRead>,
    code: Vec<String>,
    draws: Vec<Draw>,
}

impl Kernels {
    fn object_read(&mut self, name: &str, selector: &str, field: &str) -> Result<usize> {
        let target = self
            .collections
            .get(name)
            .with_context(|| format!("unknown collection {name}"))?;
        let index = if selector == "i" {
            Index::Current
        } else if let Ok(n) = selector.parse::<usize>() {
            Index::Constant(n)
        } else if self.local.contains(selector) {
            Index::Field(self.slot(selector)?)
        } else {
            Index::Constant(
                *target
                    .ids
                    .get(selector)
                    .with_context(|| format!("unknown local index or object ID {selector}"))?,
            )
        };
        let read = target
            .read(index, field, self.count)
            .map_err(anyhow::Error::msg)?;
        let slot = if let Some(slot) = self.reads.iter().position(|r| *r == read) {
            slot
        } else {
            ensure!(self.reads.len() < 16, "too many object reads");
            self.reads.push(read);
            self.reads.len() - 1
        };
        Ok(1 + CONTEXT.len() + self.fields.len() + slot)
    }

    fn compile(&mut self, expr: &Expr, initial: bool) -> Result<Operand> {
        let text = match expr {
            Expr::Uniform([lo, hi]) => {
                ensure!(
                    initial && lo <= hi && (hi - lo).is_finite(),
                    "invalid uniform initializer"
                );
                return Ok(Operand::Uniform(*lo, *hi));
            }
            Expr::Text(s) => s.clone(),
            Expr::Number(n) => n.to_string(),
        };
        ensure!(
            text.len() <= 200 && !text.contains("//") && !text.contains('`'),
            "invalid callback"
        );
        let text = text.trim();
        let text = text
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(text);
        if let Ok(n) = text.parse::<f64>() {
            ensure!(n.is_finite(), "nonfinite literal");
            return Ok(Operand::Literal(n));
        }
        let code = if text.contains('[') {
            let mut terms = vec![];
            let mut depth = 0usize;
            let mut tokens = pointers::lex(text)?.into_iter().peekable();
            while let Some(token) = tokens.next() {
                match token.as_str() {
                    "(" => depth += 1,
                    ")" => depth = depth.saturating_sub(1),
                    "," if depth == 0 => anyhow::bail!(
                        "expected one scalar formula per item, got a list: {text}. Use the variable i for the zero-based index"
                    ),
                    _ => (),
                }
                if tokens.peek().is_some_and(|t| t == "[") {
                    ensure!(!initial, "initializers may only read i");
                    let parts = tokens.by_ref().take(5).collect::<Vec<_>>();
                    ensure!(
                        parts.len() == 5 && parts[2] == "]" && parts[3] == ".",
                        "expected collection[index].field"
                    );
                    let slot = self.object_read(&token, &parts[1], &parts[4])?;
                    terms.push(format!("input[{slot}]"));
                    continue;
                }
                if self.imports.contains(&token) && tokens.peek().is_some_and(|t| t == "(") {
                    terms.push(format!("hc_external_{token}"));
                    continue;
                }
                let slot = CONTEXT.iter().position(|s| *s == token).or_else(|| {
                    self.fields
                        .iter()
                        .position(|s| s == &token && self.local.contains(s))
                        .map(|n| n + CONTEXT.len())
                });
                if let Some(n) = slot {
                    ensure!(!initial || n == 0, "initializers may only read i");
                    terms.push(format!("input[{}]", n + 1));
                } else if let Ok(n) = token.parse::<f64>() {
                    ensure!(n.is_finite(), "nonfinite literal");
                    terms.push(format!("{n:?}"));
                } else {
                    ensure!(
                        matches!(
                            token.as_str(),
                            "+" | "-" | "*" | "/" | "(" | ")" | "," | "min" | "max" | "sqrt"
                        ),
                        "unknown callback token {token}"
                    );
                    terms.push(token);
                }
            }
            ensure!(!terms.is_empty(), "empty callback");
            terms.join(" ")
        } else {
            use crate::ir::application::{Scalar, expression};
            expression(text, true, &self.imports, |name| {
                let slot = CONTEXT
                    .iter()
                    .position(|s| *s == name)
                    .or_else(|| {
                        self.fields
                            .iter()
                            .position(|s| s == name && self.local.contains(s))
                            .map(|n| n + CONTEXT.len())
                    })
                    .with_context(|| format!("unknown callback operand {name}"))?;
                ensure!(!initial || slot == 0, "initializers may only read i");
                Ok(Scalar::input(slot + 1))
            })?
            .to_string()
        };
        Ok(Operand::Call(self.intern(code)?))
    }

    pub(super) fn slot(&self, name: &str) -> Result<usize> {
        self.fields
            .iter()
            .position(|s| s == name)
            .with_context(|| format!("unknown field {name}"))
    }

    pub(super) fn intern(&mut self, code: String) -> Result<usize> {
        let index = if let Some(slot) = self.code.iter().position(|s| s == &code) {
            slot + 1
        } else {
            ensure!(self.code.len() < 64, "too many distinct callbacks");
            self.code.push(code);
            self.code.len()
        };
        Ok(index)
    }

    fn assignments(&mut self, map: &Assignments, initial: bool) -> Result<String> {
        ensure!(
            map.keys().all(|k| self.local.contains(k)),
            "assignment to undeclared field"
        );
        let mut ops = vec![];
        for field in self.fields.clone() {
            ops.push(match map.get(&field) {
                Some(expr) => self.compile(expr, initial)?.emit(),
                None => "Op::Keep".into(),
            });
        }
        Ok(format!("[{}]", ops.join(",")))
    }
}

fn valid_field(name: &str) -> bool {
    identifier(name) && !CONTEXT.contains(&name) && !matches!(name, "min" | "max" | "sqrt")
}

impl Collection {
    fn lower(
        &self,
        k: &mut Kernels,
        start: usize,
        name: &str,
        ids: &[String],
        persist: bool,
    ) -> Result<String> {
        let mut circles = vec![];
        let mut disks = vec![];
        for c in &self.circles {
            ensure!((0.5..=64.).contains(&c.radius), "invalid circle radius");
            let (x, y, r, rgb) = (
                k.slot(&c.x)?,
                k.slot(&c.y)?,
                c.radius as u32,
                color(&c.color)?,
            );
            disks.push(([Field(x), Field(y)], r, rgb));
            circles.push(format!("({x},{y},{r},{rgb:?})"));
        }
        let init = k.assignments(&self.init, true)?;
        let update = k.assignments(&self.update, false)?;
        let indexed = self.update.values().any(|e| match e {
            Expr::Text(text) => text
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|v| v == "i"),
            _ => false,
        });
        let mut actions = vec![];
        for (name, assign) in &self.actions {
            ensure!(
                identifier(name) && !matches!(name.as_str(), "pause" | "quit" | "reset" | "reload"),
                "invalid or reserved command {name}"
            );
            actions.push(format!("({name:?},{})", k.assignments(assign, false)?));
        }
        let mut shapes = vec![];
        let mut rects = vec![];
        for rect in &self.draw {
            let geometry = [
                k.compile(&rect.x, false)?,
                k.compile(&rect.y, false)?,
                k.compile(&rect.w, false)?,
                k.compile(&rect.h, false)?,
            ];
            let rgb = color(&rect.color)?;
            rects.push((geometry, rgb));
            shapes.push(format!(
                "([{}],{rgb:?})",
                geometry.map(|arg| arg.emit()).join(",")
            ));
        }
        k.draws.push(Draw::Rows {
            start,
            count: self.count,
            disks,
            rects,
        });

        let mut targets = BTreeMap::new();
        for read in &k.reads {
            if let Index::Field(slot) = read.index {
                let target = k
                    .collections
                    .iter()
                    .find(|(_, layout)| layout.start == read.start)
                    .context("missing reference target")?
                    .0;
                ensure!(
                    targets
                        .insert(slot, target.as_str())
                        .is_none_or(|old| old == target),
                    "ambiguous reference field {}",
                    k.fields[slot]
                );
            }
        }
        let columns = self
            .init
            .keys()
            .filter(|_| persist)
            .map(|field| {
                let slot = k.slot(field)?;
                Ok((slot, targets.get(&slot).copied().unwrap_or("")))
            })
            .collect::<Result<Vec<_>>>()?;
        let keys = ids.iter().map(String::as_str).collect::<Vec<_>>();
        let migration = crate::ir::collection::Migration {
            name,
            ids: &keys,
            columns: &columns,
        };
        let refs = k
            .reads
            .iter()
            .map(|r| {
                let ObjectRead {
                    start,
                    count,
                    index,
                    field,
                } = r;
                let index = match index {
                    Index::Constant(n) => format!("Constant({n})"),
                    Index::Current => "Current".into(),
                    Index::Field(n) => format!("Field({n})"),
                };
                format!(
                    "ObjectRead{{start:{start},count:{count},index:Index::{index},field:{field}}}"
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        Ok(format!(
            "Group{{migration:Migration{{name:{:?},ids:&{:?},columns:&{:?}}},start:{start},count:{},init:{init},update:{update},actions:&[{}],shapes:&[{}],circles:&[{}],reads:&[{refs}],indexed:{indexed}}}",
            migration.name,
            migration.ids,
            migration.columns,
            self.count,
            actions.join(","),
            shapes.join(","),
            circles.join(",")
        ))
    }
}

use crate::ir::compute::{Op, Scalar};

#[derive(Deserialize)]
struct Step(String, Op, Value, #[serde(default)] Option<Value>);

fn lower_steps<'a>(
    steps: &'a [Step],
    names: &mut Vec<&'a str>,
) -> Result<Vec<(Op, Scalar, Scalar)>> {
    ensure!(steps.len() <= 26, "too many GPU instructions");
    let reg = |names: &[&str], key: &str| {
        names
            .iter()
            .position(|n| *n == key)
            .map(|i| i as u32)
            .with_context(|| format!("unknown GPU register {key}"))
    };
    let mut instructions = vec![];
    for Step(name, op, a, b) in steps {
        let unary = matches!(op, Op::Sin | Op::Cos | Op::Fract | Op::Sqrt);
        ensure!(
            !unary || b.as_ref().is_none_or(|v| v.as_f64() == Some(0.)),
            "unexpected argument for unary operation"
        );
        ensure!(
            identifier(name) && !names.contains(&name.as_str()),
            "duplicate or invalid GPU register {name}"
        );
        let operand = |v: &Value| -> Result<Scalar> {
            Ok(if let Some(x) = v.as_f64() {
                Scalar::Constant(x as f32)
            } else {
                Scalar::Reg(reg(&names, v.as_str().context("expected scalar")?)?)
            })
        };
        instructions.push((
            *op,
            operand(a)?,
            if unary {
                Scalar::Constant(0.)
            } else {
                operand(b.as_ref().context("missing second argument")?)?
            },
        ));
        names.push(name);
    }

    Ok(instructions)
}

impl Plan {
    pub(super) fn particles(reply: &str) -> Result<Self> {
        use crate::ir::compute::*;
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Kernel {
            on: String,
            from: Option<String>,
            steps: Vec<Step>,
            force: [Value; 2],
        }
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Spec {
            width: usize,
            height: usize,
            count: Option<u32>,
            graph: Option<crate::ir::gpu::Graph>,
            #[serde(default)]
            collections: Vec<Species>,
            #[serde(default)]
            kernels: Vec<Kernel>,
            seed: u32,
            speed: f32,
            radius: u32,
            cell: u32,
            restitution: f32,
            background: String,
            left: String,
            right: String,
        }
        let s = structured::decode::<Spec>(reply)?;
        ensure!(
            s.collections.len() <= 8 && s.kernels.len() <= 16,
            "too many collections or kernels"
        );
        let count = if s.collections.is_empty() {
            s.count.context("missing count")?
        } else {
            let total = s
                .collections
                .iter()
                .try_fold(0u32, |n, c| n.checked_add(c.count))
                .context("population overflow")?;
            ensure!(
                s.count.is_none_or(|v| v == total),
                "inconsistent population"
            );
            total
        };
        let mut kernels = vec![];
        for k in &s.kernels {
            let mut names = force_inputs(k.from.is_some()).to_vec();
            let instructions = lower_steps(&k.steps, &mut names)?;
            let scalar = |v: &Value| -> Result<Scalar> {
                if let Some(n) = v.as_f64() {
                    return Ok(Scalar::Constant(n as f32));
                }
                let key = v.as_str().context("invalid force output")?;
                Ok(Scalar::Reg(
                    names
                        .iter()
                        .position(|n| *n == key)
                        .with_context(|| format!("unknown force output {key}"))?
                        as u32,
                ))
            };
            kernels.push(ForceKernel {
                on: k.on.clone(),
                from: k.from.clone(),
                instructions,
                force: [scalar(&k.force[0])?, scalar(&k.force[1])?],
            });
        }
        let pipeline = ParticlePipeline {
            pass_program: None,
            host_program: None,
            traversals: None,
            graph: s.graph,
            collections: s.collections,
            kernels,
            buffers: PingPong {
                position_velocity: Float4Buffer { elements: count },
                seed: s.seed,
                speed_per_second: s.speed,
            },
            partition: UniformGrid {
                cell_pixels: s.cell,
            },
            collisions: DiskCollisions {
                radius: s.radius,
                restitution: s.restitution,
            },
            velocity_colors: [color(&s.left)?, color(&s.right)?],
        };
        pipeline.validate(s.width, s.height)?;
        let mut plan = Self::clock(s.width, s.height, s.background)?;
        plan.particles = Some(pipeline);
        Ok(plan)
    }
    fn clock(width: usize, height: usize, background: String) -> Result<Self> {
        Ok(serde_json::from_value(serde_json::json!({
            "width":width,"height":height,"background":background,
            "count":1,"init":{"seconds":0},"update":{"seconds":"seconds+dt"},
            "actions":{},"draw":[]
        }))?)
    }
    pub(super) fn compute(reply: &str) -> Result<Self> {
        use crate::ir::compute::*;

        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Spec {
            width: usize,
            height: usize,
            background: String,
            count: u32,
            steps: Vec<Step>,
            position: [String; 2],
            tint: String,
            colors: [String; 2],
            size: u32,
            blend: Blend,
        }
        let s = structured::decode::<Spec>(reply)?;
        let mut names = vec!["index", "time", "u", "v", "w", "z"];
        let instructions = lower_steps(&s.steps, &mut names)?;
        let reg = |names: &[&str], key: &str| {
            names
                .iter()
                .position(|n| *n == key)
                .map(|i| i as u32)
                .with_context(|| format!("unknown GPU register {key}"))
        };
        let points = Points {
            xy: [reg(&names, &s.position[0])?, reg(&names, &s.position[1])?],
            tint: reg(&names, &s.tint)?,
            colors: [color(&s.colors[0])?, color(&s.colors[1])?],
            size: s.size,
            blend: s.blend,
        };
        let dispatch = Dispatch {
            output: Float4Buffer { elements: s.count },
            workgroup: 128,
            instructions,
            points,
        };
        dispatch.words(color(&s.background)?)?;
        // Only the clock is persistent. Instance attributes are functions of ID and time.
        let mut plan = Self::clock(s.width, s.height, s.background)?;
        plan.dispatch = Some(dispatch);
        Ok(plan)
    }

    pub(super) fn decode(reply: &str) -> Result<Self> {
        let mut value = structured::decode::<Value>(reply)?;
        if value.get("collections").is_some() && value.get("ids").is_some() {
            let ids = value.as_object_mut().unwrap().remove("ids").unwrap();
            for (name, keys) in ids.as_object().context("expected IDs by collection name")? {
                let group = value["collections"]
                    .get_mut(name)
                    .and_then(Value::as_object_mut)
                    .with_context(|| format!("IDs for unknown collection {name}"))?;
                ensure!(
                    group.insert("ids".into(), keys.clone()).is_none(),
                    "duplicate IDs for {name}"
                );
            }
        }
        Ok(serde_json::from_value(value)?)
    }
    pub(super) fn identities(&self) -> BTreeMap<String, Vec<String>> {
        self.groups()
            .into_iter()
            .filter(|(_, c)| !c.ids.is_empty())
            .map(|(name, c)| {
                (
                    if name.is_empty() {
                        "items".into()
                    } else {
                        name.into()
                    },
                    c.ids.clone(),
                )
            })
            .collect()
    }

    pub(super) fn complete_ids(
        &mut self,
        compiler: &Compiler,
        brief: &str,
        prior: &BTreeMap<String, Vec<String>>,
    ) -> Result<()> {
        use serde_json::json;
        let asked = brief
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|word| {
                word.eq_ignore_ascii_case("ids") || word.eq_ignore_ascii_case("identities")
            });
        let missing = self
            .groups()
            .into_iter()
            .filter_map(|(name, c)| {
                let name = if name.is_empty() { "items" } else { name };
                (c.ids.is_empty() && (asked || prior.contains_key(name)))
                    .then_some((name.to_string(), c.count))
            })
            .collect::<BTreeMap<_, _>>();
        if missing.is_empty() {
            return Ok(());
        }
        let mut properties = BTreeMap::new();
        for (name, &count) in &missing {
            ensure!((1..=250000).contains(&count), "invalid collection size");
            let ids = json!({
                "type":"array",
                "items":{"type":"string","pattern":"^[A-Za-z][A-Za-z0-9_]{0,31}$"},
                "minItems":count,"maxItems":count
            });
            let schema = if prior.contains_key(name) || missing.len() == 1 {
                ids
            } else {
                json!({"anyOf":[ids,{"const":[]}]})
            };
            properties.insert(name, schema);
        }
        let schema = json!({
            "type":"object","properties":properties,
            "required":missing.keys().collect::<Vec<_>>(),"additionalProperties":false
        });
        compiler.event("Resolving missing collection IDs");
        let question = format!(
            "{brief}\nReturn IDs for these collection sizes: {}",
            serde_json::to_string(&missing)?
        );
        let reply = compiler.request_schema(ROW_IDS, Value::String(question), Some(&schema))?;
        let result = structured::decode::<BTreeMap<String, Vec<String>>>(&reply)?;
        ensure!(
            result.keys().eq(missing.keys()),
            "return exactly the requested collection names"
        );
        for (name, ids) in result {
            ensure!(
                !ids.is_empty() || !prior.contains_key(&name),
                "missing stable IDs for {name}"
            );
            let c = match &mut self.layout {
                Layout::Single(c) => c,
                Layout::Named { collections, .. } => {
                    collections.get_mut(&name).context("unknown collection")?
                }
            };
            c.ids = ids;
        }
        ensure!(
            !asked || !self.identities().is_empty(),
            "missing requested stable IDs"
        );
        Ok(())
    }

    pub(super) fn groups(&self) -> Vec<(&str, &Collection)> {
        match &self.layout {
            Layout::Single(c) => vec![("", c)],
            Layout::Named { collections, .. } => {
                collections.iter().map(|(n, c)| (n.as_str(), c)).collect()
            }
        }
    }
    pub(super) fn has_action(&self, name: &str) -> bool {
        self.groups()
            .iter()
            .any(|(_, c)| c.actions.contains_key(name))
    }
    fn lower(&self) -> Result<(Kernels, String)> {
        let groups = self.groups();
        if let Some(dispatch) = &self.dispatch {
            dispatch.words(color(&self.background)?)?;
        }
        if let Some(p) = &self.particles {
            ensure!(self.dispatch.is_none(), "multiple compute pipelines");
            p.validate(self.width, self.height)?;
        }
        if self.dispatch.is_some() || self.particles.is_some() {
            let (_, clock) = *groups.first().context("missing compute clock")?;
            ensure!(
                matches!(self.layout, Layout::Single(_))
                    && clock.count == 1
                    && clock.init.len() == 1
                    && clock.init.contains_key("seconds")
                    && clock.ids.is_empty()
                    && clock.space.is_none()
                    && clock.draw.is_empty()
                    && clock.circles.is_empty()
                    && clock.actions.is_empty(),
                "expected a scalar compute clock"
            );
        }
        let named = matches!(self.layout, Layout::Named { .. });
        ensure!(
            (32..=4096).contains(&self.width)
                && (32..=4096).contains(&self.height)
                && (1..=16).contains(&groups.len()),
            "invalid dimensions or collection count"
        );
        let mut ranges = BTreeMap::new();
        let mut total = 0;
        let mut fields = BTreeSet::new();
        let mut commands = BTreeSet::new();
        let mut shapes = usize::from(self.dispatch.is_some() || self.particles.is_some());
        let mut signature = String::new();
        for &(name, c) in &groups {
            ensure!(
                (1..=250000).contains(&c.count) && total + c.count <= 250000,
                "invalid collection size"
            );
            if named {
                ensure!(
                    identifier(name) && c.space.is_none(),
                    "invalid collection name or spatial query in {name}"
                );
                signature += &format!("{name}={},", c.count);
            }
            ensure!(
                !c.init.is_empty() && c.init.keys().all(|n| valid_field(n)),
                "invalid fields in {name}"
            );
            ranges.insert(name, (total, c));
            total += c.count;
            fields.extend(c.init.keys().cloned());
            commands.extend(c.actions.keys().cloned());
            shapes += c.draw.len() + c.circles.len();
        }
        ensure!(
            fields.len() <= 16 && commands.len() <= 16 && (1..=16).contains(&shapes),
            "expected up to 16 fields and commands and 1–16 shapes"
        );
        let mut k = Kernels {
            imports: self.imports.clone(),
            fields: fields.into_iter().collect(),
            ..Default::default()
        };
        let space = spatial::layout(groups[0].1.space.as_ref(), &mut k)?;
        let mut descriptors = vec![];
        if named {
            for (&name, &(start, c)) in &ranges {
                k.collections.insert(
                    name.into(),
                    crate::ir::collection::Layout {
                        start,
                        ids: c
                            .ids
                            .iter()
                            .enumerate()
                            .map(|(i, id)| (id.clone(), i))
                            .collect(),
                        count: c.count,
                        fields: c
                            .init
                            .keys()
                            .map(|n| Ok((n.clone(), k.slot(n)?)))
                            .collect::<Result<_>>()?,
                    },
                );
            }
        }
        let mut max_reads = 0;
        for (name, c) in groups {
            k.local = c.init.keys().cloned().collect();
            k.count = c.count;
            k.reads.clear();
            for circle in &c.circles {
                ensure!(
                    k.local.contains(&circle.x) && k.local.contains(&circle.y),
                    "invalid circle axes"
                );
            }
            let mut ids = c.ids.clone();
            let mut persist = true;
            if let Layout::Named {
                physics: Some(scene),
                ..
            } = &self.layout
            {
                persist = name == "bodies";
                if persist {
                    ids = scene.bodies.iter().map(|b| b.id.clone()).collect();
                }
            }
            crate::ir::collection::check_ids(&ids, c.count).map_err(anyhow::Error::msg)?;
            descriptors.push(c.lower(
                &mut k,
                ranges[name].0,
                if named { name } else { "items" },
                &ids,
                persist,
            )?);
            max_reads = max_reads.max(k.reads.len());
        }
        let physics = match &self.layout {
            Layout::Named {
                collections,
                physics: Some(scene),
            } => {
                ensure!(
                    (self.width, self.height) == (scene.width, scene.height),
                    "physics canvas mismatch"
                );
                signature.push_str(&hash(scene)?);
                scene.emit(collections, &k)?
            }
            _ => String::new(),
        };
        let data = format!(
            "
            {physics}
            {space}
            const GROUPS:&[Group]=&[{}];
            const INDEXED_MAP:bool=GROUPS[0].indexed;
            const ACTIONS:&[(&str,[Op;F])]=GROUPS[0].actions;
            const COMMANDS:&[&str]=&{:?};
            const MAX_READS:usize={max_reads};
            const SIGNATURE:&str={signature:?};
            const F:usize={};
            const FIELDS:[&str;F]={:?};
            const BACKGROUND:[u8;3]={:?};",
            descriptors.join(","),
            commands.into_iter().collect::<Vec<_>>(),
            k.fields.len(),
            k.fields,
            color(&self.background)?
        );
        Ok((k, data))
    }

    pub(super) fn graphics(&self) -> Result<Option<Pass>> {
        let groups = self.groups();
        let rows: usize = groups.iter().map(|(_, c)| c.count).sum();
        let commands: usize = groups
            .iter()
            .map(|(_, c)| c.count * (c.draw.len() + c.circles.len()))
            .sum();
        // Keep larger canvases on the streaming CPU path without truncation.
        if rows > 32 || commands > 33 {
            return Ok(None);
        }
        let (k, _) = self.lower()?;
        let pass = Pass {
            target: Target {
                width: self.width,
                height: self.height,
                format: Format::Bgra8Unorm,
            },
            instances: InstanceBuffer {
                rows,
                stride_f64: k.fields.len(),
            },
            clear: color(&self.background)?,
            draws: self
                .dispatch
                .clone()
                .map(|d| vec![Draw::Dispatch(d)])
                .or_else(|| {
                    self.particles.clone().map(|mut p| {
                        p.pass_program = p.pass_lowering();
                        p.host_program = p.host_lowering();
                        vec![Draw::Particles(p)]
                    })
                })
                .unwrap_or(k.draws),
        };
        pass.validate()?;
        Ok(Some(pass))
    }

    pub(super) fn source(&self) -> Result<pointers::Source> {
        let (kernels, _) = self.lower()?;
        let mut definitions = Documents::new();
        let mut run = String::from("double run() {");
        for (n, code) in kernels.code.iter().enumerate() {
            let call;
            let code = if kernels.imports.is_empty() {
                code
            } else {
                let name = format!("callback_{n}");
                definitions.insert(name.clone(), format!("double {name}() {{return {code};}}"));
                call = format!("{name}()");
                &call
            };
            run += &format!("if(input[0]=={}){{return {code};}}\n", n + 1);
        }
        run += "return 0.0;}";
        definitions.insert("run".into(), run);
        Ok(pointers::Source {
            definitions,
            workers: 1,
            shared: None,
            data: vec![],
            tests: vec![(vec![0.into()], vec![0.into()])],
        })
    }

    pub fn runtime(&self) -> Result<String> {
        let (_, data) = self.lower()?;
        let mut runtime = template(include_str!("canvas.rs.in"));
        if matches!(
            self.layout,
            Layout::Named {
                physics: Some(_),
                ..
            }
        ) {
            runtime = runtime
                .replace(
                    "/* initialize physics */",
                    "initialize_physics(&mut w.rows);",
                )
                .replace(
                    "/* solve physics */",
                    "if action.is_none() { solve(&mut self.next)?; }",
                )
                .replace("/* draw rods */", "draw_rods(&self.rows,&mut self.pixels);")
                .replace(
                    "/* physics state */",
                    "if DOMAIN==\"physics\" { physics_state(&w);return Ok(()); }",
                )
                .replace(
                    "/* legacy physics */",
                    "if words[0]==\"physics1\" {return physics_restore(w,words,&mut input);}",
                );
        }
        if let Some(p) = &self.particles {
            // Keep heap identities independent of pass scheduling and shader changes.
            let mut heaps = Vec::new();
            let mut pools = Vec::new();
            let mut links = Vec::new();
            if let Some(graph) = &p.graph {
                for (slot, pass) in graph.passes.iter().enumerate() {
                    use crate::ir::gpu::Pass as Gpu;
                    match pass {
                        Gpu::Records {
                            name,
                            fields,
                            capacity,
                            initial_capacity,
                            ..
                        } => pools.push((
                            name,
                            slot,
                            fields,
                            capacity.unwrap_or(p.buffers.position_velocity.elements),
                            initial_capacity.unwrap_or(0),
                        )),
                        Gpu::Links {
                            name,
                            records,
                            degree,
                            initial_degree,
                            ..
                        } => links.push((name, slot, records, *degree, initial_degree.is_some())),
                        _ => {}
                    }
                    if let crate::ir::gpu::Pass::Heap { name, capacity, .. } = pass {
                        heaps.push((
                            name,
                            (
                                slot,
                                capacity.unwrap_or(p.buffers.position_velocity.elements),
                            ),
                        ));
                    }
                }
            }
            heaps.sort();
            pools.sort_by_key(|p| p.0);
            links.sort_by_key(|p| p.0);
            let maintenance = p.graph.as_ref().and_then(|g| g.maintenance.as_ref());
            let interval = maintenance.map_or(0, |m| m.interval);
            let compact = maintenance.is_some_and(|m| m.compact);
            let mut roots = vec![];
            let mut ref_params = String::new();
            let mut pool_params = String::new();
            let mut link_params = String::new();
            for (owner, (name, slot, fields, cap, initial)) in pools.iter().enumerate() {
                let flat = fields.flatten()?;
                let root = maintenance.and_then(|m| {
                    m.roots.iter().find_map(|r| {
                        if r == *name {
                            return Some(0);
                        }
                        let field = r.strip_prefix(name.as_str())?.strip_prefix('.')?;
                        flat.fields.keys().position(|k| k == field).map(|j| j + 1)
                    })
                });
                roots.push(root);
                let types = flat.fields.values().map(|t| t.code()).collect::<Vec<_>>();
                for (j, key) in flat.fields.keys().enumerate() {
                    if let Some(target) = flat.refs.get(key) {
                        let peer = pools
                            .iter()
                            .position(|p| p.0 == target)
                            .context("unknown reference pool")?;
                        ref_params += &format!("({owner},{},{peer}),", j + 1);
                    }
                }
                pool_params += &format!("({slot},{cap},&{types:?},{initial}),");
            }
            for (_, slot, records, degree, dynamic) in &links {
                let owner = pools
                    .iter()
                    .position(|p| p.0 == *records)
                    .context("unknown link pool")?;
                link_params += &format!("({slot},{degree},{owner},{dynamic}),");
            }
            let schema = p.checkpoint_schema()?;
            let slots = heaps.iter().map(|(_, slot)| *slot).collect::<Vec<_>>();
            let metadata = serde_json::to_string(&p.collections)?;
            let passes = p.pass_lowering().unwrap_or_default();
            let recipes = passes
                .iter()
                .map(|b| format!("&{b:?}"))
                .collect::<Vec<_>>()
                .join(",");
            let mut masks = vec![];
            let mut union = 0;
            for (i, b) in passes.iter().skip(1).enumerate() {
                let Some(header) = b.first() else { continue };
                for m in [header[1], 1 << i] {
                    if !masks.contains(&m) {
                        masks.push(m)
                    }
                }
                if header[0] != 9 {
                    union |= 1 << i;
                }
            }
            if union != 0 && !masks.contains(&union) {
                masks.push(union);
            }
            let walks = passes
                .iter()
                .skip(1)
                .enumerate()
                .filter(|(_, b)| b.first().is_some_and(|h| h[0] == 9))
                .fold(0u32, |v, (i, _)| v | 1 << i);
            let host = p.host_lowering();
            let blocks = host
                .iter()
                .flatten()
                .map(|b| format!("&{b:?}"))
                .collect::<Vec<_>>()
                .join(",");
            let params = format!(
                "const WALK_MASK:u32={walks};const PASS_MASKS:&[u32]=&{masks:?};const PASS_CODE:&[&[[u32;4]]]=&[{recipes}];const HOST_BLOCKS:&[&[[u32;4]]]=&[{blocks}];const CPU_DISKS:bool={};const SPATIAL_INDEX:bool={};const MODEL_TRAVERSALS:bool={};const GC_INTERVAL:u64={interval};const GC_COMPACT:bool={compact};const ROOTS:&[Option<usize>]=&{roots:?};const POOLS:&[(u32,usize,&[u8],usize)]=&[{pool_params}];const REFS:&[(usize,usize,usize)]=&[{ref_params}];const LINKS:&[(u32,usize,usize,bool)]=&[{link_params}];const HEAPS:&[(u32,usize)]=&{slots:?};const SPECIES:&str={metadata:?};const MIXED:bool={};const DISKS:usize={};const RADIUS:f32={}.0;const CELL:u32={};const SEED:u32={};const SPEED:f32={:?}/60.;const RESTITUTION:f32={:?};const PALETTE:[[u8;3];2]={:?};",
                host.is_some()
                    || p.collections.is_empty()
                        && p.kernels.is_empty()
                        && p.traversals.as_ref().is_some_and(|t| t.spatial.is_some()),
                p.traversals.as_ref().is_some_and(|t| t.spatial.is_some()),
                p.traversals.is_some(),
                !p.collections.is_empty(),
                p.buffers.position_velocity.elements,
                p.collisions.radius,
                p.partition.cell_pixels,
                p.buffers.seed,
                p.buffers.speed_per_second,
                p.collisions.restitution,
                p.velocity_colors
            );
            runtime = runtime
                .replace(
                    "/* compute program */",
                    &(params
                        + "#[cfg(target_arch=\"aarch64\")]mod gravity {"
                        + include_str!("../../portable/src/gravity.rs")
                        + "}mod mixed {"
                        + include_str!("../../portable/src/mixed.rs")
                        + "}mod host_disks {"
                        + include_str!("../../portable/src/disks.rs")
                        + "}mod heap_runtime {"
                        + include_str!("heap_runtime.rs")
                        + "}\n"
                        + include_str!("particles.rs.in")),
                )
                .replace("/* incremental */", "false &&")
                .replace("population={N}", "population={DISKS}")
                .replace(
                    "/* device bytes */",
                    "let size=size.max(16384+VERTEX_BYTES);",
                )
                .replace("/* presentation lead */", "let mut primed = false;")
                .replace("/* request vertices */", r#"
                    if !paused && presented==Some(w.tick) {
                        // Prime at most four buffered requests, including after
                        // a warm swap. Each request still advances one tick.
                        if !primed {
                            elapsed += if std::env::var("HUSHC_NATIVE_PRESENT").as_deref()==Ok("1") {
                                step * 4
                            } else { step / 3 };
                            primed = true;
                        }
                        elapsed = elapsed.min(step * 5);
                        unsafe {hc_particles_request(w.gas.device);}
                    }"#)
                .replace("/* measure every draw */ true", "false")
                .replace("/* device state */", "gas:Gas,")
                .replace("/* create device */", "gas:Gas::create()?,")
                .replace("/* device step */", "self.gas.advance(self.tick)?;")
                .replace("/* measure step */ start.elapsed().as_nanos()", "(w.gas.ms as f64 * 1e6) as u128")
                .replace("/* replay arguments */", r#"[flag, width, layout, stream] if flag == "--hush-measure" => replay_plan(width,layout,stream),"#)
                .replace("/* replay budget */", r#"
                    let mut ready_ns = Vec::with_capacity(120);
                    let period = Duration::from_secs_f64(DT);
                    let mut window = Instant::now();
                    let mut spent = Duration::ZERO;
                    let mut submissions = 0;
                "#)
                .replace("/* frame ready */", "if frame > 8 { ready_ns.push(start.elapsed().as_nanos() as u64); }")
                .replace("/* yield replay */", r#"
                    // Private worker, independent of the panel clock. Bound bursts
                    // and leave most of each interval for the foreground queue.
                    if frame > 0 {
                        let cost = Duration::from_secs_f64((w.gas.ms as f64 * 0.001).clamp(0., DT));
                        spent += cost;
                        submissions += 1;
                        if submissions >= 6 || spent + cost >= period / 4 {
                            std::thread::sleep(period.saturating_sub(window.elapsed()));
                            window = Instant::now();
                            spent = Duration::ZERO;
                            submissions = 0;
                        } else {
                            std::thread::sleep(Duration::from_micros(750));
                        }
                    }
                "#)
                .replace("/* measure adapter */", r#"
                    let mut label=[0u8;128];
                    if !unsafe {hc_particle_plan(w.gas.device,particle_plan().0,particle_plan().2,label.as_mut_ptr())} {
                        return Err("Invalid GPU plan".into());
                    }
                    out.write_all(&label).map_err(|e|e.to_string())?;
                    ready_ns.sort_unstable();
                    out.write_all(&ready_ns[113].to_le_bytes()).map_err(|e|e.to_string())?;
                "#)
                .replace("/* device schema */", &format!("return {schema:?}.into();"))
                .replace("/* save device */", "w.gas.save(&mut out)?;")
                .replace("/* restore device */", "w.gas.restore(&mut input)?;")
                .replace("/* handoff telemetry */",r#"
                    let telemetry=if command=="__hush_freeze_plan"{
                        format!(" {} {} {} {}",w.gas.pairs,w.gas.ms.to_bits(),w.gas.parity,w.gas.interactions)
                    }else{telemetry};
                "#)
                .replace("/* receive telemetry */",r#"
                    if let ["commit",pairs,ms,parity,links]=decision.split_whitespace().collect::<Vec<_>>().as_slice(){
                        let parse=|s:&&str|s.parse::<u32>().map_err(|e|e.to_string());
                        w.gas.pairs=parse(pairs)?;
                        w.gas.ms=f32::from_bits(parse(ms)?);
                        w.gas.parity=parse(parity)?;
                        w.gas.interactions=parse(links)?;
                        return Ok(paused);
                    }
                "#)
                .replace("/* copy device state */", "probe.gas.copy_state(&w.gas)?;")
                .replace("/* verify device */", "Gas::check_pair()?;")
                .replace(
                    "/* physics state */",
                    "w.gas.inspect(w.tick);return Ok(());",
                )
                .replace("/* device snapshot */", "true ||")
                .replace("/* device zero */", "true ||")
                .replace(
                    "/* compute draw */",
                    "self.gas.draw(&mut self.pixels);return Ok(());",
                )
                .replace(
                    "/* compute surface */",
                    r#"
                    let kind=if w.gas.publish(rgba) {"vertices"} else {"particles"};
                    std::sync::atomic::fence(std::sync::atomic::Ordering::Release);
                    println!("{kind} {width} {height} {} {paused} {DISKS}",w.tick);
                    return Ok(());
                "#,
                );
        }
        if let Some(dispatch) = &self.dispatch {
            let words = dispatch.words(color(&self.background)?)?;
            runtime = runtime
                .replace("/* incremental */", "false &&")
                .replace(
                    "/* compute program */",
                    &format!("const PROGRAM:&[u32]=&{words:?};"),
                )
                .replace(
                    "/* compute surface */",
                    include_str!("compute_surface.rs.in"),
                )
                .replace("/* compute draw */", include_str!("compute_draw.rs.in"));
        }
        Ok(runtime
            .replace("/* migration */", include_str!("migration.rs.in"))
            .replace("/* counters */", "74")
            .replace("/* grid */", include_str!("spatial.rs.in"))
            .replace("/* descriptors */", &data)
            .replace(
                "/* canvas */",
                &format!("({}, {})", self.width, self.height),
            )
            .replace("/* object reads */", include_str!("../ir/collection.rs"))
            .replace(
                "/* population */",
                &self
                    .groups()
                    .iter()
                    .map(|(_, c)| c.count)
                    .sum::<usize>()
                    .to_string(),
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn force_kernels_check_scope_mass_and_ssa() {
        let spec = json!({"width":128,"height":64,"seed":7,"speed":5,"radius":1,
            "cell":4,"restitution":0.5,"background":"000000","left":"ffffff","right":"bbbbbb",
            "collections":[{"name":"a","count":8,"mass":2},{"name":"b","count":6,"mass":3,"end_mass":4}],
            "kernels":[{"on":"b","from":"a","steps":[["g","mul","other_mass","dx"],["t","sub","g","vx"]],"force":["t","dy"]},
            {"on":"*","steps":[["wave","sin","time"]],"force":["wave",0]}]});
        let p = Plan::particles(&spec.to_string())
            .unwrap()
            .particles
            .unwrap();
        assert_eq!(p.buffers.position_velocity.elements, 14);
        let src = p.force_source().unwrap();
        assert!(
            src.contains("inertia(j) * (b.x-a.x)")
                && src.contains("float r1=r0 - (a.z*60.f)")
                && src.contains("sin(time)")
        );
        let mut broken = p.clone();
        broken.kernels[0].instructions[0].1 = Scalar::Reg(13);
        assert!(broken.validate(128, 64).is_err());
        for (path, v) in [
            ("/collections/0/mass", json!(0)),
            ("/collections/1/end_mass", json!(-1)),
            ("/collections/1/name", json!("a")),
            ("/kernels/0/on", json!("ghost")),
            ("/kernels/0/from", json!("bad")),
            ("/kernels/0/steps/0/2", json!("t")),
            ("/kernels/1/force/0", json!("dx")),
            ("/kernels/0/steps/0/0", json!("x")),
            ("/kernels/1/force/0", json!("x; return 0;")),
        ] {
            let mut bad = spec.clone();
            *bad.pointer_mut(path).unwrap() = v;
            assert!(Plan::particles(&bad.to_string()).is_err(), "{path}");
        }
    }
    #[test]
    fn host_plan_follows_typed_graph_and_force_scope() {
        let spec = json!({"width":64,"height":64,"radius":1,"cell":4,"speed":12,"seed":7,"restitution":1,
            "background":"000000","left":"00ffff","right":"ffff00",
            "collections":[{"name":"a","count":2,"mass":1,"end_mass":3}],
            "kernels":[{"on":"a","from":"a","steps":[],"force":["dx","dy"]}],
            "graph":{"passes":[{"op":"kernel","name":"raw","steps":[["store","index","mass","time"]]},
             {"op":"kernel","name":"out","steps":[["load","u","v","raw","index"],["mul","a","u",2],["store","index","a","v"]]}]}});
        let mut p = Plan::particles(&spec.to_string())
            .unwrap()
            .particles
            .unwrap();
        let mut passes = p.pass_lowering().unwrap();
        assert_eq!(passes[1][0], [3, 1, 0, 0]);
        assert_eq!(passes[2][0], [3, 3, 0, 0]);
        passes[2][0][1] = 2;
        p.pass_program = Some(passes);
        assert!(p.validate(64, 64).is_err());
        p.pass_program = None;
        let mut blocks = p.host_lowering().unwrap();
        assert_eq!(
            blocks.iter().map(|b| b[0][0]).collect::<Vec<_>>(),
            [0, 2, 3, 3]
        );
        assert_eq!(blocks[3][1], [10, 13, 2, 6]);
        blocks[3][1][2] = 9;
        p.host_program = Some(blocks);
        assert!(p.validate(64, 64).is_err());
        p.host_program = None;
        p.kernels[0].instructions.push((
            crate::ir::compute::Op::Sin,
            Scalar::Reg(5),
            Scalar::Reg(5),
        ));
        assert!(p.host_lowering().is_none());
    }

    #[test]
    fn atomic_pass_feeds_indexed_consumer() {
        let spec = json!({"width":64,"height":64,"count":128,"radius":1,"cell":4,"speed":12,"seed":7,"restitution":1,
            "background":"000000","left":"00ffff","right":"ffff00",
            "graph":{"passes":[{"op":"kernel","name":"total","steps":[["atomic_add",0,"vx","vy"]]},
             {"op":"kernel","name":"out","steps":[["load","u","v","total",0],["store","index","u","v"]]}]}});
        let p = Plan::particles(&spec.to_string())
            .unwrap()
            .particles
            .unwrap();
        let passes = p.pass_lowering().unwrap();
        assert_eq!(passes[1][0], [4, 1, 0, 0]);
        assert_eq!(passes[2][0], [3, 3, 0, 0]);
        assert!(p.host_lowering().is_none());
    }
    #[test]
    fn stateful_compute_validates_resources() {
        let input = json!({"width":1280,"height":720,"count":100000,"seed":1,"speed":36,"radius":1,
            "cell":3,"restitution":1,"background":"000000","left":"00ffff","right":"ffff00"});
        let plan = Plan::particles(&input.to_string()).unwrap();
        let pass = plan.graphics().unwrap().unwrap();
        assert!(matches!(&pass.draws[..], [Draw::Particles(_)]));
        for (key, value) in [
            ("cell", json!(1)),
            ("cell", json!(100)),
            ("radius", json!(0)),
            ("speed", json!(61)),
            ("restitution", json!(1.1)),
            ("count", json!(250001)),
            ("width", json!(32)),
        ] {
            let mut bad = input.clone();
            bad[key] = value;
            assert!(Plan::particles(&bad.to_string()).is_err(), "{key}");
        }
    }
    #[test]
    fn compute_validates_program_and_vertex_bindings() {
        use crate::ir::compute::Scalar;
        let input = serde_json::json!({"width":128,"height":64,"background":"000000","count":250000,
        "steps":[["a","mul","index",0.1],["b","sin","a"]],"position":["a","b"],
        "tint":"u","colors":["ff0000","0000ff"],"size":2,"blend":"Replace"});
        let mut plan = Plan::compute(&input.to_string()).unwrap();
        let pass = plan.graphics().unwrap().unwrap();
        assert!(pass.validate().is_ok());
        let d = plan.dispatch.as_mut().unwrap();
        assert_eq!(d.words([0; 3]).unwrap().len(), 18);
        d.instructions[0].1 = Scalar::Reg(6);
        assert!(d.words([0; 3]).is_err());
        for (key, bad) in [
            ("count", json!(250001)),
            ("size", json!(0)),
            ("position", json!(["a", "missing"])),
            ("steps", json!([["u", "sin", 0]])),
            ("steps", json!([["a", "mul", "index"]])),
            ("steps", json!([["a", "sin", "time", 1]])),
        ] {
            let mut value = input.clone();
            value[key] = bad;
            assert!(Plan::compute(&value.to_string()).is_err());
        }
    }
    #[test]
    fn checked_callbacks_have_no_memory_or_source_access() {
        let mut kernels = Kernels {
            imports: Default::default(),
            fields: vec!["level".into()],
            local: BTreeSet::from(["level".into()]),
            ..Default::default()
        };
        for expr in [
            "[0, 0, 0, 0]",
            "input[0]",
            "return 0",
            "i; exit()",
            "alloc(Row)",
            "level // comment",
            "*ptr",
            "NaN",
            "1e900",
            "unknown",
        ] {
            assert!(
                kernels.compile(&Expr::Text(expr.into()), false).is_err(),
                "{expr}"
            );
        }
        assert!(kernels.compile(&Expr::Text("level".into()), true).is_err());
        let expr = Expr::Text("min(level + value, 2*i)".into());
        for _ in 0..2 {
            assert_eq!(kernels.compile(&expr, false).unwrap().emit(), "Op::Call(1)");
        }
        assert_eq!(kernels.code.len(), 1);
    }

    #[test]
    fn checks_object_reads_in_the_source_and_target_scopes() {
        let mut plan = json!({"width":64,"height":64,"background":"000000","collections":{
            "targets":{"count":1,"init":{"x":1},"update":{},"actions":{},"draw":[]},
            "items":{"count":2,"init":{"id":0},"update":{},"actions":{},
                "draw":[{"x":"targets[id].x","y":0,"w":1,"h":1,"color":"abcdef"}]}
        }});
        let checked = |v: Value| serde_json::from_value::<Plan>(v).unwrap().source();
        assert!(checked(plan.clone()).is_ok());
        for expr in [
            "targets[i].x",
            "targets[1].x",
            "targets[-1].x",
            "targets[id].id",
            "other[id].x",
            "targets[x].x",
            "x",
            "targets[id+1].x",
            "targets[id]",
            "targets[id].x.ptr",
        ] {
            plan["collections"]["items"]["update"] = json!({"id":expr});
            assert!(checked(plan.clone()).is_err(), "{expr}");
        }
        plan["collections"]["items"]["update"] = json!({});
        plan["collections"]["items"]["init"] = json!({"id":"targets[0].x"});
        assert!(checked(plan).is_err());
    }

    #[test]
    fn rejects_bad_layouts_before_linking() {
        let original = json!({"width":100,"height":100,"count":2,"background":"123456","init":{"x":"i"},"update":{},"actions":{},"draw":[{"x":"x","y":2,"w":1,"h":1,"color":"ffffff"}]});
        for (key, value) in [
            ("count", json!(250001)),
            ("background", json!("abcdefg")),
            ("init", json!({"tick":1})),
            ("actions", json!({"quit":{}})),
            ("update", json!({"other":"x"})),
            ("draw", json!([])),
        ] {
            let mut v = original.clone();
            v[key] = value;
            assert!(
                serde_json::from_value::<Plan>(v).unwrap().source().is_err(),
                "{key}"
            );
        }
    }
}
