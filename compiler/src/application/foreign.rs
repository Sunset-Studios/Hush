//! Plan call chains using only public declarations from host-approved packages.
//! Neither Markdown nor model output is allowed to choose native source code.
use super::*;
use crate::{identifier, native};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    process::{Command, Stdio},
    time::Duration,
};
use wait_timeout::ChildExt;
mod abi;
pub(crate) mod batch;
mod emit;
mod layout;
use crate::ir::{Foreign, Width, foreign::Scope};
const RUNTIME: &str = include_str!("foreign/runtime.c.in");

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Package {
    base: String,
    files: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    defines: Vec<String>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Workflow {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    memory: Option<layout::Selection>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kernel: Option<crate::ir::foreign::Transform>,
    calls: Vec<String>,
    cleanup: Vec<String>,
    success: i32,
    callback_return: i32,
}

impl Workflow {
    /// A repair can move an earlier release back into the call list while
    /// correcting another one. Keep only explicit model selections, and only
    /// when both proposals still describe the same sequence of value producers.
    fn reconcile_releases(&mut self, previous: &Self) {
        let releases: BTreeSet<_> = self.cleanup.iter().chain(&previous.cleanup).collect();
        let values = |plan: &Self| {
            plan.calls
                .iter()
                .filter(|s| !releases.contains(s))
                .cloned()
                .collect::<Vec<_>>()
        };
        if values(self) != values(previous) {
            return;
        }
        for symbol in &previous.cleanup {
            if self.calls.contains(symbol) && !self.cleanup.contains(symbol) {
                self.cleanup.push(symbol.clone());
            }
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Lock {
    pub(super) name: String,
    fingerprint: String,
    package: String,
    workflow: Workflow,
    convention: [i32; 2],
    #[serde(skip)]
    pub(super) import: Option<crate::ir::Foreign>,
    #[serde(skip)]
    scope: Scope,
    #[serde(skip)]
    declarations: BTreeMap<String, crate::ir::Prototype>,
    #[serde(skip)]
    package_hash: String,
    #[serde(skip)]
    sdk: PathBuf,
    #[serde(skip)]
    header: String,
    #[serde(skip)]
    code: String,
    #[serde(skip)]
    examples: Vec<Example>,
}

impl Package {
    fn prepare(&self) -> Result<(PathBuf, &str)> {
        ensure!(
            self.base.starts_with("https://") && self.base.ends_with('/'),
            "expected HTTPS package base"
        );
        let mut args = vec!["sources", &self.base];
        let mut header = None;
        for (file, digest) in &self.files {
            ensure!(
                file.starts_with(|c: char| c.is_ascii_alphanumeric())
                    && file
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b)),
                "invalid package filename"
            );
            ensure!(
                digest.len() == 64 && digest.bytes().all(|b| b.is_ascii_hexdigit()),
                "invalid package SHA-256"
            );
            if file.ends_with(".h") {
                ensure!(
                    header.replace(file.as_str()).is_none(),
                    "use one public header per package"
                );
            }
            args.extend([file.as_str(), digest.as_str()]);
        }
        let header = header.context("no public header")?;
        if !self.defines.is_empty() {
            ensure!(
                self.files.len() == 1 && self.defines.iter().all(|d| abi::ident(d)),
                "expected a single header with build defines"
            );
            let url = format!("{}{header}", self.base);
            let flags = self
                .defines
                .iter()
                .map(|s| format!("-D{s}"))
                .collect::<Vec<_>>();
            let mut args = vec!["single", &url, &self.files[header], header];
            args.extend(flags.iter().map(String::as_str));
            return Ok((packages::prepare(&hash(self)?, &args)?, header));
        }
        ensure!(self.files.keys().any(|f| f.ends_with(".c")), "no C source");
        Ok((packages::prepare(&hash(self)?, &args)?, header))
    }
}

#[derive(Clone, Serialize, Deserialize, PartialEq)]
pub struct Example {
    pub args: Vec<String>,
    pub expected: Option<Value>,
}
impl Example {
    fn parse(line: &str) -> Result<Self> {
        let (input, expected) = line
            .split_once(" => ")
            .context("use - [arguments] => JSON or error")?;
        let args: Vec<String> = serde_json::from_str(input)?;
        ensure!(
            args.len() <= 16 && args.iter().all(|s| s.len() <= 4096 && !s.contains('\0')),
            "invalid example arguments"
        );
        Ok(Self {
            args,
            expected: if expected == "error" {
                None
            } else {
                Some(serde_json::from_str(expected)?)
            },
        })
    }
    pub fn run(&self, dir: &Path, name: &str, linked: bool) -> Result<()> {
        let path = dir.join("foreign-output");
        let mut command = Command::new(dir.join(if linked { "candidate" } else { "probe" }));
        if linked {
            command.arg("--call");
        }
        let mut child = command
            .current_dir(dir)
            .arg(name)
            .args(&self.args)
            .env_clear()
            .stdin(Stdio::null())
            .stdout(fs::File::create(&path)?)
            .stderr(Stdio::null())
            .spawn()?;
        let Some(status) = child.wait_timeout(Duration::from_secs(3))? else {
            child.kill()?;
            child.wait()?;
            anyhow::bail!("native probe timed out");
        };
        if let Some(expected) = &self.expected {
            ensure!(
                status.success(),
                "native call failed on a required success case"
            );
            ensure!(fs::metadata(&path)?.len() <= 65540, "oversized output");
            let result: Value =
                serde_json::from_slice(&fs::read(path)?).context("expected JSON result")?;
            ensure!(
                result == *expected || (result.is_number() && result.as_f64() == expected.as_f64()),
                "native output disagrees with a private example"
            );
        } else {
            ensure!(
                status.code() == Some(if linked { 1 } else { 2 }) && fs::metadata(path)?.len() == 0,
                "expected clean input rejection"
            );
        }
        Ok(())
    }
}

fn source(locks: &[Lock]) -> String {
    let mut code = String::from(RUNTIME);
    let mut headers = BTreeSet::new();
    for lock in locks {
        if headers.insert(&lock.sdk) {
            code += &format!("#include \"{}\"\n", lock.header);
        }
        code += &lock.code;
    }
    code += "int hush_foreign(const char *name,size_t argc,const char *const *argv){\n";
    for lock in locks {
        code += &format!(
            "if(!strcmp(name,\"{0}\")) return run_{0}(argc,argv);\n",
            lock.name
        );
    }
    code += "return 1;\n}\n";
    code
}
fn build(dir: &Path, locks: &[Lock], probe: bool) -> Result<()> {
    let mut paths = BTreeMap::new();
    for lock in locks {
        ensure!(
            paths
                .insert(&lock.header, &lock.sdk)
                .is_none_or(|sdk| sdk == &lock.sdk),
            "conflicting package header {}",
            lock.header
        );
    }
    let mut code = source(locks);
    let mut cc = Command::new("cc");
    cc.current_dir(dir).args(["-std=c11", "-O2", "-Werror"]);
    for lock in locks {
        cc.arg("-I").arg(lock.sdk.join("include"));
    }
    cc.arg("foreign.c");
    if probe {
        code += "int main(int argc,char **argv){return hush_foreign(argv[1],argc-2,(const char *const *)(argv+2));}\n";
        for lock in locks {
            if let Some(k) = &lock.scope.kernel {
                let path = format!("kernel_{}.s", lock.name);
                let asm = crate::target::Target::select("host", true)?.unit(
                    &k.code(&lock.name)?,
                    true,
                    &lock.name,
                )?;
                fs::write(dir.join(&path), asm)?;
                cc.arg(path);
            }
        }
        for lock in locks {
            cc.arg(lock.sdk.join("lib/libdependency.a"));
        }
        cc.args(["-lm", "-o", "probe"]);
    } else {
        cc.args(["-c", "-o", "foreign.o"]);
    }
    fs::write(dir.join("foreign.c"), code)?;
    native::command(&mut cc)?;
    Ok(())
}

pub(super) fn link(
    locks: &[Lock],
    dir: &Path,
    args: &mut Vec<String>,
    notices: &mut String,
) -> Result<()> {
    build(dir, locks, false)?;
    args.push("foreign.o".into());
    let mut seen = BTreeSet::new();
    for lock in locks {
        if seen.insert(&lock.sdk) {
            packages::link(&lock.sdk, &["dependency".into()], args, notices)?;
        }
    }
    Ok(())
}

impl Compiler {
    pub(super) fn foreign(&mut self, text: &str, previous: &[Lock]) -> Result<Vec<Lock>> {
        let inventory = std::env::var_os("HUSHC_SOURCES")
            .map(PathBuf::from)
            .context("set HUSHC_SOURCES to a trusted package inventory outside the project")?;
        ensure!(
            inventory.is_absolute(),
            "use an absolute HUSHC_SOURCES path"
        );
        let packages: BTreeMap<String, Package> =
            read_json(&inventory)?.context("missing trusted package inventory")?;
        let mut locks = vec![];
        let mut names = BTreeSet::new();
        let sections = text
            .trim()
            .strip_prefix("## ")
            .context("start Foreign.md with ## command")?
            .split("\n## ");
        for section in sections {
            let (name, body) = section
                .split_once('\n')
                .context("missing command request")?;
            let name = name.trim();
            ensure!(
                identifier(name) && names.insert(name) && names.len() <= 16,
                "invalid or duplicate foreign command"
            );
            let mut persistent = false;
            let mut examples = vec![];
            let mut lines = vec![];
            for line in body.lines().map(str::trim) {
                if let Some(lifetime) = line.strip_prefix("Lifetime:") {
                    ensure!(
                        !persistent && lifetime.trim() == "application",
                        "expected a single Lifetime: application directive"
                    );
                    persistent = true;
                } else if let Some(case) = line.strip_prefix("- ") {
                    examples.push(Example::parse(case)?);
                } else if !line.is_empty() {
                    lines.push(line);
                }
            }
            ensure!(
                examples.len() <= 16 && examples.iter().any(|e| e.expected.is_some()),
                "supply at least one success example for {name}"
            );
            let request = lines.join("\n");
            let mut matches = packages.iter().filter(|(id, _)| {
                request
                    .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                    .any(|word| word.eq_ignore_ascii_case(id))
            });
            let (id, package) = matches
                .next()
                .context("name a package from HUSHC_SOURCES")?;
            ensure!(matches.next().is_none(), "choose one package per operation");
            let (sdk, header) = package.prepare()?;
            let path = sdk.join("include").join(header);
            let api = abi::Api::load(&path)?;
            let docs = fs::read_to_string(&path)?;
            let mut input = format!(
                "{request}\n\n{}",
                docs.chars().take(4500).collect::<String>()
            );
            let system = if let Some(choices) = api.memory_choices() {
                input += &format!("\n{choices}\nRequest: {request}");
                FOREIGN_MEMORY.as_str()
            } else {
                FOREIGN
            };
            let fingerprint = hash((system, &input, package, RUNTIME))?;
            let mut cached = previous
                .iter()
                .find(|l| l.name == name && l.fingerprint == fingerprint);
            let mut prompt = input.clone();
            let mut incomplete = None;
            for attempt in 0..3 {
                let result = (|| -> Result<Lock> {
                    let mut workflow = if let Some(lock) = cached.take() {
                        self.event(format!("Rechecking {name}"));
                        lock.workflow.clone()
                    } else {
                        ensure!(
                            self.bridge && !self.offline,
                            "use Hush or --model to discover {name}"
                        );
                        self.event(format!("Discovering {name} from {id}"));
                        structured::decode::<Workflow>(
                            &self.request(system, Value::String(prompt.clone()))?,
                        )?
                    };
                    if let Some(previous) = incomplete.take() {
                        workflow.reconcile_releases(&previous);
                    }
                    let mut candidate = workflow.clone();
                    let mut last_error = None;
                    let initial = [workflow.success, workflow.callback_return];
                    // Different C APIs use opposite boolean conventions. Keep the
                    // proposed symbols fixed and test both sides of the callback.
                    let mut tried = BTreeSet::new();
                    for convention in [initial, [0, 1], [1, 0], [1, 1], [0, 0]] {
                        if !tried.insert(convention) {
                            continue;
                        }
                        [candidate.success, candidate.callback_return] = convention;
                        let mut scope = api.scope(&candidate).inspect_err(|_| {
                            incomplete = Some(workflow.clone());
                        })?;
                        if persistent {
                            scope.retain_root()?;
                        }
                        let code = scope.emit(name)?;
                        let has_callback = scope.callback.is_some();
                        let import = api.import(name, &candidate).or_else(|| {
                            scope.numeric().then(|| Foreign {
                                name: name.into(),
                                symbol: format!("hc_scope_{name}"),
                                params: vec![Width::F64; scope.inputs.len()],
                                result: Width::F64,
                            })
                        });
                        let lock = Lock {
                            header: header.into(),
                            declarations: api.declarations(&candidate, &scope),
                            import,
                            scope,
                            package_hash: hash(package)?,
                            name: name.into(),
                            package: id.clone(),
                            fingerprint: fingerprint.clone(),
                            workflow: workflow.clone(),
                            convention,
                            sdk: sdk.clone(),
                            code,
                            examples: examples.clone(),
                        };
                        let tmp = tempfile::tempdir()?;
                        build(tmp.path(), std::slice::from_ref(&lock), true)?;
                        match examples
                            .iter()
                            .try_for_each(|case| case.run(tmp.path(), name, false))
                        {
                            Ok(()) => return Ok(lock),
                            Err(err) if has_callback => last_error = Some(err),
                            Err(err) => return Err(err),
                        }
                    }
                    Err(last_error.context("no callback convention")?)
                })();
                match result {
                    Ok(lock) => {
                        self.event(format!(
                            "Verified {name} against {} private examples",
                            examples.len()
                        ));
                        locks.push(lock);
                        break;
                    }
                    Err(err) if self.bridge && !self.offline && attempt < 2 => {
                        prompt = format!(
                            "{input}\nRejected: {}. Return corrected JSON.",
                            err.to_string().chars().take(200).collect::<String>()
                        );
                    }
                    Err(err) => return Err(err.context(format!("foreign operation {name} failed"))),
                }
            }
        }
        self.inputs
            .insert("Foreign.md".into(), hash((text, &locks))?);
        Ok(locks)
    }
}

pub(super) fn imports(locks: &[Lock]) -> BTreeMap<String, crate::ir::Foreign> {
    locks
        .iter()
        .filter_map(|l| l.import.clone())
        .map(|f| (format!("hc_external_{}", f.name), f))
        .collect()
}
impl Plan {
    pub fn imports(&self) -> BTreeMap<String, crate::ir::Foreign> {
        imports(&self.foreign)
    }
    pub fn foreign_nodes(&self) -> impl Iterator<Item = ForeignNode<'_>> {
        self.foreign.iter().map(|l| ForeignNode {
            name: &l.name,
            package: &l.package,
            pin: &l.package_hash,
            declarations: &l.declarations,
            scope: &l.scope,
            definition: serde_json::json!(l),
            import: l.import.as_ref(),
            examples: &l.examples,
        })
    }
}
pub struct ForeignNode<'a> {
    pub name: &'a str,
    pub package: &'a str,
    pub pin: &'a str,
    pub scope: &'a Scope,
    pub declarations: &'a BTreeMap<String, crate::ir::Prototype>,
    pub definition: Value,
    pub import: Option<&'a crate::ir::Foreign>,
    pub examples: &'a [Example],
}
