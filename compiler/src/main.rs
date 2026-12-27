mod arm64;
mod native;
mod spec;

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

const ANALYZE: &str = include_str!("../prompts/analyze.md");
const GENERATE: &str = include_str!("../prompts/generate.md");
const REPAIR: &str = include_str!("../prompts/repair.md");

#[derive(Serialize, Deserialize)]
struct Assembly {
    instructions: Vec<String>,
}

struct Compiler {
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
    if !path.exists() {
        fs::create_dir(path)?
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
    fn event(&self, label: impl AsRef<str>) {
        if self.bridge {
            println!("{}", json!({"event":"progress","label":label.as_ref()}));
        } else {
            eprintln!("{}", label.as_ref())
        }
    }

    fn request(&self, system: &str, input: Value) -> Result<String> {
        println!("{}", json!({"event":"model","system":system,"input":input}));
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

    fn analyze(&self, root: &Path) -> Result<Program> {
        let docs = spec::documents(root)?;
        let key = hash((&docs, ANALYZE, self.bridge, env!("CARGO_PKG_VERSION")))?;
        let manifest = self.cache.join("manifest.json");
        let previous: Option<Program> = read_json(&manifest)?;
        let mut program = if !self.fresh
            && fs::read_to_string(self.cache.join("input")).ok().as_ref() == Some(&key)
            && let Some(cached) = previous
        {
            self.event("Reusing manifest");
            cached
        } else {
            self.event(format!("Analyzing {} documents", docs.len()));
            let mut p: Program = if self.bridge {
                serde_json::from_str(
                    &self.request(ANALYZE, json!({"documents":docs,"previous":previous}))?,
                )
                .context("invalid model manifest")?
            } else {
                spec::offline(&docs)?
            };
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

    fn object(&self, dir: &Path, id: &str, text: &str) -> Result<()> {
        let home = PathBuf::from(env::var_os("HOME").context("missing HOME")?);
        let objects = directory(&home.join(".hushc-objects"))?;
        let object = objects.join(hash((&self.toolchain, text))?);
        let path = dir.join(format!("{id}.o"));
        if !self.fresh && object.is_file() {
            fs::copy(&object, path)?;
        } else {
            native::assemble(dir, id)?;
            save(&object, &fs::read(path)?)?;
        }
        Ok(())
    }

    fn operation(
        &self,
        op: &Operation,
        invariants: &[String],
        dir: &Path,
        tests: &str,
    ) -> Result<()> {
        let id = op.id.as_str();
        let contract = json!({"id":id,"description":op.description,"invariants":invariants});
        let key = hash((&contract, GENERATE, self.bridge, env!("CARGO_PKG_VERSION")))?;
        let cache = self.cache.join(format!("{key}.json"));
        let mut cached: Option<Assembly> = if self.fresh { None } else { read_json(&cache)? };
        let mut failure = Value::Null;
        for attempt in 0..=3 {
            let response = if let Some(assembly) = cached.take() {
                self.event(format!("Reusing {id}"));
                serde_json::to_string(&assembly)?
            } else if self.bridge {
                self.event(format!("Generating {id} (attempt {})", attempt + 1));
                let prompt = if attempt == 0 {
                    GENERATE.into()
                } else {
                    format!("{GENERATE}\n{REPAIR}")
                };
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
                let body: Assembly = serde_json::from_str(&response)?;
                let text = arm64::emit(id, &body.instructions)?;
                fs::write(dir.join(format!("{id}.s")), &text)?;
                if self.native {
                    self.object(dir, id, &text)?;
                    native::link(dir, &[id])?;
                    native::check(dir, tests)?;
                }
                Ok(())
            })();
            match result {
                Ok(()) => {
                    save(&cache, response.as_bytes())?;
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

    fn build(&self, root: &Path) -> Result<PathBuf> {
        let lock = fs::OpenOptions::new()
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.cache.join("lock"))?;
        lock.try_lock().context("another hushc build is running")?;
        let program = self.analyze(root)?;
        let output = directory(&root.join("build"))?;
        let stage = tempfile::tempdir_in(&output)?;
        let dir = stage.path();
        let mut names = vec![];
        let mut cases = String::new();
        for op in &program.operations {
            let tests = spec::cases(op);
            self.operation(op, &program.invariants, dir, &tests)?;
            names.push(op.id.as_str());
            cases += &tests;
        }
        let path = output.join(&program.name);
        if self.native {
            self.event(format!(
                "Linking and checking {} cases",
                cases.lines().count()
            ));
            native::link(dir, &names)?;
            native::check(dir, &cases)?;
        } else {
            fs::write(dir.join("main.rs"), native::runtime(&names))?;
            fs::write(dir.join("cases"), cases)?;
        }
        for name in names {
            let file = format!("{name}.s");
            fs::rename(dir.join(&file), self.cache.join(file))?;
        }
        for file in ["main.rs", "cases"] {
            fs::rename(dir.join(file), self.cache.join(file))?;
        }
        let json = serde_json::to_vec_pretty(&program)?;
        let history = directory(&self.cache.join("history"))?;
        save(&history.join(format!("{}.json", hash(&program)?)), &json)?;
        save(&self.cache.join("manifest.json"), &json)?;
        fs::rename(self.cache.join("pending"), self.cache.join("input"))?;
        if self.native {
            fs::rename(dir.join("candidate"), &path)?;
            Ok(path)
        } else {
            Ok(self.cache.clone())
        }
    }
}

fn main() -> Result<()> {
    let args: Vec<_> = env::args().skip(1).collect();
    let usage = "hushc <build|emit|test|run|inspect|rebuild> PROJECT [--bridge] [-- OP LEFT RIGHT]";
    let [action, project, extra @ ..] = args.as_slice() else {
        bail!("{usage}")
    };
    let root = Path::new(project).canonicalize()?;
    let cache = directory(&root.join(".hush"))?;
    if action == "inspect" {
        println!("{}", fs::read_to_string(cache.join("manifest.json"))?);
        return Ok(());
    }
    ensure!(
        matches!(
            action.as_str(),
            "build" | "emit" | "test" | "run" | "rebuild"
        ),
        "{usage}"
    );
    let bridge = extra.first().is_some_and(|s| s == "--bridge");
    let rest = &extra[usize::from(bridge)..];
    ensure!(
        if action == "run" {
            rest.len() == 4 && rest[0] == "--"
        } else {
            rest.is_empty()
        },
        "{usage}"
    );
    let native = action != "emit";
    let compiler = Compiler {
        bridge,
        native,
        fresh: action == "rebuild",
        cache,
        toolchain: if native {
            native::version()?
        } else {
            String::new()
        },
    };
    let path = compiler.build(&root)?;
    compiler.event(format!(
        "{} {}",
        if native { "Verified" } else { "Emitted only" },
        path.display()
    ));
    if action == "run" {
        let mut cmd = Command::new(path);
        cmd.args(&rest[1..]);
        if bridge {
            compiler.event(native::command(&mut cmd)?)
        } else {
            std::process::exit(cmd.status()?.code().unwrap_or(1))
        }
    }
    Ok(())
}
