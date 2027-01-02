//! Numeric application policies are compiled through the checked typed frontend.
//! Only bounded configuration values enter the native runtime template.
use crate::{Compiler, Program, hash, pointers, read_json, spec::Documents, structured};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use std::path::{Path, PathBuf};

pub const SPATIAL_INDEX: &str = include_str!("../prompts/spatial_index.md");
pub const TRAVERSALS: &str = include_str!("../prompts/traversals.md");
pub const EXCHANGE: &str = include_str!("../prompts/exchange.md");
pub const PROMPT: &str = include_str!("../prompts/application.md");

pub(crate) mod behavior;
mod bindings;
mod canvas;
mod discovery;
pub(crate) mod evolution;
use crate::ir::evolution::Evolution;
mod foreign;
pub use foreign::Example as ForeignExample;
pub(crate) use foreign::batch;
pub const FOREIGN: &str = include_str!("../prompts/foreign.md");
pub static FOREIGN_MEMORY: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    FOREIGN.replace("exactly these keys", "these required keys")
        + include_str!("../prompts/foreign_memory.md")
});
pub const DISCOVER: &str = include_str!("../prompts/discover_binding.md");
mod packages;
mod physics;
mod spatial;
pub const ROW_IDS: &str = include_str!("../prompts/row_ids.md");
pub const PHYSICS: &str = include_str!("../prompts/physics.md");

pub static BINDINGS: std::sync::LazyLock<String> = std::sync::LazyLock::new(bindings::prompt);
const PREVIOUS_CANVAS: &str = concat!(
    include_str!("../prompts/canvas.md"),
    include_str!("../prompts/collections.md")
);

pub const CANVAS: &str = concat!(
    include_str!("../prompts/canvas.md"),
    include_str!("../prompts/collections.md"),
    include_str!("../prompts/identities.md")
);
fn template(implementation: &str) -> String {
    include_str!("application_runtime.rs.in")
        .replace(
            "/* live supervisor */",
            include_str!("application/live.rs.in"),
        )
        .replace("/* shared supervisor */", include_str!("supervisor.rs"))
        .replace(
            "/* preview surface */",
            include_str!("application/surface.rs.in"),
        )
        .replace("/* implementation */", implementation)
}

impl Plan {
    pub(crate) fn graphics(&self) -> Result<Option<crate::ir::graphics::Pass>> {
        match &self.batch {
            Some(batch) => Ok(Some(batch.graphics()?)),
            None => self.plan.graphics(),
        }
    }
    pub(crate) fn physics(&self) -> Option<&crate::ir::physics::Scene> {
        match &self.plan.layout {
            canvas::Layout::Named { physics, .. } => physics.as_ref(),
            _ => None,
        }
    }
    pub(crate) fn identities(&self) -> std::collections::BTreeMap<String, Vec<String>> {
        let mut ids = self.plan.identities();
        if let Some(scene) = self.physics() {
            ids.insert(
                "bodies".into(),
                scene.bodies.iter().map(|b| b.id.clone()).collect(),
            );
        }
        ids
    }
    pub fn runtime(&self) -> Result<String> {
        let batch = match &self.batch {
            Some(batch) => batch.runtime()?,
            None => String::from(
                "const COLLECTION:Option<(usize,usize)>=None;
                 #[derive(Default)] struct Native; impl Native {fn remove(&self,_:usize){} fn step(&mut self,_: &mut [Row])->Result<(),String>{Ok(())}}",
            ),
        };
        let domain = if let Some(b) = &self.batch {
            b.domain()?
        } else if self.physics().is_some() {
            "physics".into()
        } else {
            "canvas".into()
        };
        Ok(self
            .plan
            .runtime()?
            .replace("/* migration domain */", &format!("{domain:?}"))
            .replace(
                "/* evolution */",
                &self
                    .evolution
                    .as_ref()
                    .unwrap_or(&Evolution::default())
                    .emit(self)?,
            )
            .replace("/* batch */", &batch)
            .replace(
                "/* state */",
                &self
                    .behavior
                    .as_ref()
                    .map(behavior::Lock::layout)
                    .transpose()?
                    .unwrap_or_default()
                    .runtime(),
            )
            .replace(
                "/* events */",
                &format!(
                    "{:?}",
                    self.behavior
                        .as_ref()
                        .map(behavior::Lock::events)
                        .unwrap_or_default()
                ),
            )
            .replace(
                "/* window */",
                &bindings::emit(
                    self.bindings.as_ref(),
                    self.discovery.as_ref(),
                    &self.foreign,
                )?,
            ))
    }
}

#[derive(Serialize, Deserialize)]
pub struct Plan {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) behavior: Option<behavior::Lock>,
    fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) evolution: Option<Evolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) batch: Option<batch::Lock>,
    plan: canvas::Plan,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bindings: Option<bindings::Lock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    discovery: Option<discovery::Lock>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    foreign: Vec<foreign::Lock>,
}

fn expression(text: &str, names: &[&str]) -> Result<String> {
    ensure!(
        text.len() <= 200 && !text.contains("//") && !text.contains('`'),
        "invalid application expression"
    );
    let tokens = pointers::lex(text)?;
    ensure!(!tokens.is_empty(), "missing expression");
    for token in &tokens {
        ensure!(
            names.contains(&token.as_str())
                || matches!(token.as_str(), "+" | "-" | "*" | "/" | "(" | ")")
                || token.parse::<f64>().is_ok_and(f64::is_finite),
            "unsupported expression token {token}"
        );
    }
    Ok(tokens.join(" "))
}

impl Compiler {
    pub fn application(
        &mut self,
        root: &Path,
        name: &str,
        brief: &str,
        features: Option<&str>,
        library: Option<&str>,
        foreign: Option<&str>,
    ) -> Result<PathBuf> {
        let physics = name == "Physics.md";
        let canvas = name == "Canvas.md" || physics;
        let normalized;
        let brief = if canvas && brief.contains("\r\n## Migration") {
            normalized = brief.replace("\r\n", "\n");
            &normalized
        } else {
            brief
        };
        ensure!(
            !canvas || !brief.ends_with("\n## Migration"),
            "empty migration section"
        );
        let (brief, migration) = if canvas {
            match brief.split_once("\n## Migration\n") {
                Some((body, text)) => {
                    ensure!(
                        !text.trim().is_empty() && !body.trim().is_empty(),
                        "empty migration or application"
                    );
                    (body.trim(), Some(text.trim()))
                }
                None => (brief, None),
            }
        } else {
            (brief, None)
        };
        let (brief, behavior) = brief
            .split_once("\n## Behavior\n")
            .map_or((brief, None), |(a, b)| (a, Some(b.trim())));
        let (brief, state) = brief
            .split_once("\n## State\n")
            .map_or((brief, None), |(a, b)| (a, Some(b.trim())));
        if let Some(state) = state {
            ensure!(
                !state.is_empty() && behavior.is_some(),
                "describe State before Behavior and supply handlers"
            );
        }
        let brief = brief.trim();
        ensure!(!brief.is_empty(), "describe the application in {name}");
        let (brief, spatial_goal) = match brief.split_once("\n## Spatial plans\n") {
            Some((app, goal)) if canvas => {
                ensure!(
                    !goal.trim().is_empty() && app.contains("\n## GPU candidates\n"),
                    "Spatial plans require GPU candidates and a nonempty goal"
                );
                (app.trim(), Some(goal.trim()))
            }
            _ => (brief, None),
        };
        let (brief, competition) = match brief.split_once("\n## GPU candidates\n") {
            Some((app, goal)) if canvas => {
                ensure!(!goal.trim().is_empty(), "describe GPU candidates");
                (app.trim(), Some(goal.trim()))
            }
            _ => (brief, None),
        };
        let lower = brief.to_ascii_lowercase();
        let compute = canvas && !physics && lower.contains("gpu compute");
        let managed = compute
            && [
                "garbage collection",
                "heap compaction",
                "dynamic heap expansion",
            ]
            .iter()
            .any(|w| lower.contains(w));
        let cycles = managed
            || compute
                && [
                    "cyclic",
                    "multi-hop",
                    "reusable gpu function",
                    "gpu-managed heap",
                ]
                .iter()
                .any(|word| lower.contains(word));
        let nested = cycles
            || compute
                && [
                    "nested gpu record",
                    "nested record",
                    "cross-collection",
                    "graph capacity",
                    "gpu-side control",
                    "dynamic graph",
                ]
                .iter()
                .any(|term| lower.contains(term));
        let typed = nested
            || compute
                && [
                    "typed gpu record",
                    "persistent mutable graph",
                    "convergence",
                    "solve until",
                    "mutable gpu graph",
                ]
                .iter()
                .any(|term| lower.contains(term));
        let heap = typed
            || compute
                && [
                    "persistent gpu heap",
                    "persistent heap",
                    "device queue",
                    "device-side queue",
                    "iterative compute",
                ]
                .iter()
                .any(|term| lower.contains(term));
        let dynamic = !heap
            && compute
            && [
                "indirect dispatch",
                "dynamic allocation",
                "dynamic memory",
                "record arena",
            ]
            .iter()
            .any(|term| lower.contains(term));
        let sparse = compute
            && (lower.contains("programmable traversal")
                || lower.contains("programmable gpu traversal")
                || (lower.contains("sparse")
                    && (!dynamic || lower.contains("tree") || lower.contains("barnes-hut"))));
        let tree = sparse
            || compute
                && [
                    "barnes-hut",
                    "quadtree",
                    "spatial tree",
                    "adaptive long-range",
                ]
                .iter()
                .any(|term| lower.contains(term));
        let collective = compute
            && ["prefix scan", "parallel reduction", "hierarchical"]
                .iter()
                .any(|term| lower.contains(term));
        let graph = heap
            || dynamic
            || tree
            || collective
            || compute && (lower.contains("gpu compute graph") || lower.contains("long-range"));
        let stateful = graph || compute && lower.contains("stateful gpu compute");
        let mass_only = stateful && lower.contains("variable mass") && !lower.contains("force");
        let forces = stateful
            && (!graph || lower.contains("force kernel") || mass_only)
            && ["force", "variable mass", "collections"]
                .iter()
                .any(|term| lower.contains(term));
        let prompt = if compute {
            ensure!(
                foreign.is_none() && behavior.is_none() && migration.is_none(),
                "compute canvases do not support foreign bindings, behavior or migration sections"
            );
            if managed && tree {
                include_str!("../prompts/managed_tree.md")
            } else if managed {
                include_str!("../prompts/managed.md")
            } else if cycles && tree {
                include_str!("../prompts/cycles_tree.md")
            } else if cycles {
                include_str!("../prompts/cycles.md")
            } else if nested && tree {
                include_str!("../prompts/nested_tree.md")
            } else if nested {
                include_str!("../prompts/nested.md")
            } else if typed && tree {
                include_str!("../prompts/typed_tree.md")
            } else if typed {
                include_str!("../prompts/typed.md")
            } else if heap && tree {
                include_str!("../prompts/heap_tree.md")
            } else if heap {
                include_str!("../prompts/heap.md")
            } else if dynamic && tree {
                include_str!("../prompts/dynamic.md")
            } else if dynamic {
                include_str!("../prompts/arena.md")
            } else if sparse {
                include_str!("../prompts/sparse.md")
            } else if tree {
                include_str!("../prompts/tree.md")
            } else if collective {
                include_str!("../prompts/collectives.md")
            } else if graph && forces {
                include_str!("../prompts/force_graph.md")
            } else if graph {
                include_str!("../prompts/graph.md")
            } else if forces {
                include_str!("../prompts/forces.md")
            } else if stateful {
                include_str!("../prompts/collisions.md")
            } else {
                include_str!("../prompts/compute.md")
            }
        } else if physics {
            PHYSICS
        } else if canvas {
            CANVAS
        } else {
            PROMPT
        };
        let mut saved = if self.fresh {
            None
        } else {
            read_json::<Value>(&self.lock_path(root))?
                .filter(|v| v.get("plan").is_some())
                .map(serde_json::from_value::<Plan>)
                .transpose()?
        };
        let previous_behavior = saved.as_mut().and_then(|s| s.behavior.take());
        let mut batch = if canvas && !physics && !compute && foreign.is_none() {
            self.batch(brief, saved.as_ref().and_then(|s| s.batch.as_ref()))?
        } else {
            None
        };
        let features = features.or_else(|| batch.as_ref().map(|_| brief));
        let locks = if let Some(text) = foreign {
            self.foreign(text, saved.as_ref().map_or(&[], |s| s.foreign.as_slice()))?
        } else {
            vec![]
        };
        let mut imports = std::collections::BTreeSet::new();
        let mut signatures = vec![];
        if canvas {
            for f in locks.iter().filter_map(|l| l.import.as_ref()) {
                ensure!(
                    !matches!(
                        f.name.as_str(),
                        "min" | "max" | "sqrt" | "i" | "tick" | "value" | "dt"
                    ),
                    "reserved callback name {}",
                    f.name
                );
                imports.insert(f.name.clone());
                let args = (0..f.params.len())
                    .map(|i| format!("x{i}"))
                    .collect::<Vec<_>>()
                    .join(",");
                signatures.push(format!("{}({args})", f.name));
            }
        }
        let extended;
        let brief = if signatures.is_empty() {
            brief
        } else {
            extended = format!(
                "Additional numeric functions available in arithmetic expressions: {}. Use these names exactly when requested.\n\n{brief}\n\nCopy the given arithmetic literally. Each init and update value is ONE quoted scalar formula for a single item. Keep i as a variable. Never evaluate formulas into lists, even inside strings.",
                signatures.join(", ")
            );
            &extended
        };
        let fingerprint = if let Some(batch) = &batch {
            hash((prompt, brief, batch))?
        } else if canvas {
            hash((prompt, brief))?
        } else {
            hash((prompt, EXCHANGE, brief))?
        };
        let fingerprint = if let Some(goal) = competition {
            ensure!(
                stateful,
                "GPU candidates require a stateful disk simulation"
            );
            hash((&fingerprint, TRAVERSALS, goal))?
        } else {
            fingerprint
        };
        let fingerprint = if let Some(goal) = spatial_goal {
            hash((&fingerprint, SPATIAL_INDEX, goal))?
        } else {
            fingerprint
        };
        let fingerprint = match migration {
            Some(text) => hash((&fingerprint, evolution::PROMPT, text))?,
            None => fingerprint,
        };
        let previous = if !compute && migration.is_none() && canvas && !physics && batch.is_none() {
            vec![
                hash((include_str!("../prompts/canvas.md"), brief))?,
                hash((PREVIOUS_CANVAS, brief))?,
            ]
        } else {
            vec![]
        };
        let prior = saved.as_ref().map(Plan::identities).unwrap_or_default();
        let cached =
            saved.filter(|s| s.fingerprint == fingerprint || previous.contains(&s.fingerprint));
        let rules = cached.as_ref().and_then(|p| p.evolution.clone());
        let mut snapshot = if let Some(b) = &batch {
            Plan {
                evolution: None,
                fingerprint,
                plan: b.canvas()?,
                behavior: None,
                batch: None,
                bindings: cached.and_then(|c| c.bindings),
                discovery: None,
                foreign: vec![],
            }
        } else if let Some(saved) = cached {
            self.event("Reusing application");
            saved
        } else {
            ensure!(self.bridge, "use --model NAME or send /hushc build in Hush");
            self.event("Planning the 2D application");
            let mut reply = self.request(prompt, Value::String(brief.into()))?;
            Plan {
                evolution: None,
                behavior: None,
                batch: None,
                bindings: None,
                discovery: None,
                foreign: vec![],
                fingerprint,
                plan: if canvas {
                    let mut attempts = 0;
                    loop {
                        let checked = (|| -> Result<canvas::Plan> {
                            let mut plan = if stateful {
                                let plan = canvas::Plan::particles(&reply)?;
                                ensure!(
                                    plan.particles.as_ref().is_some_and(|p| p.graph.is_some())
                                        == graph,
                                    "expected matching GPU graph"
                                );
                                if typed {
                                    ensure!(
                                        plan.particles
                                            .as_ref()
                                            .and_then(|p| p.graph.as_ref())
                                            .is_some_and(|g| g.passes.iter().any(|p| matches!(
                                                p,
                                                crate::ir::gpu::Pass::Solve { .. }
                                            ))),
                                        "expected typed graph solve"
                                    );
                                } else if heap {
                                    ensure!(
                                        plan.particles
                                            .as_ref()
                                            .and_then(|p| p.graph.as_ref())
                                            .is_some_and(|g| g.passes.iter().any(|p| matches!(
                                                p,
                                                crate::ir::gpu::Pass::Iterate { .. }
                                            ))),
                                        "expected iterative graph pass"
                                    );
                                }
                                if dynamic {
                                    ensure!(
                                        plan.particles
                                            .as_ref()
                                            .and_then(|p| p.graph.as_ref())
                                            .is_some_and(|g| g.passes.iter().any(|p| matches!(
                                                p,
                                                crate::ir::gpu::Pass::Dispatch { .. }
                                            ))),
                                        "expected indirect record dispatch"
                                    );
                                }
                                if tree {
                                    ensure!(
                                        plan.particles
                                            .as_ref()
                                            .and_then(|p| p.graph.as_ref())
                                            .is_some_and(|g| g.passes.iter().any(|p| match p {
                                                crate::ir::gpu::Pass::Traverse { .. } =>
                                                    sparse || dynamic || heap,
                                                crate::ir::gpu::Pass::BarnesHut { .. } => !sparse,
                                                _ => false,
                                            })),
                                        "expected matching tree traversal pass"
                                    );
                                }
                                if forces {
                                    ensure!(
                                        plan.particles
                                            .as_ref()
                                            .is_some_and(|p| !p.collections.is_empty()
                                                && (mass_only || !p.kernels.is_empty())),
                                        "expected collections and force kernels"
                                    );
                                }
                                plan
                            } else if compute {
                                canvas::Plan::compute(&reply)?
                            } else if physics {
                                structured::decode::<crate::ir::physics::Scene>(&reply)?.expand()?
                            } else {
                                canvas::Plan::decode(&reply).context("invalid canvas plan")?
                            };
                            if !physics {
                                plan.complete_ids(self, brief, &prior)?;
                            }
                            plan.imports = imports.clone();
                            let source = plan.source()?;
                            source.compile_with(foreign::imports(&locks))?;
                            Ok(plan)
                        })();
                        match checked {
                            Ok(plan) => break plan,
                            Err(error) if attempts < 2 => {
                                attempts += 1;
                                self.event(format!("Repairing canvas expressions: {error:#}"));
                                let previous = reply.chars().take(2400).collect::<String>();
                                let correction = format!(
                                    "{brief}\n\nRejected plan:\n{previous}\nCompiler error: {error:#}\nCorrect the invalid expressions. Return the complete JSON object."
                                );
                                reply = self.request(prompt, Value::String(correction))?;
                            }
                            Err(error) => return Err(error),
                        }
                    }
                } else {
                    let mut plan = structured::decode::<spatial::Plan>(&reply)
                        .context("invalid spatial plan")?;
                    if let Some(question) = plan.review(brief) {
                        self.event("Checking the latest instruction for pair exchanges");
                        let review = self.request(EXCHANGE, Value::String(question))?;
                        plan.resolve(&review)?;
                    }
                    plan.expand()?
                },
            }
        };
        if let Some(pipeline) = snapshot.plan.particles.as_mut() {
            if let Some(goal) = competition
                && pipeline.traversals.is_none()
            {
                self.event("Generating competing GPU traversals");
                let input = format!(
                    "{goal}\n{} disks, radius {}, cell width {}.",
                    pipeline.buffers.position_velocity.elements,
                    pipeline.collisions.radius,
                    pipeline.partition.cell_pixels
                );
                let ranks = serde_json::json!({"type":"array","minItems":9,"maxItems":9,
                    "items":{"type":"integer","minimum":0,"maximum":8}});
                let schema = serde_json::json!({"type":"object","properties":{
                    "compact":ranks,"wide":ranks,
                    "compact_width":{"enum":[1,2,3]},"wide_width":{"enum":[4,5,6,7,8]}},
                    "required":["compact","wide","compact_width","wide_width"],"additionalProperties":false});
                let mut query = input.clone();
                for attempt in 0..3 {
                    let reply = self.request_schema(
                        TRAVERSALS,
                        Value::String(query.clone()),
                        Some(&schema),
                    )?;
                    let checked = compile_traversals(&reply);
                    match checked {
                        Ok(plans) => {
                            pipeline.traversals = Some(plans);
                            break;
                        }
                        Err(error) if attempt < 2 => {
                            let rejected = reply.chars().take(512).collect::<String>();
                            query = format!(
                                "{input}\nRejected {rejected}\nCorrect this error: {error:#}"
                            );
                        }
                        Err(error) => return Err(error.context("invalid GPU candidates")),
                    }
                }
            }
            ensure!(
                competition.is_some() == pipeline.traversals.is_some(),
                "unexpected GPU candidates in lock"
            );
            if let Some(programs) = pipeline.traversals.as_mut() {
                if let Some(goal) = spatial_goal
                    && programs.spatial.is_none()
                {
                    self.event("Generating tiled spatial index and split kernel");
                    let schema = serde_json::json!({"type":"object","properties":{
                        "tile_width":{"enum":[2,4,8,16]},"tile_height":{"enum":[2,4,8,16]},
                        "column_major":{"type":"boolean"},"prepare_width":{"enum":[64,128,256]}},
                        "required":["tile_width","tile_height","column_major","prepare_width"],"additionalProperties":false});
                    let question = format!(
                        "{goal}\n{} disks, radius {}, cell width {}.",
                        pipeline.buffers.position_velocity.elements,
                        pipeline.collisions.radius,
                        pipeline.partition.cell_pixels
                    );
                    let mut query = question.clone();
                    for attempt in 0..3 {
                        let reply = self.request_schema(
                            SPATIAL_INDEX,
                            Value::String(query.clone()),
                            Some(&schema),
                        )?;
                        match structured::decode::<crate::ir::compute::SpatialIndex>(&reply)
                            .and_then(|index| {
                                index.validate()?;
                                Ok(index)
                            }) {
                            Ok(index) => {
                                programs.spatial = Some(index);
                                break;
                            }
                            Err(e) if attempt < 2 => {
                                query = format!("{question}\nCorrect this error: {e:#}")
                            }
                            Err(e) => return Err(e.context("invalid spatial plan")),
                        }
                    }
                }
                ensure!(
                    spatial_goal.is_some() == programs.spatial.is_some(),
                    "unexpected spatial index in lock"
                );
            }
        }
        ensure!(
            physics == snapshot.physics().is_some(),
            "expected a matching Physics.md scene"
        );
        snapshot.bindings = if let Some(text) = features {
            let text = text.trim();
            ensure!(!text.is_empty(), "describe the requested features");
            let fingerprint = hash((BINDINGS.as_str(), text))?;
            self.inputs
                .insert("Features.md".into(), fingerprint.clone());
            let lock = if let Some(lock) = snapshot
                .bindings
                .take()
                .filter(|l| l.fingerprint == fingerprint)
            {
                lock
            } else {
                ensure!(
                    self.bridge,
                    "use --model NAME or send /hushc build in Hush to select native operations"
                );
                self.event("Selecting native operations");
                let reply = self.request(&BINDINGS, Value::String(text.into()))?;
                bindings::Lock {
                    fingerprint,
                    selection: structured::decode(&reply).context("invalid native operations")?,
                }
            };
            lock.selection.validate(&snapshot.plan)?;
            self.event(format!(
                "Native bindings {}",
                serde_json::to_string(&lock.selection)?
            ));
            Some(lock)
        } else {
            None
        };
        ensure!(
            snapshot.plan.dispatch.is_some() == (compute && !stateful)
                && snapshot.plan.particles.is_some() == stateful
                && snapshot
                    .plan
                    .particles
                    .as_ref()
                    .is_some_and(|p| p.graph.is_some())
                    == graph
                && (graph
                    || snapshot.plan.particles.as_ref().is_some_and(
                        |p| !p.kernels.is_empty() || (mass_only && !p.collections.is_empty())
                    ) == forces),
            "incompatible compute plan"
        );
        snapshot.discovery = if let Some(text) = library {
            ensure!(
                !snapshot.plan.has_action("export"),
                "application action shadows export"
            );
            Some(self.discover(text.trim(), snapshot.discovery.take())?)
        } else {
            None
        };
        snapshot.foreign = locks;
        snapshot.plan.imports = imports;
        if let Some(text) = behavior {
            ensure!(!text.is_empty(), "describe the behavior");
            snapshot.behavior = Some(self.behavior(
                text,
                state,
                &snapshot,
                batch.as_ref().map(|b| b.pin.as_str()),
                previous_behavior,
            )?);
        }
        if let (Some(b), Some(flow)) = (&mut batch, &mut snapshot.behavior)
            && flow.removes()
        {
            b.bind_release(self, &mut flow.release)?;
        }
        snapshot.batch = batch;
        snapshot.evolution = match (migration, rules) {
            (Some(_), Some(e)) => Some(e),
            (Some(text), None) => {
                ensure!(self.bridge, "use a model to plan migration");
                self.event("Planning schema and lifecycle changes");
                Some(evolution::plan(self, &snapshot, text)?)
            }
            (None, _) => None,
        };
        let mut source = snapshot.plan.source()?;
        if let Some(flow) = &snapshot.behavior {
            flow.lower(&snapshot.plan, &mut source)?;
        }
        if let Some(batch) = &snapshot.batch {
            let pass = batch.graphics()?;
            source
                .definitions
                .insert("scene_draw".into(), pass.lower_batch()?);
            let run = source
                .definitions
                .get_mut("run")
                .context("missing application entry")?;
            run.insert_str(
                run.find('{').context("invalid application entry")? + 1,
                "if(input[0]==-100){return scene_draw();}",
            );
        }
        source.validate(&source.definitions)?;
        let bytes = serde_json::to_vec_pretty(&snapshot)?;
        self.inputs
            .insert(name.into(), snapshot.fingerprint.clone());
        self.event(format!(
            "Application {}",
            serde_json::to_string(&snapshot.plan)?
        ));
        self.application = Some(snapshot);
        self.publish(
            root,
            Program {
                name: "program".into(),
                pointer: Some(source),
                ..Default::default()
            },
            Some(bytes),
            "",
        )
    }
}

/// Decode priorities against fixed cell identities. Stable ties use row-major
/// order, so the model cannot omit a cell or visit a chain twice.
fn compile_traversals(reply: &str) -> Result<crate::ir::compute::Traversals> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Proposal {
        compact: [u8; 9],
        wide: [u8; 9],
        compact_width: usize,
        wide_width: usize,
    }
    let proposal: Proposal = structured::decode(reply)?;
    let batches = |ranks: [u8; 9], width: usize| -> Result<Vec<Vec<u8>>> {
        ensure!(
            ranks.iter().all(|r| *r <= 8) && (1..=8).contains(&width),
            "invalid ranks or batch width"
        );
        let mut cells = [0u8, 1, 2, 3, 4, 5, 6, 7, 8];
        cells.sort_by_key(|&i| ranks[i as usize]);
        Ok(cells.chunks(width).map(|b| b.to_vec()).collect())
    };
    let programs = crate::ir::compute::Traversals {
        spatial: None,
        compact: batches(proposal.compact, proposal.compact_width)?,
        wide: batches(proposal.wide, proposal.wide_width)?,
    };
    programs.validate()?;
    Ok(programs)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn spatial_bounds_are_checked_after_deserialization() {
        use crate::ir::compute::SpatialIndex;
        let spec = serde_json::json!({"tile_width":2,"tile_height":16,"prepare_width":256,"column_major":false});
        assert!(
            serde_json::from_value::<SpatialIndex>(spec.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        for (key, value) in [
            ("tile_width", 0),
            ("tile_height", 3),
            ("prepare_width", 512),
            ("shader", 1),
        ] {
            let mut bad = spec.clone();
            bad[key] = value.into();
            assert!(
                !serde_json::from_value::<SpatialIndex>(bad).is_ok_and(|p| p.validate().is_ok())
            );
        }
    }

    #[test]
    fn competing_traversals_preserve_ties_and_reject_malformed_programs() {
        let proposal = serde_json::json!({"compact":[3,2,1,0,0,6,7,4,5],"wide":[0,0,0,0,0,0,0,0,0],"compact_width":2,"wide_width":6});
        let mut plans = compile_traversals(&proposal.to_string()).unwrap();
        assert_eq!(plans.compact[0], [3, 4]);
        assert_eq!(plans.wide[0], [0, 1, 2, 3, 4, 5]);
        plans.wide[0][0] = 1;
        assert!(plans.validate().is_err());
        for (key, value) in [
            ("compact_width", 0),
            ("compact_width", 4),
            ("wide_width", 3),
            ("wide_width", 9),
            ("shader", 1),
        ] {
            let mut bad = proposal.clone();
            bad[key] = value.into();
            assert!(compile_traversals(&bad.to_string()).is_err());
        }
    }

    #[test]
    fn input_is_limited_to_numeric_policy_expressions() {
        for value in [
            "x; return 7",
            "input[1]",
            "v++",
            "d // hidden",
            "alloc(B)",
            "NaN",
            "d*dt",
        ] {
            assert!(expression(value, &["d"]).is_err(), "{value}");
        }
        assert!(expression("12 / (d*d)", &["d"]).is_ok());
    }
}
