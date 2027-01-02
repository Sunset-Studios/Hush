//! Trusted catalog operations and independently verified discovered hooks.
use super::*;
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    process::Command,
    sync::LazyLock,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Package {
    package: String,
    header: String,
    archives: Vec<String>,
    operations: Vec<Operation>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Operation {
    id: String,
    doc: String,
    command: Option<String>,
    default: Option<String>,
    #[serde(default)]
    implicit: bool,
    hooks: BTreeMap<String, Hook>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Hook {
    #[serde(default)]
    locals: BTreeMap<String, String>,
    steps: Vec<Step>,
    #[serde(default)]
    cleanup: Vec<Step>,
    #[serde(default)]
    failure: Vec<Step>,
}
#[derive(Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Step {
    Require {
        require: String,
    },
    Set {
        set: String,
        value: String,
    },
    Call {
        call: String,
        docs: Option<String>,
        #[serde(default)]
        args: Value,
        expect: Option<String>,
        out: Option<String>,
    },
}
static CATALOG: LazyLock<Vec<Package>> = LazyLock::new(|| {
    serde_json::from_str(include_str!("../../libraries/catalog.json"))
        .expect("invalid embedded library catalog")
});
fn operations() -> impl Iterator<Item = &'static Operation> {
    CATALOG.iter().flat_map(|p| &p.operations)
}
pub(super) fn prompt() -> String {
    let lines = operations()
        .map(|op| format!("- {:?} {}", op.id, op.doc))
        .collect::<Vec<_>>();
    include_str!("../../prompts/bindings.md").replace("{{operations}}", &lines.join("\n"))
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Selection {
    operations: Vec<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Lock {
    pub fingerprint: String,
    pub selection: Selection,
}

impl Selection {
    pub(super) fn validate(&self, plan: &canvas::Plan) -> Result<()> {
        let unique: BTreeSet<_> = self.operations.iter().collect();
        ensure!(
            !unique.is_empty() && unique.len() == self.operations.len(),
            "expected unique supported native operations"
        );
        for id in unique {
            let op = operations()
                .find(|op| op.id == *id)
                .context("unsupported native operation")?;
            if let Some(command) = &op.command {
                ensure!(
                    !plan.has_action(command),
                    "application action shadows native command {command}"
                );
            }
        }
        Ok(())
    }
}

fn selected(lock: Option<&Lock>, op: &Operation) -> bool {
    lock.map_or(op.implicit, |l| l.selection.operations.contains(&op.id))
}

pub(super) fn emit(
    lock: Option<&Lock>,
    discovery: Option<&discovery::Lock>,
    foreign: &[foreign::Lock],
) -> Result<String> {
    let mut commands = String::new();
    let mut ids = vec![];
    for op in operations().filter(|op| selected(lock, op)) {
        ids.push(&op.id);
        if let (Some(name), Some(path)) = (&op.command, &op.default) {
            commands += &format!("{name:?} => self.{name}(path.unwrap_or({path:?})),\n");
        }
    }
    if let Some(d) = discovery {
        ids.push(&d.operation);
        commands += r#""export" => self.encode(c"export", path.ok_or("export requires a path")?),"#;
    }
    ids.extend(foreign.iter().map(|f| &f.name));
    Ok(include_str!("bindings.rs.in")
        .replace(
            "/* capabilities */",
            &format!("{:?}", serde_json::to_string(&ids)?),
        )
        .replace("/* commands */", &commands))
}

// Resolve named arguments in declaration order after the C preprocessor expands
// export macros. Unnamed parameters use positional arguments checked by cc.
fn arguments(header: &str, symbol: &str, args: &Value) -> Result<String> {
    let string = |arg: &Value| {
        arg.as_str()
            .map(str::to_owned)
            .context("expected argument expression")
    };
    match args {
        Value::Null => Ok(String::new()),
        Value::Array(items) => Ok(items
            .iter()
            .map(string)
            .collect::<Result<Vec<_>>>()?
            .join(", ")),
        Value::Object(named) => {
            for (offset, _) in header.match_indices(symbol) {
                if header[..offset].ends_with(|c: char| c.is_alphanumeric() || c == '_') {
                    continue;
                }
                let rest = header[offset + symbol.len()..].trim_start();
                let rest = rest.strip_prefix(')').unwrap_or(rest).trim_start();
                let Some(params) = rest.strip_prefix('(') else {
                    continue;
                };
                let (params, _) = params.split_once(')').context("incomplete declaration")?;
                let mut ordered = vec![];
                for param in params.split(',') {
                    let name = param
                        .trim_end()
                        .rsplit(|c: char| !c.is_alphanumeric() && c != '_')
                        .next()
                        .unwrap();
                    ordered.push(string(
                        named
                            .get(name)
                            .with_context(|| format!("{symbol}: unmapped parameter {param}"))?,
                    )?);
                }
                ensure!(named.len() == ordered.len(), "{symbol}: extra argument");
                return Ok(ordered.join(", "));
            }
            anyhow::bail!("missing declaration for {symbol}")
        }
        _ => anyhow::bail!("invalid arguments for {symbol}"),
    }
}

// Doxygen descriptions can identify arguments even when the public
// declaration uses abbreviated parameter names. Never emit comment text.
fn documented(symbol: &str, source: &str, args: &Value) -> Result<Value> {
    let mut named = args
        .as_object()
        .context("documentation requires named arguments")?
        .clone();
    let comment = source
        .split("/**")
        .filter_map(|part| part.split_once("*/"))
        .find(|(_, decl)| {
            decl.split(';')
                .next()
                .unwrap_or_default()
                .split_once('(')
                .is_some_and(|(prefix, _)| prefix.split_whitespace().last() == Some(symbol))
        })
        .map(|(doc, _)| doc)
        .with_context(|| format!("missing documentation for {symbol}"))?;
    for key in args.as_object().unwrap().keys() {
        if let Some(prefix) = key.strip_prefix("doc:") {
            let mut matches = comment.lines().filter_map(|line| {
                let line = line.trim_start_matches([' ', '*', '\t']);
                let rest = line
                    .strip_prefix("\\param ")
                    .or_else(|| line.strip_prefix("@param "))?;
                let (name, text) = rest.trim().split_once(char::is_whitespace)?;
                text.trim_start().starts_with(prefix).then_some(name)
            });
            let name = matches
                .next()
                .with_context(|| format!("{symbol}: no parameter matching {prefix}"))?;
            let expr = named.remove(key).unwrap();
            ensure!(
                matches.next().is_none() && named.insert(name.into(), expr).is_none(),
                "{symbol}: ambiguous parameter {prefix}"
            );
        }
    }
    Ok(Value::Object(named))
}

impl Step {
    fn render(&self, header: &str, include: &Path, hook: &str) -> Result<String> {
        Ok(match self {
            Step::Require { require } => format!("if (!({require})) goto done_{hook};"),
            Step::Set { set, value } => format!("{set} = {value};"),
            Step::Call {
                call,
                docs,
                args,
                expect,
                out,
            } => {
                let mapped;
                let args = if let Some(file) = docs {
                    mapped = documented(call, &fs::read_to_string(include.join(file))?, args)?;
                    &mapped
                } else {
                    args
                };
                let expr = format!("{call}({})", arguments(header, call, args)?);
                match (expect, out) {
                    (Some(ok), None) => format!("if ({expr} != {ok}) goto done_{hook};"),
                    (None, Some(target)) => format!("{target} = {expr};"),
                    (None, None) => format!("{expr};"),
                    _ => anyhow::bail!("ambiguous result for {call}"),
                }
            }
        })
    }
}
impl Hook {
    fn render(&self, name: &str, header: &str, include: &Path) -> Result<String> {
        let mut code = format!("if (!strcmp(hook, \"{name}\")) {{\n  int status = -1;\n");
        for (var, ty) in &self.locals {
            code += &format!("  {ty} {var} = {{0}};\n");
        }
        for step in &self.steps {
            code += &format!("  {}\n", step.render(header, include, name)?);
        }
        code += &format!("  status = 0;\ndone_{name}:\n");
        for step in &self.failure {
            code += &format!("  if (status) {}\n", step.render(header, include, name)?);
        }
        for step in &self.cleanup {
            code += &format!("  {}\n", step.render(header, include, name)?);
        }
        Ok(code + "  return status;\n}\n")
    }
}

impl Plan {
    pub fn generate(&self, dir: &Path) -> Result<Vec<String>> {
        let mut cc = Command::new("cc");
        cc.current_dir(dir).args([
            "-std=gnu11",
            "-O2",
            "-Werror=implicit-function-declaration",
            "-Werror=incompatible-pointer-types",
            "-Werror=int-conversion",
        ]);
        let mut includes = String::from("#include <string.h>\n#include <stdint.h>\n");
        let mut link = vec!["native.o".into()];
        if let Some(pipeline) = &self.plan.particles {
            ensure!(
                cfg!(target_os = "macos"),
                "stateful GPU compute requires Metal on macOS"
            );
            let mut shader = pipeline.force_source()?;
            let mut schedule = String::new();
            let mut kick = "";
            if let Some(graph) = &pipeline.graph {
                let plan = graph.lower(
                    self.plan.width,
                    self.plan.height,
                    pipeline.buffers.position_velocity.elements,
                )?;
                shader += &plan.shader;
                for (slot, stage) in plan.stages.iter().enumerate() {
                    let mask = stage.reads.iter().fold(1u32 << slot, |v, n| v | (1 << n));
                    let dispatches = stage
                        .dispatches
                        .iter()
                        .map(u32::to_string)
                        .collect::<Vec<_>>()
                        .join(",");
                    let indirect = (0..stage.dispatches.len())
                        .map(|phase| {
                            stage.indirect.get(&phase).map_or_else(
                                || "{0,0}".into(),
                                |a| format!("{{{},{}}}", a.buffer + 1, a.offset),
                            )
                        })
                        .collect::<Vec<_>>()
                        .join(",");
                    let (initial, max) = match &graph.passes[slot] {
                        crate::ir::gpu::Pass::Links {
                            degree,
                            initial_degree,
                            ..
                        } => (initial_degree.unwrap_or(*degree), *degree),
                        _ => (0, 0),
                    };
                    let (initial_rows, max_rows, stride) = match &graph.passes[slot] {
                        crate::ir::gpu::Pass::Records {
                            initial_capacity, ..
                        } => (
                            initial_capacity.unwrap_or(stage.elements),
                            stage.elements,
                            stage.fields.len() + 1,
                        ),
                        _ => (0, 0, 0),
                    };
                    schedule += &format!(
                        "{{{},{mask},{},{{{dispatches}}},{{{indirect}}},{},{initial},{max},{initial_rows},{max_rows},{stride}}},",
                        stage.storage,
                        stage.dispatches.len(),
                        stage.format.persistent()
                    );
                }
                kick = if pipeline.host_lowering().is_some() {
                    "kicked=fma(acceleration[i],float2(1.f/3600.f),kicked);"
                } else {
                    "kicked+=acceleration[i]/3600.f;"
                };
            }
            let mut traversal = String::new();
            if let Some(programs) = &pipeline.traversals {
                programs.validate()?;
                for (layout, batches) in [(3, &programs.compact), (4, &programs.wide)] {
                    traversal += &format!("#if LAYOUT=={layout}\n");
                    for batch in batches {
                        traversal += "{ uint active; do { active=0;\n";
                        for cell in batch {
                            traversal += &format!("{{ constexpr uint k={cell};\n");
                            traversal += include_str!("cursor.metal");
                            traversal += "}\n";
                        }
                        traversal += "if(visits>512){atomic_store_explicit(stats+1,1,memory_order_relaxed);return;} }while(active); }\n";
                    }
                    traversal += "mate[i]=best; return;\n#endif\n";
                }
            }
            let spatial = pipeline
                .traversals
                .as_ref()
                .and_then(|p| p.spatial.as_ref());
            let metal = include_str!("particles.mm")
                .replace(
                    "/* tile width */",
                    &spatial.map_or(1, |s| s.tile_width).to_string(),
                )
                .replace(
                    "/* tile height */",
                    &spatial.map_or(1, |s| s.tile_height).to_string(),
                )
                .replace(
                    "/* tile order */",
                    if spatial.is_some_and(|s| s.column_major) {
                        "1"
                    } else {
                        "0"
                    },
                )
                .replace(
                    "/* prepare width */",
                    &spatial.map_or(128, |s| s.prepare_width).to_string(),
                )
                .replace(
                    "/* host physics */",
                    if pipeline.host_lowering().is_some() {
                        "true"
                    } else {
                        "false"
                    },
                )
                .replace("/* candidate loops */", &traversal)
                .replace(
                    "/* maximum layout */",
                    if spatial.is_some() {
                        "7"
                    } else if pipeline.traversals.is_some() {
                        "4"
                    } else {
                        "2"
                    },
                )
                .replace("/* cursor */", include_str!("cursor.metal"))
                .replace("/* force kernels */", &shader)
                .replace(
                    "/* pair flag */",
                    if pipeline.kernels.iter().any(|k| k.from.is_some()) {
                        "1"
                    } else {
                        "0"
                    },
                )
                .replace("/* graph schedule */", &schedule)
                .replace("/* graph kick */", kick);
            std::fs::write(dir.join("particles.mm"), metal)?;
            crate::native::command(Command::new("clang++").current_dir(dir).args([
                "-std=c++17",
                "-O2",
                "-fobjc-arc",
                "-c",
                "particles.mm",
                "-o",
                "particles.o",
            ]))?;
            link.extend(
                [
                    "particles.o",
                    "-lc++",
                    "-framework",
                    "Foundation",
                    "-framework",
                    "Metal",
                ]
                .map(String::from),
            );
        }
        let mut notices = String::new();
        let mut hooks = BTreeMap::new();
        for p in CATALOG.iter() {
            let used: Vec<_> = p
                .operations
                .iter()
                .filter(|op| selected(self.bindings.as_ref(), op))
                .collect();
            if !used.is_empty() {
                let sdk = packages::sdk(&p.package)?;
                for op in used {
                    for (name, hook) in &op.hooks {
                        ensure!(
                            hooks.insert(name, (hook, sdk.join("include"))).is_none(),
                            "duplicate hook {name}"
                        );
                    }
                }
                packages::link(&sdk, &p.archives, &mut link, &mut notices)?;
                cc.arg("-I").arg(sdk.join("include"));
                includes += &format!("#include <{}>\n", p.header);
            }
        }
        if let Some(d) = &self.discovery {
            d.link(dir, &mut notices, &mut link)?;
            includes +=
                "extern int hush_export(unsigned char *,int,int,unsigned char *,size_t *);\n";
        }
        if self.foreign.is_empty() {
            includes += "int hush_foreign(const char *name,size_t argc,const char *const *argv){return 1;}\n";
        } else {
            foreign::link(&self.foreign, dir, &mut link, &mut notices)?;
        }
        if let Some(b) = &self.batch {
            b.link(dir, &mut link, &mut notices)?;
        }
        fs::write(dir.join("notices.txt"), notices)?;
        fs::write(dir.join("headers.c"), &includes)?;
        let headers = Command::new("cc")
            .current_dir(dir)
            .args(cc.get_args())
            .args(["-E", "-P", "headers.c"])
            .output()?;
        ensure!(
            headers.status.success(),
            "preprocessing headers: {}",
            String::from_utf8_lossy(&headers.stderr)
        );
        let header = String::from_utf8_lossy(&headers.stdout);
        let mut code = includes
            + "typedef struct { void *handle; const char *path; unsigned char *pixels, *data; size_t len; int32_t width, height, key; } Context;\nint hush_invoke(const char *hook, Context *ctx) {\n";
        if self.discovery.is_some() {
            code += "if (!strcmp(hook, \"export\")) return hush_export(ctx->pixels,ctx->width,ctx->height,ctx->data,&ctx->len);\n";
        }
        for (name, (hook, include)) in hooks {
            code += &hook.render(name, &header, &include)?;
        }
        code += "return -2;\n}\n";
        fs::write(dir.join("native.c"), code)?;
        let result = cc.args(["-c", "native.c", "-o", "native.o"]).output()?;
        ensure!(
            result.status.success(),
            "compiling native calls: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        Ok(link)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn named_calls_follow_header_order() -> Result<()> {
        let args = serde_json::json!({"width":"W","height":"H"});
        let doc =
            "/** @param y height in pixels\n * @param x width in pixels */ int area(int x,int y);";
        let resolved = documented(
            "area",
            doc,
            &serde_json::json!({"doc:width":"W","doc:height":"H"}),
        )?;
        assert_eq!(
            arguments("int area(int x, int y);", "area", &resolved)?,
            "W, H"
        );
        assert!(documented("area", doc, &serde_json::json!({"doc:depth":"D"})).is_err());
        assert_eq!(
            arguments("int ( area)(int height, int width);", "area", &args)?,
            "H, W"
        );
        assert_eq!(
            arguments("int area(int width, int height);", "area", &args)?,
            "W, H"
        );
        assert!(arguments("int area(int depth);", "area", &args).is_err());
        assert!(arguments("int subarea(int width, int height);", "area", &args).is_err());
        Ok(())
    }
}
