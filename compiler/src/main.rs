mod application;
mod arrays;
mod flow;
mod grid;
mod ir;
mod model;
mod native;
mod operations;
mod optimize;
mod pointers;
mod project;
mod prose;
mod records;
mod semantic;
mod spec;
mod ssa;
mod start;
mod structured;
mod supervisor;
mod target;
mod units;

use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use spec::{Operation, Program, identifier};
use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::Command,
};

const INDEXES: &str = include_str!("../prompts/indexes.md");
const ANALYZE: &str = include_str!("../prompts/analyze.md");
const ARRAYS: &str = include_str!("../prompts/arrays.md");
const KERNEL: &str = include_str!("../prompts/kernel.md");
const GENERATE: &str = include_str!("../prompts/generate.md");
const REPAIR: &str = include_str!("../prompts/repair.md");

#[derive(Serialize, Deserialize)]
struct Assembly {
    instructions: Vec<String>,
}

struct Compiler {
    tracking: Option<String>,
    application: Option<application::Plan>,
    properties: semantic::Requests,
    evolution: semantic::Evolution,
    inputs: spec::Documents,
    verification: std::collections::BTreeMap<String, String>,
    target: target::Target,
    optimize: bool,
    model: Option<String>,
    offline: bool,
    file: Option<PathBuf>,
    bridge: bool,
    native: bool,
    fresh: bool,
    cache: PathBuf,
    toolchain: String,
}

fn hash(value: impl Serialize) -> Result<String> {
    Ok(blake3::hash(&serde_json::to_vec(&value)?)
        .to_hex()
        .to_string())
}

fn directory(path: &Path) -> Result<PathBuf> {
    if let Err(err) = fs::create_dir(path)
        && err.kind() != io::ErrorKind::AlreadyExists
    {
        return Err(err).with_context(|| format!("creating {}", path.display()));
    }
    ensure!(
        path.symlink_metadata()?.is_dir(),
        "expected real directory {}",
        path.display()
    );
    Ok(path.into())
}

fn save(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut file = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    file.write_all(bytes)?;
    file.persist(path)?;
    Ok(())
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    if !path.exists() {
        return Ok(None);
    }
    ensure!(path.symlink_metadata()?.is_file(), "unexpected cache path");
    Ok(Some(
        serde_json::from_slice(&fs::read(path)?)
            .with_context(|| format!("invalid {}", path.display()))?,
    ))
}

impl Compiler {
    // Phase 1 keyed responses by the exact model prompt. A compatibility
    // hit still passes through the parser and normal verification before
    // being saved under the current key. Never send old prompts to a model.
    fn cached_instructions(
        &self,
        path: &Path,
        previous: impl FnOnce() -> Result<String>,
    ) -> Result<Option<Assembly>> {
        if self.fresh {
            return Ok(None);
        }
        if path.exists() {
            return read_json(path);
        }
        read_json(&self.cache.join(previous()?))
    }

    fn lock_path(&self, root: &Path) -> PathBuf {
        if self.bridge {
            self.cache.join("hushc.lock")
        } else {
            self.file
                .as_deref()
                .and_then(Path::parent)
                .unwrap_or(root)
                .join("hushc.lock")
        }
    }

    fn event(&self, label: impl AsRef<str>) {
        if self.bridge && self.model.is_none() && !self.offline {
            println!("{}", json!({"event":"progress","label":label.as_ref()}));
        } else {
            eprintln!("{}", label.as_ref())
        }
    }

    fn request(&self, system: &str, input: Value) -> Result<String> {
        self.request_schema(system, input, None)
    }
    fn request_schema(&self, system: &str, input: Value, schema: Option<&Value>) -> Result<String> {
        ensure!(
            !self.offline,
            "cached program changed. Supply --model NAME to regenerate"
        );
        let json_plan = env::var("HUSHC_JSON_MODE").as_deref() == Ok("1")
            && [
                prose::CASES,
                application::PROMPT,
                application::TRAVERSALS,
                application::SPATIAL_INDEX,
                application::BINDINGS.as_str(),
                application::DISCOVER,
                application::FOREIGN,
                application::FOREIGN_MEMORY.as_str(),
                application::CANVAS,
                include_str!("../prompts/compute.md"),
                include_str!("../prompts/collisions.md"),
                include_str!("../prompts/forces.md"),
                include_str!("../prompts/force_graph.md"),
                include_str!("../prompts/graph.md"),
                include_str!("../prompts/tree.md"),
                include_str!("../prompts/sparse.md"),
                include_str!("../prompts/arena.md"),
                include_str!("../prompts/heap.md"),
                include_str!("../prompts/typed.md"),
                include_str!("../prompts/managed.md"),
                include_str!("../prompts/managed_tree.md"),
                include_str!("../prompts/cycles.md"),
                include_str!("../prompts/cycles_tree.md"),
                include_str!("../prompts/nested.md"),
                include_str!("../prompts/nested_tree.md"),
                include_str!("../prompts/typed_tree.md"),
                include_str!("../prompts/heap_tree.md"),
                include_str!("../prompts/dynamic.md"),
                include_str!("../prompts/collectives.md"),
                application::PHYSICS,
                application::ROW_IDS,
                application::evolution::PROMPT,
                application::batch::SESSION,
                application::batch::RELEASE,
                application::behavior::PROMPT,
                application::behavior::STATE,
                application::behavior::ORDER,
                application::batch::ARGUMENTS,
                application::batch::RECORDS,
                application::batch::POOL,
                application::EXCHANGE,
                include_str!("../prompts/kernel_plan.md"),
                include_str!("../prompts/task_plan.md"),
                include_str!("../prompts/expand.md"),
                include_str!("../prompts/subtask.md"),
                include_str!("../prompts/refine.md"),
            ]
            .contains(&system);
        let json_plan = if json_plan {
            schema.cloned().unwrap_or(Value::Bool(true))
        } else {
            Value::Bool(false)
        };
        if let Some(name) = &self.model {
            return model::complete(name, system, input, json_plan);
        }
        println!(
            "{}",
            json!({"event":"model","system":system,"input":input,"json_plan":json_plan})
        );
        io::stdout().flush()?;
        let mut line = String::new();
        ensure!(io::stdin().read_line(&mut line)? > 0, "model disconnected");
        let response: String = serde_json::from_str(&line)?;
        let text = response.trim();
        Ok(text
            .strip_prefix("```json")
            .and_then(|s| s.strip_suffix("```"))
            .unwrap_or(text)
            .trim()
            .into())
    }

    fn analyze(&mut self, docs: spec::Documents) -> Result<Program> {
        let array_project = docs.values().any(|s| {
            s.split(|c: char| !c.is_alphanumeric()).any(|word| {
                matches!(
                    word.to_ascii_lowercase().as_str(),
                    "array" | "arrays" | "slice" | "list" | "vector" | "scan"
                )
            })
        });
        let index_project = docs.values().any(|text| {
            let text = text.to_ascii_lowercase();
            (text.contains("spatial index")
                || text.contains("index name")
                || text.contains("record index")
                || text.contains("index by")
                || text.contains("hash index"))
                && (text.contains("structure")
                    || text.contains("spatial")
                    || text.contains("record"))
        });
        let numeric = pointers::numeric(&docs);
        let pointer_project = numeric
            || docs.values().any(|s| {
                let text = s.to_ascii_lowercase();
                text.contains("pointer") || text.contains("recursive structure")
            });
        let prompt = if numeric {
            pointers::NUMERIC
        } else if pointer_project {
            pointers::PROMPT
        } else if index_project {
            INDEXES
        } else if array_project {
            ARRAYS
        } else {
            ANALYZE
        };
        let mut prompt = prompt.to_owned();
        if pointer_project
            && !numeric
            && docs
                .values()
                .filter(|doc| doc.to_lowercase().contains("structure"))
                .count()
                > 1
        {
            prompt += "\nFor multiple structures always allocate with alloc(Type) using the requested type name.";
        }
        if !pointer_project
            && !index_project
            && docs.values().any(|doc| {
                doc.split_whitespace().any(|word| {
                    matches!(
                        word.to_ascii_lowercase().as_str(),
                        "call" | "calls" | "depends" | "helpers"
                    )
                })
            })
        {
            prompt += "\nList all direct scalar dependencies by id in each scalar operation's optional calls array. For custom array kernels list their scalar dependencies in helpers and omit helper. No recursion.";
        }
        if !pointer_project
            && array_project
            && !index_project
            && docs.values().any(|doc| {
                let text = doc.to_ascii_lowercase();
                (text.contains("record") || text.contains("structure"))
                    && [
                        "field",
                        "temporary",
                        "scratch",
                        "resize",
                        "allocate",
                        "table",
                        "grow",
                    ]
                    .iter()
                    .any(|hint| text.contains(hint))
            })
        {
            prompt += r#"
For temporary records declare top-level "structures":[{"id":"pair","fields":["left","right"]}] using the requested names in field order. Set "scratch":"pair" on the custom array operation to use a resizable table of these records. All fields are signed i64."#;
        }
        let key = hash((&docs, &prompt, self.bridge, env!("CARGO_PKG_VERSION")))?;
        if pointer_project {
            for (name, text) in &docs {
                self.inputs.insert(name.clone(), hash((&prompt, text))?);
            }
        }
        let manifest = self.cache.join("manifest.json");
        let previous: Option<Program> = read_json(&manifest)?;
        let mut program = if !self.fresh
            && fs::read_to_string(self.cache.join("input")).ok().as_ref() == Some(&key)
            && let Some(cached) = previous
        {
            self.event("Reusing manifest");
            cached
        } else {
            // An emit may have replaced manifest.json with a preview. Only
            // inherit examples from a verified native build when available.
            let graph: Option<semantic::Graph> = read_json(&self.cache.join("graph.json"))?;
            let previous = if let Some(g) = &graph {
                Some(g.baseline(&self.cache)?)
            } else {
                previous
            };
            self.event(format!("Analyzing {} documents", docs.len()));
            let mut p: Program = if self.bridge && pointer_project {
                self.pointer_program(
                    &docs,
                    &prompt,
                    graph.as_ref(),
                    previous.as_ref().and_then(|p| p.pointer.as_ref()),
                )?
            } else if self.bridge && index_project {
                self.index_program(&docs)?
            } else if self.bridge {
                structured::decode(
                    &self.request(&prompt, json!({"documents":docs,"previous":previous}))?,
                )
                .context("invalid model manifest")?
            } else {
                spec::offline(&docs).context("offline specification error. For new prose use --model NAME or /hushc build in Hush. See hushc help spec")?
            };
            if self.bridge {
                for index in 0..p.arrays.len() {
                    let src = &p.arrays[index].source;
                    if p.arrays.iter().filter(|a| &a.source == src).count() == 1
                        && let Some(doc) = docs.get(src)
                    {
                        let written = arrays::examples(doc);
                        if !written.is_empty() {
                            self.event(format!("Using {} written array examples from {src} instead of model suggestions",written.len()));
                            p.arrays[index].tests = written;
                        }
                    }
                }
            }
            if let Some(old) = previous {
                p.retain_tests(&old)?
            }
            p
        };
        program.validate(&docs)?;
        program.invariants.sort();
        save(&self.cache.join("pending"), key.as_bytes())?;
        Ok(program)
    }

    // Stage both representations together. Only publish after verification.
    fn lower(&self, dir: &Path, id: &str, code: &[ir::Inst]) -> Result<()> {
        use std::io::BufWriter;
        let optimized;
        let code = if self.optimize {
            optimized = optimize::optimize(code);
            &optimized[..]
        } else {
            code
        };
        let asm = self.target.emit(code, self.optimize)?;
        let mut dump = BufWriter::new(fs::File::create(dir.join(format!("{id}.ir")))?);
        for inst in code {
            writeln!(dump, "{inst:?}")?;
        }
        dump.flush()?;
        fs::write(dir.join(format!("{id}.s")), &asm)?;
        if self.native {
            self.object(dir, id, &asm)?;
        }
        Ok(())
    }

    fn object(&self, dir: &Path, id: &str, text: &str) -> Result<()> {
        let home = PathBuf::from(env::var_os("HOME").context("missing HOME")?);
        let objects = directory(&home.join(".hushc-objects"))?;
        let object = objects.join(hash((&self.toolchain, text))?);
        let path = dir.join(format!("{id}.o"));
        if !self.fresh && object.is_file() {
            fs::copy(&object, path)?;
        } else {
            self.target.assemble(dir, id)?;
            save(&object, &fs::read(path)?)?;
        }
        Ok(())
    }

    fn operation(
        &self,
        op: &Operation,
        program: &Program,
        linked: &[&str],
        invariants: &[String],
        dir: &Path,
        tests: &str,
    ) -> Result<()> {
        let id = op.id.as_str();
        let mut contract = json!({"id":id,"description":op.description,"invariants":invariants});
        let allowed = op.calls.iter().map(String::as_str).collect::<Vec<_>>();
        if !allowed.is_empty() {
            contract["calls"] = json!(
                program
                    .operations
                    .iter()
                    .filter(|dep| allowed.contains(&dep.id.as_str()))
                    .collect::<Vec<_>>()
            );
        }
        let (generator, previous) = if program.indexes.iter().any(|index| {
            index
                .keys
                .iter()
                .any(|key| key.helper.as_deref() == Some(id))
        }) {
            (
                include_str!("../prompts/project.md"),
                include_str!("../prompts/phase1/project.md"),
            )
        } else {
            (GENERATE, include_str!("../prompts/phase1/generate.md"))
        };
        let key = hash((&contract, generator, self.bridge, env!("CARGO_PKG_VERSION")))?;
        let cache = self.cache.join(format!("{key}.json"));
        let mut cached = self.cached_instructions(&cache, || {
            let old = hash((&contract, previous, self.bridge, env!("CARGO_PKG_VERSION")))?;
            Ok(format!("{old}.json"))
        })?;
        let mut failure = Value::Null;
        for attempt in 0..=3 {
            let response = if let Some(assembly) = cached.take() {
                self.event(format!("Reusing {id}"));
                serde_json::to_string(&assembly)?
            } else if self.bridge {
                self.event(format!("Generating {id} (attempt {})", attempt + 1));
                let mut prompt: String = if attempt == 0 {
                    generator.into()
                } else {
                    format!("{generator}\n{REPAIR}")
                };
                if !allowed.is_empty() {
                    prompt += "\nUse call NAME for declared dependencies. Pass r0 and r1. r0 receives the result. r1 is cleared and r9 to r15 survive. Errors propagate.";
                }
                self.request(
                    &prompt,
                    json!({"contract":contract,"tests":op.tests,"failure":failure}),
                )?
            } else {
                self.event(format!("Emitting {id}"));
                serde_json::to_string(&Assembly {
                    instructions: spec::builtin(id)?,
                })?
            };
            let result = (|| -> Result<()> {
                let body: Assembly = structured::decode(&response)?;
                let ir = operations::generate(id, &body.instructions, false, &allowed, &[])?;
                self.lower(dir, id, &ir)?;
                if self.native {
                    native::link(dir, linked, &[])?;
                    native::check(dir, tests)?;
                }
                Ok(())
            })();
            match result {
                Ok(()) => {
                    save(
                        &cache,
                        &serde_json::to_vec(&structured::decode::<Assembly>(&response)?)?,
                    )?;
                    return Ok(());
                }
                Err(error) if self.bridge && attempt < 3 => {
                    self.event(format!("{id}: {error}"));
                    failure = json!({"previous":response,"diagnostic":format!("{error:#}")});
                }
                Err(error) => return Err(error).with_context(|| format!("{} > {id}", op.source)),
            }
        }
        unreachable!()
    }

    fn kernel(
        &self,
        op: &arrays::ArrayOp,
        program: &Program,
        dir: &Path,
        tests: &str,
    ) -> Result<()> {
        let id = op.id.as_str();
        let allowed = op.dependencies();
        let helpers = program.dependencies(&allowed)?;
        let contracts = program
            .operations
            .iter()
            .filter(|s| helpers.contains(&s.id.as_str()))
            .collect::<Vec<_>>();
        let fields = program
            .structures
            .iter()
            .find(|ty| Some(&ty.id) == op.scratch.as_ref())
            .map(|ty| ty.fields.as_slice())
            .unwrap_or_default();
        let key = hash((op, &contracts, &program.invariants, KERNEL, fields))?;
        let cache = self.cache.join(format!("kernel-{key}.json"));
        let custom = op.mode == arrays::Mode::Custom;
        let mut cached = if custom {
            self.cached_instructions(&cache, || {
                let old = hash((
                    op,
                    &contracts,
                    &program.invariants,
                    include_str!("../prompts/phase1/kernel.md"),
                    fields,
                ))?;
                Ok(format!("kernel-{old}.json"))
            })?
        } else {
            None
        };
        let mut failure = Value::Null;
        for attempt in 0..=3 {
            let body = if !custom {
                self.event(format!("Lowering {id} with {}", op.helper));
                serde_json::to_string(&Assembly {
                    instructions: op.lower(),
                })?
            } else if let Some(old) = cached.take() {
                self.event(format!("Reusing {id}"));
                serde_json::to_string(&old)?
            } else {
                ensure!(self.bridge, "custom kernels require Hush");
                self.event(format!("Generating {id} (attempt {})", attempt + 1));
                self.request(KERNEL,json!({"operation":op,"scratch_fields":fields,"helpers":contracts,"invariants":program.invariants,"failure":failure}))?
            };
            let result = (|| -> Result<()> {
                let code: Assembly = structured::decode(&body)?;
                let ir = operations::generate(id, &code.instructions, true, &allowed, fields)?;
                self.lower(dir, id, &ir)?;
                if self.native {
                    native::link(dir, &helpers, &[id])?;
                    native::check(dir, tests)?;
                }
                Ok(())
            })();
            match result {
                Ok(()) => {
                    if custom {
                        save(
                            &cache,
                            &serde_json::to_vec(&structured::decode::<Assembly>(&body)?)?,
                        )?
                    }
                    return Ok(());
                }
                Err(error) if custom && attempt < 3 => {
                    failure = json!({"previous":body,"diagnostic":format!("{error:#}")})
                }
                Err(error) => return Err(error).with_context(|| format!("{} > {id}", op.source)),
            }
        }
        unreachable!()
    }

    fn build(&mut self, root: &Path) -> Result<PathBuf> {
        let lock = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.cache.join("lock"))?;
        lock.try_lock().context("another hushc build is running")?;
        let mut docs = if let Some(file) = &self.file {
            ensure!(
                file.metadata()?.len() <= 65536,
                "Markdown file exceeds 64 KiB"
            );
            let text = fs::read_to_string(file)?;
            let name = if text
                .lines()
                .any(|l| matches!(l, "## Discover" | "## Decompose"))
            {
                "Goal.md"
            } else {
                file.file_name()
                    .unwrap()
                    .to_str()
                    .context("invalid filename")?
            };
            spec::Documents::from([(name.into(), text)])
        } else {
            spec::documents(root)?
        };
        self.properties = semantic::extract_properties(&mut docs)?;
        self.evolution = semantic::Evolution::extract(&mut docs)?;
        self.verification = semantic::extract(&mut docs)?;
        if docs.len()
            == 1 + usize::from(docs.contains_key("Features.md"))
                + usize::from(docs.contains_key("Library.md"))
                + usize::from(docs.contains_key("Foreign.md"))
            && let Some((name, brief)) = docs.iter().find(|(key, _)| {
                matches!(key.as_str(), "Application.md" | "Canvas.md" | "Physics.md")
            })
            && !brief.trim_start().starts_with("# Program ")
        {
            let (brief, inline) = brief
                .split_once("\n## Features\n")
                .map_or((brief.as_str(), None), |(a, b)| (a, Some(b)));
            ensure!(
                inline.is_none() || !docs.contains_key("Features.md"),
                "choose either Features.md or an inline Features section"
            );
            return self.application(
                root,
                name,
                brief,
                inline.or_else(|| docs.get("Features.md").map(String::as_str)),
                docs.get("Library.md").map(String::as_str),
                docs.get("Foreign.md").map(String::as_str),
            );
        }
        if let Some((name, brief)) = prose::brief(&docs, self.file.is_some()) {
            start::validate_examples(name, brief)?;
            return self.prose(root, brief);
        }
        if docs.contains_key("Goal.md") || docs.contains_key("Project.md") {
            for (name, text) in &docs {
                start::validate_examples(name, text)?;
            }
        }
        if let Some(text) = docs.get("Task.md") {
            ensure!(docs.len() == 1, "use Task.md alone");
            return self.task(root, text, false);
        }
        if let Some(text) = docs.get("Goal.md") {
            if let Some(api) = docs.get("Interface.md") {
                ensure!(docs.len() == 2, "use Goal.md and Interface.md alone");
                return self.kernel_search(root, text, api);
            }
            ensure!(docs.len() == 1, "use Goal.md alone");
            if text.lines().next() == Some("## Decompose") {
                return self.decompose(root, text);
            }
            return self.task(root, text, true);
        }
        if docs.len() == 1
            && let Some(task) = docs.get("Grid.md")
            && task.lines().any(|s| s == "## Examples")
        {
            return self.grid(root, task);
        }
        let (program, lockfile) = if docs.contains_key("Brief.md") {
            let (program, bytes) = self.brief(root, &docs)?;
            (program, Some(bytes))
        } else if let Some(text) = docs.get("Project.md")
            && text.lines().any(|line| line.starts_with("## "))
            && !text.starts_with("# Program ")
        {
            let mut project = text.clone();
            for (name, body) in &docs {
                if name == "Project.md" {
                    continue;
                }
                ensure!(
                    body.trim_start().starts_with("## "),
                    "start {name} with a ## section heading"
                );
                project.push('\n');
                project.push_str(body.trim_start());
            }
            let (program, bytes) = self.project(root, &project)?;
            (program, Some(bytes))
        } else {
            (self.analyze(docs)?, None)
        };
        self.publish(root, program, lockfile, "")
    }

    fn publish(
        &self,
        root: &Path,
        program: Program,
        lockfile: Option<Vec<u8>>,
        checks: &str,
    ) -> Result<PathBuf> {
        let (mut graph, retained) = semantic::Graph::plan(self, &program, checks)?;
        let output = directory(&root.join("build"))?;
        let stage = tempfile::tempdir_in(&output)?;
        let dir = stage.path();
        let mut names = vec![];
        let mut cases = String::new();
        for op in program.order()? {
            let tests = spec::cases(op);
            if !graph.reuse(self, dir, &op.id)? {
                self.operation(
                    op,
                    &program,
                    &program.dependencies(&[&op.id])?,
                    &program.invariants,
                    dir,
                    &tests,
                )?;
            }
            names.push(op.id.as_str());
            cases += &tests;
        }
        let mut kernels = vec![];
        for op in &program.arrays {
            let tests = op.cases()?;
            if !graph.reuse(self, dir, &op.id)? {
                self.kernel(op, &program, dir, &tests)?;
            }
            kernels.push(op.id.as_str());
            cases += &tests;
        }
        let mut units = vec![];
        let records = if let Some(source) = &program.pointer {
            self.event("Lowering typed pointers and function calls");
            let (ir, runtime) = if let Some(app) = &self.application {
                source.compile_with(app.imports())?
            } else {
                source.compile()?
            };
            units = self.typed_units(dir, &ir, &mut graph)?;
            for (input, expected) in &source.tests {
                cases += &format!(
                    "run {} {}\n",
                    serde_json::to_string(input)?,
                    serde_json::to_string(expected)?
                );
            }
            if let Some(plan) = &self.application {
                runtime + &plan.runtime()?
            } else {
                runtime
            }
        } else {
            program.record_code()
        };
        for index in &program.indexes {
            self.event(format!(
                "Building {} with {} key projections",
                index.id,
                index.keys.len()
            ));
            for (input, expected) in &index.tests {
                cases += &format!(
                    "{} {} {}\n",
                    index.id,
                    serde_json::to_string(input)?,
                    serde_json::to_string(expected)?
                );
            }
        }
        cases.push_str(checks);
        cases.push_str(&retained);
        let path = output.join(&program.name);
        if self.native {
            self.event(format!(
                "Linking and checking {} cases",
                cases.lines().count()
            ));
            let mut libraries = vec![];
            if let Some(app) = &self.application {
                libraries = app.generate(dir)?;
            }
            native::link_units(
                dir,
                &names,
                &kernels,
                &records,
                &units,
                &graph.aliases,
                &libraries,
            )?;
            native::check(dir, &cases)?;
            graph.check_foreign(dir, None)?;
            graph.check_outputs(dir, true)?;
        } else {
            fs::write(
                dir.join("main.rs"),
                native::runtime(&names, &kernels, &records, &graph.aliases),
            )?;
            fs::write(dir.join("cases"), cases)?;
        }
        for name in names
            .into_iter()
            .chain(kernels)
            .chain(program.pointer.as_ref().map(|_| "run"))
        {
            graph.record(dir, name)?;
            for extension in ["s", "ir"] {
                let file = format!("{name}.{extension}");
                fs::rename(dir.join(&file), self.cache.join(file))?;
            }
        }
        if self.native && self.application.is_some() {
            fs::rename(dir.join("native.c"), self.cache.join("native.c"))?;
            for file in ["codec.c", "foreign.c", "batch.c"] {
                if dir.join(file).exists() {
                    fs::rename(dir.join(file), self.cache.join(file))?;
                } else if self.cache.join(file).is_file() {
                    fs::remove_file(self.cache.join(file))?;
                }
            }
        }
        for file in ["main.rs", "cases"] {
            fs::rename(dir.join(file), self.cache.join(file))?;
        }
        let json = serde_json::to_vec_pretty(&program)?;
        let history = directory(&self.cache.join("history"))?;
        save(&history.join(format!("{}.json", hash(&program)?)), &json)?;
        save(&self.cache.join("manifest.json"), &json)?;
        let cached_plan = lockfile.is_some() && self.bridge;
        if let Some(bytes) = lockfile {
            if self.bridge {
                save(&self.cache.join("hushc.lock"), &bytes)?
            }
            let key = self.cache.join("input");
            if key.is_file() {
                fs::remove_file(key)?
            }
        } else {
            fs::rename(self.cache.join("pending"), self.cache.join("input"))?;
        }
        graph.publish(self, dir, &path, cached_plan)?;
        if self.native {
            Ok(path)
        } else {
            Ok(self.cache.clone())
        }
    }
}

fn main() -> Result<()> {
    let mut args = vec![];
    let mut raw = env::args().skip(1);
    let mut model = None;
    let mut arch = None;
    let mut optimize = true;
    while let Some(arg) = raw.next() {
        match arg.as_str() {
            "--" => {
                args.push(arg);
                args.extend(raw);
                break;
            }
            "--model" => model = Some(raw.next().context("missing model name")?),
            "--no-opt" => optimize = false,
            "--target" => arch = Some(raw.next().context("missing architecture")?),
            _ => args.push(arg),
        }
    }
    if args == ["daemon"] {
        return daemon();
    }
    execute(args, model, arch, optimize)
}

// The gateway owns both ends of the conversation. While a build is in
// progress the only permitted input is a reply to a model request.
fn daemon() -> Result<()> {
    let mut background = semantic::archive::tuning::Background::default();
    let mut line = String::new();
    loop {
        line.clear();
        if io::stdin().read_line(&mut line)? == 0 {
            return Ok(());
        }
        let result = (|| -> Result<()> {
            let args: Vec<String> = serde_json::from_str(&line)?;
            let [action, project, bridge, ..] = args.as_slice() else {
                bail!("expected a bridge command")
            };
            if matches!(action.as_str(), "optimize" | "optimization") {
                ensure!(
                    args.len() == 4 && Path::new(project).is_absolute() && bridge == "--bridge",
                    "invalid optimization request"
                );
                return background.request(action, project, &args[3]);
            }
            ensure!(
                matches!(
                    action.as_str(),
                    "build" | "test" | "emit" | "rebuild" | "run" | "export"
                ) && Path::new(project).is_absolute()
                    && bridge == "--bridge",
                "invalid daemon command"
            );
            execute(args, None, None, true)
        })();
        let error = result.err().map(|e| format!("{e:#}"));
        println!("{}", json!({"event":"done","error":error}));
        io::stdout().flush()?;
    }
}

fn execute(
    mut args: Vec<String>,
    model: Option<String>,
    arch: Option<String>,
    optimize: bool,
) -> Result<()> {
    if args == ["help", "spec"] {
        start::guide();
        return Ok(());
    }
    if args.is_empty()
        || matches!(args[0].as_str(), "--help" | "-h" | "help")
        || matches!(args.get(1).map(String::as_str), Some("-h" | "--help"))
    {
        println!("{}", start::HELP);
        return Ok(());
    }
    let usage = "use hushc COMMAND PROJECT (try hushc --help or hushc help spec)";
    if args.len() == 3 && args[0] == "run" && args[2].trim_start().starts_with('[') {
        args.insert(2, "--".into());
    }
    let [action, project, extra @ ..] = args.as_slice() else {
        bail!("{usage}")
    };
    if action == "init" {
        return start::init(project, extra);
    }
    ensure!(
        matches!(
            action.as_str(),
            "build"
                | "emit"
                | "test"
                | "run"
                | "rebuild"
                | "export"
                | "inspect"
                | "verify"
                | "gpu-export"
                | "gpu-import"
                | "history"
                | "rollback"
                | "live"
        ),
        "unknown command '{action}'. Try hushc --help"
    );
    let root = Path::new(project).canonicalize().with_context(|| {
        format!("cannot open {project}. Check the path or create a new folder with hushc init")
    })?;
    let file = root.is_file().then(|| root.clone());
    let root = if let Some(path) = &file {
        ensure!(
            path.extension().is_some_and(|e| e == "md"),
            "expected .md file"
        );
        directory(&path.parent().unwrap().join(format!(
            ".{}.hushc",
            path.file_name().unwrap().to_string_lossy()
        )))?
    } else {
        root
    };
    let cache = directory(&root.join(".hush"))?;
    if matches!(
        action.as_str(),
        "gpu-import" | "gpu-export" | "history" | "rollback" | "live"
    ) {
        return semantic::archive::command(&root, &cache, action, extra);
    }
    if action == "verify" {
        ensure!(extra.len() <= 1, "use hushc verify PROJECT [OP]");
        return semantic::verify(&root, &cache, extra.first());
    }
    if action == "inspect" {
        ensure!(
            cache.join("manifest.json").is_file(),
            "build this project first with hushc build {project:?}"
        );
        if extra == ["--graphics"] || extra == ["--gpu-schema"] {
            let graph: semantic::Graph =
                serde_json::from_slice(&fs::read(cache.join("graph.json"))?)?;
            let graphics = graph
                .graphics
                .context("This build has no GPU graphics pass")?;
            graphics.validate()?;
            if extra == ["--gpu-schema"] {
                let schema = match graphics.draws.as_slice() {
                    [ir::graphics::Draw::Particles(p)] => Some(p.checkpoint_schema()?),
                    _ => None,
                };
                println!(
                    "{}",
                    serde_json::json!({"graphics":graphics,"schema":schema})
                );
            } else {
                println!("{}", serde_json::to_string(&graphics)?);
            }
            return Ok(());
        }
        if extra == ["--graph"] {
            let graph = cache.join("graph.json");
            println!(
                "{}",
                fs::read_to_string(if graph.exists() {
                    graph
                } else {
                    cache.join("preview.json")
                })?
            );
            return Ok(());
        }
        let manifest = fs::read_to_string(cache.join("manifest.json"))?;
        if extra == ["--assembly"] || extra == ["--ir"] {
            let ext = if extra == ["--ir"] { "ir" } else { "s" };
            if ext == "ir" && cache.join("graph.json").is_file() {
                let graph: semantic::Graph =
                    serde_json::from_slice(&fs::read(cache.join("graph.json"))?)?;
                if let Some(pass) = graph.graphics {
                    println!(
                        "// graphics/preview\n{}",
                        serde_json::to_string_pretty(&pass)?
                    );
                }
            }
            let program: Program = serde_json::from_str(&manifest)?;
            for name in program
                .order()?
                .iter()
                .map(|op| op.id.as_str())
                .chain(program.arrays.iter().map(|op| op.id.as_str()))
                .chain(program.pointer.as_ref().map(|_| "run"))
            {
                ensure!(identifier(name), "invalid cached operation");
                println!(
                    "// {name}.{ext}\n{}",
                    fs::read_to_string(cache.join(format!("{name}.{ext}")))?
                );
            }
        } else {
            ensure!(
                extra.is_empty(),
                "use hushc inspect PROJECT [--assembly|--ir|--graph|--graphics|--gpu-schema]"
            );
            println!("{manifest}");
        }
        return Ok(());
    }
    let bridge = extra.first().is_some_and(|s| s == "--bridge");
    let rest = &extra[usize::from(bridge)..];
    let output = if action == "export" {
        let [name] = rest else {
            bail!("use hushc export PROJECT FILENAME")
        };
        ensure!(
            name.len() <= 128
                && name
                    .as_bytes()
                    .first()
                    .is_some_and(u8::is_ascii_alphanumeric)
                && name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-".contains(&c)),
            "use a plain output filename"
        );
        Some(root.join("build").join(name))
    } else {
        None
    };
    ensure!(
        if action == "run" {
            rest.is_empty() || (matches!(rest.len(), 2..=4) && rest[0] == "--")
        } else {
            action == "export" || rest.is_empty()
        },
        "{usage}"
    );
    let native = action != "emit";
    ensure!(
        !bridge || model.is_none(),
        "cannot mix --model and --bridge"
    );
    let target = target::Target::select(
        arch.as_deref()
            .unwrap_or(if native { "host" } else { "arm64" }),
        native,
    )?;
    let marker = cache.join("cli-model");
    let offline = !bridge && model.is_none() && marker.is_file();
    let changed_model = model
        .as_ref()
        .is_some_and(|name| fs::read_to_string(&marker).ok().as_ref() != Some(name));
    let mut compiler = Compiler {
        tracking: None,
        application: None,
        properties: Default::default(),
        evolution: Default::default(),
        inputs: Default::default(),
        verification: Default::default(),
        target,
        optimize,
        file,
        offline,
        bridge: bridge || model.is_some() || offline,
        model,
        native,
        fresh: action == "rebuild" || changed_model,
        cache,
        toolchain: if native {
            target.version()?
        } else {
            String::new()
        },
    };
    let path = compiler.build(&root)?;
    if let Some(name) = &compiler.model {
        save(&marker, name.as_bytes())?;
    }
    compiler.event(format!(
        "{} {}",
        if native { "Verified" } else { "Emitted only" },
        path.display()
    ));
    if let Some(output) = output {
        compiler.event(native::command(
            Command::new(&path).arg("--out").arg(output).arg("[]"),
        )?);
    } else if action == "run" {
        let mut cmd = Command::new(&path);
        if compiler.application.is_some() && rest.is_empty() && bridge {
            compiler.event(format!("Run {} --live in a terminal", path.display()));
            return Ok(());
        }
        match rest {
            [] if compiler.application.is_some() => {
                cmd.arg("--live");
            }
            [] => {
                cmd.args(["run", "[]"]);
            }
            [_, values] if compiler.application.is_none() => {
                cmd.args(["run", values]);
            }
            _ => {
                cmd.args(&rest[1..]);
            }
        }
        if compiler.tracking.is_some() {
            let result = native::command(&mut cmd)?;
            if let [name, values] = cmd.get_args().collect::<Vec<_>>().as_slice()
                && *name == "run"
                && let Err(error) = compiler.record_workload(values.to_str().unwrap(), &result)
            {
                compiler.event(format!("Workload sample skipped: {error}"));
            }
            if bridge {
                compiler.event(result)
            } else {
                print!("{result}")
            }
        } else if bridge {
            compiler.event(native::command(&mut cmd)?)
        } else {
            std::process::exit(cmd.status()?.code().unwrap_or(1))
        }
    }
    Ok(())
}

fn probes(probes: &str) -> Result<String> {
    let mut checks = String::new();
    for (i, line) in probes.lines().filter(|s| !s.trim().is_empty()).enumerate() {
        let (args, pair) = line
            .split_once(" at ")
            .context("expected [input] at offset gives byte")?;
        let args: Vec<serde_json::Number> = serde_json::from_str(args)?;
        let (offset, value) = pair.split_once(" gives ").context("missing probe result")?;
        ensure!(i < 32 && args.len() <= 16384, "excess probes");
        checks += &format!(
            "probe {} {} {}\n",
            serde_json::to_string(&args)?,
            offset.trim().parse::<usize>()?,
            value.trim().parse::<u8>()?
        );
    }
    Ok(checks)
}

#[test]
fn concurrent_cache_creation_still_rejects_non_directories() {
    let root = tempfile::tempdir().unwrap();
    let path = root.path().join("objects");
    let start = std::sync::Barrier::new(8);
    std::thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                start.wait();
                assert_eq!(directory(&path).unwrap(), path);
            });
        }
    });
    let other = root.path().join("other");
    fs::write(&other, "").unwrap();
    assert!(directory(&other).is_err());
    #[cfg(unix)]
    {
        let link = root.path().join("link");
        std::os::unix::fs::symlink(&path, &link).unwrap();
        assert!(directory(&link).is_err());
    }
}
