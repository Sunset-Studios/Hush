//! Native builds carry executable obligations forward, independently of model
//! responses. Paths are provenance only. Public symbols are the stable keys.
use crate::{Compiler, Program, directory, hash, native, pointers, save, spec};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Number;
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
};

pub mod archive;
mod evolution;
mod properties;
pub use evolution::Evolution;
pub use properties::{Requests, extract_properties};
type Tasks = BTreeMap<String, String>;

#[derive(Serialize, Deserialize)]
struct Node {
    #[serde(default)]
    shape: String,
    #[serde(default)]
    origins: BTreeSet<String>,
    kind: String,
    source: String,
    fingerprint: String,
    dependencies: BTreeSet<String>,
}

#[derive(Default, Serialize, Deserialize)]
pub struct Graph {
    #[serde(default)]
    foreign: BTreeMap<String, Vec<crate::application::ForeignExample>>,
    #[serde(default)]
    pub scopes: BTreeMap<String, crate::ir::foreign::Scope>,
    #[serde(default)]
    pub declarations: BTreeMap<String, crate::ir::Prototype>,
    #[serde(default)]
    imports: BTreeMap<String, crate::ir::Foreign>,
    #[serde(default)]
    properties: properties::Properties,
    #[serde(default)]
    outputs: BTreeMap<String, String>,
    #[serde(default)]
    pub aliases: BTreeMap<String, String>,
    version: u32,
    manifest: String,
    pub inputs: spec::Documents,
    name: String,
    pub configuration: String,
    invariants: Vec<String>,
    nodes: BTreeMap<String, Node>,
    tasks: Tasks,
    affected: BTreeSet<String>,
    pub reused: BTreeSet<String>,
    artifacts: BTreeMap<String, String>,
    #[serde(default)]
    pub units: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    bundle: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    session_version: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    surface_version: Option<u8>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub graphics: Option<crate::ir::graphics::Pass>,
    binary: Option<String>,
    suite: String,
}

fn put(tasks: &mut Tasks, key: String, expected: String) -> Result<()> {
    if let Some(old) = tasks.get(&key) {
        ensure!(
            old == &expected,
            "conflicting verification for {key}: {old} vs {expected}"
        );
    }
    tasks.insert(key, expected);
    Ok(())
}

// Extract before analysis so the model never sees the independent examples.
pub fn extract(docs: &mut spec::Documents) -> Result<Tasks> {
    let mut tasks = Tasks::new();
    let files: Vec<_> = docs
        .iter()
        .filter(|(_, text)| text.lines().next() == Some("# Verification"))
        .map(|(name, _)| name.clone())
        .collect();
    for file in files {
        let text = docs.remove(&file).unwrap();
        let mut id = None;
        for line in text
            .lines()
            .skip(1)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(name) = line.strip_prefix("## ") {
                ensure!(
                    spec::identifier(name),
                    "invalid verification target in {file}"
                );
                id = Some(name);
                continue;
            }
            let name = id.context("expected ## operation before checks")?;
            let (input, output) = line
                .strip_prefix("- ")
                .and_then(|s| s.split_once(" -> "))
                .with_context(|| format!("invalid check in {file}: {line}"))?;
            if input.starts_with('[') {
                let numbers = |s: &str| -> Result<String> {
                    Ok(serde_json::to_string(
                        &serde_json::from_str::<Vec<Number>>(s)?,
                    )?)
                };
                put(
                    &mut tasks,
                    format!("{name} {}", numbers(input)?),
                    numbers(output)?,
                )?;
            } else {
                let args = input
                    .split_whitespace()
                    .map(str::parse::<i64>)
                    .collect::<Result<Vec<_>, _>>()?;
                ensure!(args.len() == 2, "expected two integers in {file}");
                let expected = match output {
                    "overflow" => "0 2".into(),
                    "division_by_zero" => "0 1".into(),
                    _ => format!("{} 0", output.parse::<i64>()?),
                };
                put(
                    &mut tasks,
                    format!("{name} {} {}", args[0], args[1]),
                    expected,
                )?;
            }
        }
    }
    Ok(tasks)
}

fn digest(data: &[u8]) -> String {
    blake3::hash(data).to_hex().to_string()
}

// A project can arrive with an arbitrary .hush directory. Only execute a
// published binary if this user previously verified the exact snapshot.
fn receipt(bytes: &[u8]) -> Result<PathBuf> {
    let home = PathBuf::from(env::var_os("HOME").context("missing HOME")?);
    Ok(directory(&home.join(".hushc-objects"))?.join(format!("verified-{}", digest(bytes))))
}

impl Graph {
    pub fn baseline(&self, cache: &Path) -> Result<Program> {
        ensure!(
            self.manifest.len() == 64 && self.manifest.bytes().all(|c| c.is_ascii_hexdigit()),
            "invalid manifest digest"
        );
        let bytes = fs::read(
            cache
                .join("history")
                .join(format!("{}.json", self.manifest)),
        )?;
        let program: Program = serde_json::from_slice(&bytes)?;
        ensure!(
            hash(&program)? == self.manifest,
            "verified manifest changed"
        );
        Ok(program)
    }

    fn insert(
        &mut self,
        id: &str,
        kind: &str,
        source: &str,
        definition: impl Serialize,
        dependencies: Vec<String>,
    ) -> Result<()> {
        let mut value = serde_json::to_value(definition)?;
        if let Some(fields) = value.as_object_mut() {
            fields.remove("source");
        }
        let node = Node {
            shape: String::new(),
            origins: BTreeSet::from([id.to_string()]),
            kind: kind.into(),
            source: source.into(),
            fingerprint: hash((kind, value))?,
            dependencies: dependencies.into_iter().collect(),
        };
        ensure!(
            self.nodes.insert(id.into(), node).is_none(),
            "duplicate semantic identity {id}"
        );
        Ok(())
    }

    fn typed(&mut self, source: &pointers::Source) -> Result<()> {
        // A section can define multiple functions. Split at top-level closing
        // braces, keeping the full signature as part of each definition.
        let mut units = vec![];
        for (section, text) in &source.definitions {
            let tokens = pointers::lex(text)?;
            let start = usize::from(tokens.first().is_some_and(|s| s == "typedef"));
            if tokens.get(start).is_some_and(|t| t == "struct")
                && tokens.get(start + 2).is_some_and(|s| s == "{")
            {
                units.push((format!("type/{}", tokens[start + 1]), section, tokens));
                continue;
            }
            let mut depth = 0i32;
            let mut first = 0;
            for (i, token) in tokens.iter().enumerate() {
                match token.as_str() {
                    "{" => depth += 1,
                    "}" => depth -= 1,
                    _ => continue,
                }
                if depth == 0 {
                    let body = &tokens[first..=i];
                    let name = body
                        .windows(2)
                        .find(|w| w[1] == "(")
                        .context("missing function signature")?;
                    units.push((format!("fn/{}", name[0]), section, body.to_vec()));
                    first = i + 1;
                }
            }
        }
        let ids: BTreeSet<_> = units.iter().map(|u| u.0.clone()).collect();
        for (id, section, tokens) in units {
            let function = id.starts_with("fn/");
            let mut deps = vec![];
            let mut body = false;
            for (i, t) in tokens.iter().enumerate() {
                body |= t == "{";
                let ty = format!("type/{t}");
                if ids.contains(&ty) && (body || function) {
                    deps.push(ty);
                }
                if body
                    && tokens.get(i + 1).is_some_and(|s| s == "(")
                    && let Some(name) = t.strip_prefix("hc_external_")
                    && self.imports.contains_key(name)
                {
                    deps.push(format!("foreign/{name}"));
                }
                let call = format!("fn/{t}");
                if body && tokens.get(i + 1).is_some_and(|s| s == "(") && ids.contains(&call) {
                    deps.push(call);
                }
            }
            if id == "fn/scene_draw" && self.graphics.is_some() {
                deps.push("graphics/preview".into());
            }
            let symbol = id.split_once('/').unwrap().1;
            let shape = hash((
                function,
                tokens
                    .iter()
                    .map(|t| if t == symbol { "@self" } else { t })
                    .collect::<Vec<_>>(),
            ))?;
            self.insert(
                &id,
                if function { "function" } else { "record" },
                section,
                tokens,
                deps,
            )?;
            self.nodes.get_mut(&id).unwrap().shape = shape;
        }
        let mut deps = vec!["fn/run".into()];
        deps.extend(
            self.nodes
                .iter()
                .filter(|(_, n)| {
                    matches!(
                        n.kind.as_str(),
                        "batch" | "behavior" | "migration" | "graphics"
                    )
                })
                .map(|(id, _)| id.clone()),
        );
        if let Some(shared) = &source.shared {
            deps.push(format!("fn/{shared}"));
        }
        self.insert(
            "run",
            "entry",
            "",
            (&source.data, source.workers, &source.shared, &source.tests),
            deps,
        )
    }

    fn check_regions(&self, source: &pointers::Source) -> Result<()> {
        for section in source
            .definitions
            .keys()
            .filter(|s| s.starts_with("Compete "))
        {
            let head = section
                .split_once('(')
                .context("missing competing signature")?
                .0;
            let entry = format!(
                "fn/{}",
                head.split_whitespace()
                    .last()
                    .unwrap()
                    .trim_start_matches('*')
            );
            let members = self
                .nodes
                .iter()
                .filter(|(_, n)| n.source == *section)
                .map(|(id, _)| id)
                .collect::<BTreeSet<_>>();
            ensure!(members.contains(&entry), "missing {entry}");
            let mut reachable = BTreeSet::new();
            let mut pending = vec![&entry];
            while let Some(id) = pending.pop() {
                if reachable.insert(id) {
                    pending.extend(
                        self.nodes[id]
                            .dependencies
                            .iter()
                            .filter(|dep| members.contains(*dep)),
                    );
                }
            }
            ensure!(reachable == members, "unused private helper in {entry}");
            for node in self.nodes.values().filter(|n| n.source != *section) {
                ensure!(
                    node.dependencies
                        .iter()
                        .all(|id| id == &entry || !members.contains(id)),
                    "external call to a private helper of {entry}"
                );
            }
        }
        Ok(())
    }

    pub fn plan(c: &Compiler, p: &Program, checks: &str) -> Result<(Self, String)> {
        let mut g = Self {
            version: 1,
            manifest: hash(p)?,
            inputs: c.inputs.clone(),
            name: p.name.clone(),
            configuration: hash((
                format!("{:?}", c.target),
                c.optimize,
                &c.toolchain,
                digest(&fs::read(env::current_exe()?)?),
            ))?,
            invariants: p.invariants.clone(),
            ..Self::default()
        };
        for op in &p.operations {
            g.insert(&op.id, "scalar", &op.source, op, op.calls.clone())?;
            for (a, b, v, s) in &op.tests {
                put(
                    &mut g.tasks,
                    format!("{} {a} {b}", op.id),
                    format!("{v} {s}"),
                )?;
            }
        }
        for ty in &p.structures {
            g.insert(&format!("type/{}", ty.id), "record", "", ty, vec![])?;
        }
        for op in &p.arrays {
            let mut deps: Vec<_> = op.dependencies().into_iter().map(String::from).collect();
            if let Some(ty) = &op.scratch {
                deps.push(format!("type/{ty}"));
            }
            g.insert(&op.id, "array", &op.source, op, deps)?;
            g.rows(&op.cases()?)?;
        }
        for index in &p.indexes {
            let mut deps = vec![format!("type/{}", index.structure)];
            deps.extend(index.keys.iter().filter_map(|k| k.helper.clone()));
            g.insert(&index.id, "index", &index.source, index, deps)?;
            for (input, out) in &index.tests {
                put(
                    &mut g.tasks,
                    format!("{} {}", index.id, serde_json::to_string(input)?),
                    serde_json::to_string(out)?,
                )?;
            }
        }
        if let Some(source) = &p.pointer {
            if let Some(app) = &c.application {
                if let Some(rules) = &app.evolution {
                    let mut deps = app
                        .identities()
                        .keys()
                        .map(|name| format!("collection/{name}"))
                        .collect::<Vec<_>>();
                    deps.extend(app.batch.iter().map(|b| format!("batch/{}", b.package)));
                    g.insert(
                        "migration",
                        "migration",
                        if app.physics().is_some() {
                            "Physics.md"
                        } else {
                            "Canvas.md"
                        },
                        rules,
                        deps,
                    )?;
                }
                for (name, ids) in app.identities() {
                    let group = format!("collection/{name}");
                    let dependencies = app
                        .batch
                        .iter()
                        .map(|batch| format!("batch/{}", batch.package))
                        .collect();
                    g.insert(&group, "collection", "Canvas.md", &ids, dependencies)?;
                    for id in &ids {
                        g.insert(
                            &format!("member/{name}/{id}"),
                            "member",
                            "Canvas.md",
                            id,
                            vec![group.clone()],
                        )?;
                    }
                }
                if let Some(scene) = app.physics() {
                    for body in &scene.bodies {
                        g.insert(
                            &format!("object/{}", body.id),
                            "body",
                            "Physics.md",
                            body,
                            vec![],
                        )?;
                    }
                    for disk in &scene.obstacles {
                        g.insert(
                            &format!("object/{}", disk.id),
                            "obstacle",
                            "Physics.md",
                            disk,
                            vec![],
                        )?;
                    }
                    for rod in &scene.constraints {
                        g.insert(
                            &format!("constraint/{}", rod.id),
                            "constraint",
                            "Physics.md",
                            rod,
                            vec![format!("object/{}", rod.a), format!("object/{}", rod.b)],
                        )?;
                    }
                }
                if let Some(pass) = app.graphics()? {
                    let source = if app.physics().is_some() {
                        "Physics.md"
                    } else {
                        "Canvas.md"
                    };
                    let mut deps = app
                        .batch
                        .iter()
                        .map(|b| format!("batch/{}", b.package))
                        .collect::<Vec<_>>();
                    deps.extend(app.identities().keys().map(|k| format!("collection/{k}")));
                    if let [crate::ir::graphics::Draw::Dispatch(d)] = pass.draws.as_slice() {
                        g.insert("buffer/instances", "buffer", source, &d.output, vec![])?;
                        g.insert(
                            "compute/map",
                            "compute",
                            source,
                            (&d.instructions, d.workgroup, d.points.xy, d.points.tint),
                            vec!["buffer/instances".into(), "fn/run".into()],
                        )?;
                        deps.push("compute/map".into());
                    }
                    if let [crate::ir::graphics::Draw::Particles(p)] = pass.draws.as_slice() {
                        g.insert("buffer/ping_pong", "buffer", source, &p.buffers, vec![])?;
                        g.insert(
                            "compute/partition",
                            "compute",
                            source,
                            (&pass.target, &p.partition),
                            vec!["buffer/ping_pong".into()],
                        )?;
                        let mut stages = vec![
                            "compute/partition".into(),
                            "buffer/ping_pong".into(),
                            "fn/run".into(),
                        ];
                        if !p.collections.is_empty() {
                            let mut inputs = vec!["compute/partition".into()];
                            for c in &p.collections {
                                let id = format!("collection/{}", c.name);
                                g.insert(
                                    &id,
                                    "collection",
                                    source,
                                    c,
                                    vec!["buffer/ping_pong".into()],
                                )?;
                                inputs.push(id);
                            }
                            g.insert("compute/forces", "compute", source, &p.kernels, inputs)?;
                            stages.push("compute/forces".into());
                        }
                        if let Some(graph) = &p.graph {
                            let plan = graph.lower(
                                pass.target.width,
                                pass.target.height,
                                p.buffers.position_velocity.elements,
                            )?;
                            for (pass, stage) in graph.passes.iter().zip(&plan.stages) {
                                let mut inputs = vec!["buffer/ping_pong".to_string()];
                                inputs.extend(
                                    stage
                                        .reads
                                        .iter()
                                        .map(|&id| format!("gpu/{}", plan.stages[id].name)),
                                );
                                inputs.extend(
                                    p.collections
                                        .iter()
                                        .map(|c| format!("collection/{}", c.name)),
                                );
                                g.insert(
                                    &format!("gpu/{}", stage.name),
                                    "compute",
                                    source,
                                    (
                                        pass,
                                        stage,
                                        graph.spacing,
                                        &graph.functions,
                                        &graph.maintenance,
                                    ),
                                    inputs,
                                )?;
                                stages.push(format!("gpu/{}", stage.name));
                            }
                        }
                        g.insert("compute/collide", "compute", source, &p.collisions, stages)?;
                        deps.push("compute/collide".into());
                    }
                    g.insert("graphics/preview", "graphics", source, &pass, deps)?;
                    g.graphics = Some(pass);
                }
                if let Some(b) = &app.batch {
                    let package = format!("package/{}", b.package);
                    g.insert(&package, "package", "Canvas.md", &b.pin, vec![])?;
                    let mut deps = vec![];
                    for (symbol, prototype) in &b.declarations {
                        let id = format!("extern/{}/{symbol}", b.package);
                        g.insert(&id, "extern", "Canvas.md", prototype, vec![package.clone()])?;
                        g.declarations.insert(id.clone(), prototype.clone());
                        deps.push(id);
                    }
                    g.insert(
                        &format!("batch/{}", b.package),
                        "batch",
                        "Canvas.md",
                        b,
                        deps,
                    )?;
                }
                if let Some(flow) = &app.behavior {
                    let deps = app
                        .batch
                        .iter()
                        .map(|b| format!("batch/{}", b.package))
                        .collect();
                    g.insert("behavior/events", "behavior", "Behavior", flow, deps)?;
                }
                for f in app.foreign_nodes() {
                    let package = format!("package/{}", f.package);
                    if !g.nodes.contains_key(&package) {
                        g.insert(&package, "package", "Foreign.md", f.pin, vec![])?;
                    }
                    let mut deps = vec![];
                    for (symbol, prototype) in f.declarations {
                        let id = format!("extern/{}/{symbol}", f.package);
                        if !g.nodes.contains_key(&id) {
                            g.insert(
                                &id,
                                "extern",
                                "Foreign.md",
                                prototype,
                                vec![package.clone()],
                            )?;
                            g.declarations.insert(id.clone(), prototype.clone());
                        }
                        deps.push(id);
                    }
                    for l in f
                        .scope
                        .memory
                        .iter()
                        .map(|m| &m.layout)
                        .chain(f.scope.kernel.iter().flat_map(|k| k.fields.values()))
                    {
                        let id = format!(
                            "layout/{}/{}/{}{}",
                            f.package,
                            l.record,
                            l.field,
                            l.member
                                .as_ref()
                                .map(|s| format!(".{s}"))
                                .unwrap_or_default()
                        );
                        if !g.nodes.contains_key(&id) {
                            g.insert(&id, "layout", "Foreign.md", l, vec![package.clone()])?;
                        }
                        deps.push(id);
                    }
                    g.insert(
                        &format!("foreign/{}", f.name),
                        "foreign",
                        "Foreign.md",
                        (f.definition, f.import, f.scope),
                        deps,
                    )?;
                    g.scopes.insert(f.name.into(), f.scope.clone());
                    if let Some(import) = f.import {
                        g.imports.insert(f.name.into(), import.clone());
                    }
                    g.merge_foreign(f.name, f.examples)?;
                }
            }
            g.typed(source)?;
            g.check_regions(source)?;

            for (input, out) in &source.tests {
                put(
                    &mut g.tasks,
                    format!("run {}", serde_json::to_string(input)?),
                    serde_json::to_string(out)?,
                )?;
            }
        }
        g.rows(checks)?;
        let current: BTreeSet<_> = g.tasks.keys().cloned().collect();
        let path = c.cache.join("graph.json");
        if path.try_exists()? {
            ensure!(path.symlink_metadata()?.is_file(), "unexpected graph path");
            let bytes = fs::read(&path)?;
            let old: Graph = serde_json::from_slice(&bytes)?;
            ensure!(
                old.version == g.version,
                "unsupported semantic graph version"
            );
            for rule in &old.invariants {
                ensure!(
                    g.invariants.contains(rule),
                    "removed verified invariant: {rule}"
                );
            }
            for (id, node) in &g.nodes {
                if let Some(previous) = old.nodes.get(id) {
                    if node.kind == "constraint" {
                        ensure!(
                            node.dependencies == previous.dependencies,
                            "changed endpoints of {id}. Give a replacement constraint a new name"
                        );
                    }
                    if id.starts_with("object/") {
                        ensure!(
                            node.kind == previous.kind,
                            "changed mobility of {id}. Give a replacement disk a new name"
                        );
                    }
                }
            }
            g.reconcile(&old, &c.evolution)?;
            for (name, cases) in old.foreign {
                ensure!(
                    g.foreign.contains_key(&name),
                    "removed verified foreign operation {name}"
                );
                g.merge_foreign(&name, &cases)?;
            }
            g.outputs = old.outputs;
            g.carry_properties(old.properties)?;
            for (key, out) in old.tasks {
                g.inherit(&key, &out)?;
            }
            for (id, node) in &g.nodes {
                if !old.nodes.get(id).is_some_and(|n| {
                    n.fingerprint == node.fingerprint && n.dependencies == node.dependencies
                }) {
                    g.affected.insert(id.clone());
                }
            }
            loop {
                let count = g.affected.len();
                for (id, node) in &g.nodes {
                    if !node.dependencies.is_disjoint(&g.affected) {
                        g.affected.insert(id.clone());
                    }
                }
                if g.affected.len() == count {
                    break;
                }
            }
            if old.configuration != g.configuration || old.invariants != g.invariants || c.fresh {
                g.affected.extend(g.nodes.keys().cloned());
            } else if c.native && receipt(&bytes)?.is_file() {
                g.artifacts = old.artifacts;
            }
        } else {
            g.reconcile(&Self::default(), &c.evolution)?;
            g.affected.extend(g.nodes.keys().cloned());
        }
        for (key, out) in &c.verification {
            g.inherit(key, out)?;
        }
        let mut extra = String::new();
        for (old, new) in &g.aliases {
            extra += &spec::oracle_cases(old, new);
        }
        for (key, out) in &g.tasks {
            if current.contains(key) {
                continue;
            }
            let (name, args) = key.split_once(' ').context("bad verification task")?;
            let id = if name == "probe" && p.pointer.is_some() {
                "run"
            } else {
                name
            };
            let node = g
                .nodes
                .get(id)
                .with_context(|| format!("missing verification target {id}"))?;
            ensure!(
                (node.kind == "scalar") != args.starts_with('['),
                "invalid verification arguments for {name}"
            );
            extra.push_str(&format!("{key} {out}\n"));
        }
        extra += &g.property_cases(c)?;
        Ok((g, extra))
    }

    fn merge_foreign(
        &mut self,
        name: &str,
        cases: &[crate::application::ForeignExample],
    ) -> Result<()> {
        let suite = self.foreign.entry(name.into()).or_default();
        for case in cases {
            if let Some(prev) = suite.iter().find(|e| e.args == case.args) {
                ensure!(
                    prev.expected == case.expected,
                    "conflicting example for foreign/{name}"
                );
            } else {
                suite.push(case.clone());
            }
        }
        Ok(())
    }
    pub fn check_foreign(&self, dir: &Path, filter: Option<&String>) -> Result<usize> {
        let mut count = 0;
        for (name, cases) in &self.foreign {
            if filter.is_some_and(|id| id != name && id != &format!("foreign/{name}")) {
                continue;
            }
            for case in cases {
                case.run(dir, name, true)
                    .with_context(|| format!("linked command {name} failed"))?;
                count += 1;
            }
        }
        Ok(count)
    }

    fn rows(&mut self, rows: &str) -> Result<()> {
        for row in rows.lines() {
            let (key, out) = row.rsplit_once(' ').context("missing expected result")?;
            put(&mut self.tasks, key.into(), out.into())?;
        }
        Ok(())
    }

    pub fn reuse(&mut self, c: &Compiler, dir: &Path, id: &str) -> Result<bool> {
        if self.affected.contains(id) || !self.artifacts.contains_key(id) {
            return Ok(false);
        }
        let Ok(asm) = fs::read_to_string(c.cache.join(format!("{id}.s"))) else {
            return Ok(false);
        };
        let Ok(ir) = fs::read(c.cache.join(format!("{id}.ir"))) else {
            return Ok(false);
        };
        if self.artifacts[id] != artifact(&asm, &ir) {
            return Ok(false);
        }
        c.event(format!("Reusing verified {id}"));
        fs::write(dir.join(format!("{id}.ir")), ir)?;
        fs::write(dir.join(format!("{id}.s")), &asm)?;
        c.object(dir, id, &asm)?;
        self.reused.insert(id.into());
        Ok(true)
    }

    pub fn record(&mut self, dir: &Path, id: &str) -> Result<()> {
        let asm = fs::read_to_string(dir.join(format!("{id}.s")))?;
        let ir = fs::read(dir.join(format!("{id}.ir")))?;
        self.artifacts.insert(id.into(), artifact(&asm, &ir));
        self.bundle
            .insert(format!("{id}.s"), digest(asm.as_bytes()));
        self.bundle.insert(format!("{id}.ir"), digest(&ir));
        Ok(())
    }

    // Compare binary output before publishing either the executable or graph.
    // Only new, explicitly requested inputs may establish a baseline.
    pub fn check_outputs(&mut self, dir: &Path, enroll: bool) -> Result<()> {
        ensure!(self.outputs.len() <= 8, "at most eight exact file checks");
        for (args, expected) in &mut self.outputs {
            let actual = native::output_digest(dir, args)?;
            if enroll && expected.is_empty() {
                *expected = actual;
            } else {
                ensure!(
                    *expected == actual,
                    "output bytes changed for {args}: expected {expected}, got {actual}"
                );
            }
        }
        Ok(())
    }

    pub fn publish(
        mut self,
        c: &Compiler,
        dir: &Path,
        path: &Path,
        cached_plan: bool,
    ) -> Result<()> {
        if !c.native {
            return save(
                &c.cache.join("preview.json"),
                &serde_json::to_vec_pretty(&self)?,
            );
        }
        let candidate = dir.join("candidate");
        self.binary = Some(digest(&fs::read(&candidate)?));
        let cases = fs::read(c.cache.join("cases"))?;
        self.suite = digest(&cases);
        let history = directory(&c.cache.join("history"))?;
        save(&history.join(format!("{}.cases", self.suite)), &cases)?;
        let bytes = archive::retain(c, &mut self, &candidate, cached_plan)?;
        save(
            &history.join(format!("{}.graph.json", digest(&bytes))),
            &bytes,
        )?;
        save(&receipt(&bytes)?, b"")?;
        let mut next = tempfile::NamedTempFile::new_in(&c.cache)?;
        std::io::Write::write_all(&mut next, &bytes)?;
        fs::rename(candidate, path)?;
        next.persist(c.cache.join("graph.json"))?;
        Ok(())
    }
}

fn artifact(asm: &str, ir: &[u8]) -> String {
    format!("{}-{}", digest(asm.as_bytes()), digest(ir))
}

pub fn verify(root: &Path, cache: &Path, filter: Option<&String>) -> Result<()> {
    let lock =
        fs::File::open(cache.join("lock")).context("build this project first with hushc build")?;
    lock.try_lock_shared()
        .context("another hushc build is running")?;
    let bytes = fs::read(cache.join("graph.json")).context("build this project first")?;
    ensure!(
        receipt(&bytes)?.is_file(),
        "unrecognized snapshot, rebuild locally"
    );
    let g: Graph = serde_json::from_slice(&bytes)?;
    ensure!(spec::identifier(&g.name), "invalid binary name");
    let binary = root.join("build").join(&g.name);
    let executable = fs::read(&binary)?;
    ensure!(
        Some(digest(&executable)) == g.binary,
        "verified executable changed"
    );
    let suite = fs::read_to_string(cache.join("history").join(format!("{}.cases", g.suite)))?;
    ensure!(
        digest(suite.as_bytes()) == g.suite,
        "verified suite changed"
    );
    let stage = tempfile::tempdir_in(root.join("build"))?;
    let candidate = stage.path().join("candidate");
    fs::write(&candidate, executable)?;
    fs::set_permissions(&candidate, binary.metadata()?.permissions())?;
    let count = check_saved(g, stage.path(), &suite, filter)?;
    println!("Verified {count} cases");
    Ok(())
}

fn check_saved(mut g: Graph, dir: &Path, suite: &str, filter: Option<&String>) -> Result<usize> {
    let mut cases = String::new();
    for line in suite.lines() {
        let op = line.split_whitespace().next().context("invalid case")?;
        if filter.is_none_or(|id| g.resolve(id) == op || (id == "run" && op == "probe")) {
            cases.push_str(line);
            cases.push('\n');
        }
    }

    if !cases.is_empty() {
        native::check(dir, &cases)?;
    }
    let mut count = cases.lines().count() + g.check_foreign(dir, filter)?;
    ensure!(count > 0, "no matching verification tasks");
    if filter.is_none_or(|id| g.resolve(id) == "run") {
        g.check_outputs(dir, false)?;
        count += g.outputs.len();
    }
    Ok(count)
}
