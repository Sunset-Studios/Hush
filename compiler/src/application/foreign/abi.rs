//! Read public prototypes only from the selected header. The host C compiler
//! resolves conditional declarations, attributes, calling conventions and typedefs.
use super::*;

use crate::ir::Prototype as Function;
#[derive(Default)]
pub(super) struct Api {
    functions: BTreeMap<String, Function>,
    callbacks: BTreeMap<String, Function>,
}

fn split_name(text: &str) -> Option<(String, String)> {
    let s = text.trim();
    let at = s.rfind(|c: char| c.is_whitespace() || c == '*')? + 1;
    let name = &s[at..];
    let ty = s[..at]
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .replace(" *", "*");
    (ident(name) && !ty.is_empty()).then(|| (ty, name.into()))
}

fn ident(s: &str) -> bool {
    s.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

impl Api {
    pub(super) fn load(path: &Path) -> Result<Self> {
        let text = native::command(
            Command::new("cc")
                .args(["-E", "-x", "c", "-D__attribute__(x)="])
                .arg(path),
        )?;
        let mut local = false;
        let mut public = String::new();
        for line in text.lines() {
            if line.starts_with('#') {
                local = line.split('"').nth(1).is_some_and(|p| Path::new(p) == path);
            } else if local {
                public.push_str(line);
                public.push(' ');
            }
        }
        Self::parse(&public)
    }
    fn parse(text: &str) -> Result<Self> {
        let mut api = Self::default();
        let mut aliases = BTreeMap::<String, String>::new();
        for decl in text.split(';') {
            let decl = decl.trim().trim_start_matches("extern ");
            if let Some((ty, name)) = decl.strip_prefix("typedef ").and_then(split_name) {
                if matches!(ty.as_str(), "double" | "float") {
                    aliases.insert(name, ty);
                }
                continue;
            }
            let Some((prefix, params)) = decl.strip_suffix(')').and_then(|d| d.split_once('('))
            else {
                continue;
            };
            let (table, result, name, params) = if let Some(ret) = prefix.strip_prefix("typedef ") {
                let Some((name, params)) = params
                    .trim()
                    .strip_prefix('*')
                    .and_then(|p| p.split_once(')'))
                else {
                    continue;
                };
                let Some(params) = params.trim().strip_prefix('(') else {
                    continue;
                };
                if !ident(name.trim()) {
                    continue;
                }
                (
                    &mut api.callbacks,
                    ret.trim().to_string(),
                    name.trim().to_string(),
                    params,
                )
            } else {
                let Some((result, name)) = split_name(prefix) else {
                    continue;
                };
                (&mut api.functions, result, name, params)
            };
            let args = if params.trim() == "void" {
                vec![]
            } else {
                let Some(args) = params
                    .split(',')
                    .map(split_name)
                    .collect::<Option<Vec<_>>>()
                else {
                    continue;
                };
                args
            };
            let resolve = |ty: String| aliases.get(&ty).cloned().unwrap_or(ty);
            let args = args
                .into_iter()
                .map(|(ty, arg)| (resolve(ty), arg))
                .collect();
            table.insert(
                name,
                Function {
                    result: resolve(result),
                    args,
                },
            );
        }
        ensure!(!api.functions.is_empty(), "no supported public prototypes");
        Ok(api)
    }
    // Record only actual public functions, excluding callback type names.
    pub(super) fn declarations(&self, plan: &Workflow) -> BTreeMap<String, Function> {
        plan.calls
            .iter()
            .chain(&plan.cleanup)
            .filter_map(|symbol| {
                self.functions
                    .get(symbol)
                    .map(|f| (symbol.clone(), f.clone()))
            })
            .collect()
    }
    pub(super) fn import(&self, name: &str, plan: &Workflow) -> Option<crate::ir::Foreign> {
        use crate::ir::{Foreign, Width};
        let [symbol] = plan.calls.as_slice() else {
            return None;
        };
        let f = self.functions.get(symbol)?;
        if !plan.cleanup.is_empty() || f.args.len() > 8 {
            return None;
        }
        let width = |ty: &str| match ty {
            "float" => Some(Width::F32),
            "double" => Some(Width::F64),
            _ => None,
        };
        Some(Foreign {
            name: name.into(),
            symbol: symbol.clone(),
            params: f
                .args
                .iter()
                .map(|(ty, _)| width(ty))
                .collect::<Option<_>>()?,
            result: width(&f.result)?,
        })
    }
    fn lookup(&self, symbol: &str) -> Result<&Function> {
        self.functions
            .get(symbol)
            .with_context(|| format!("undeclared function {symbol}"))
    }
    pub(super) fn generate(&self, name: &str, plan: &Workflow) -> Result<String> {
        ensure!(
            (1..=12).contains(&plan.calls.len()) && plan.cleanup.len() <= 12,
            "invalid call count"
        );
        let mut declarations = String::new();
        let mut steps = String::new();
        let mut callback = String::new();
        let mut callback_type = None;
        let mut handles: BTreeMap<String, String> = BTreeMap::new();
        let mut count = 0;
        let mut number = None;
        let mut context = false;
        let mut output = None;
        for (i, symbol) in plan.calls.iter().enumerate() {
            // A destructor listed twice by the planner runs only at scope exit.
            if plan.cleanup.contains(symbol) || callback_type == Some(symbol) {
                continue;
            }
            let f = self.lookup(symbol)?;
            let mut args: Vec<String> = vec![];
            let mut j = 0;

            while j < f.args.len() {
                let (ty, arg) = &f.args[j];
                ensure!(
                    !["file", "filename", "path", "pathname"].contains(&arg.as_str()),
                    "file arguments are unsupported"
                );
                let value = match ty.as_str() {
                    "const char*" => {
                        count += 1;
                        format!("argv[{}]", count - 1)
                    }
                    "size_t"
                        if j > 0
                            && f.args[j - 1].0 == "const char*"
                            && matches!(arg.as_str(), "size" | "length" | "len") =>
                    {
                        format!("strlen({})", args.last().unwrap())
                    }
                    "int*" => {
                        declarations += &format!("int out{i}_{j}=0;\n");
                        format!("&out{i}_{j}")
                    }
                    "void*" => {
                        ensure!(!context, "duplicate callback context");
                        context = true;
                        "&events".into()
                    }
                    "double" | "float" | "int" | "unsigned int" | "size_t" => {
                        if let Some((t, variable)) = number.take() {
                            ensure!(&t == ty, "scalar result type mismatch");
                            variable
                        } else {
                            let variable = format!("input{count}");
                            declarations += &format!("double {variable};\n");
                            steps += &format!(
                                "if(!read_number(argv[{count}], &{variable})) goto done;\n"
                            );
                            match ty.as_str() {
                                "double" => {}
                                "float" => {
                                    steps += &format!("if(fabs({variable})>FLT_MAX) goto done;\n")
                                }
                                _ => {
                                    let min = if ty == "int" { "INT_MIN" } else { "0" };
                                    steps += &format!(
                                        "if({variable} < {min} || {variable} > INT_MAX || trunc({variable})!={variable}) goto done;\n"
                                    );
                                }
                            }
                            count += 1;
                            format!("({ty}){variable}")
                        }
                    }
                    _ if self.callbacks.contains_key(ty) => {
                        ensure!(
                            callback.is_empty(),
                            "only one synchronous callback per workflow"
                        );
                        callback_type = Some(ty);
                        callback = self.callbacks[ty].callback(name, plan.callback_return)?;
                        format!("event_{name}")
                    }
                    _ if ty.ends_with('*') => {
                        let base = ty.trim_start_matches("const ");
                        if let Some(handle) = handles.get(base) {
                            handle.clone()
                        } else if ty.starts_with("const ")
                            && f.args
                                .get(j + 1)
                                .is_some_and(|(t, _)| matches!(t.as_str(), "int" | "size_t"))
                        {
                            // An optional input array with its adjacent element count.
                            j += 1;
                            args.push("NULL".to_owned());
                            "0".into()
                        } else {
                            anyhow::bail!("no live handle for {ty}")
                        }
                    }
                    _ => anyhow::bail!("unsupported argument type {ty}"),
                };
                args.push(value);
                j += 1;
            }
            let call = format!("{symbol}({})", args.join(", "));
            let var = format!("v{i}");
            match f.result.as_str() {
                "void" => anyhow::bail!("void calls belong in cleanup only"),
                "int" | "unsigned int" | "size_t" | "double" | "float" => {
                    ensure!(number.is_none(), "unused scalar result");
                    declarations += &format!("{} {var};\n", f.result);
                    steps += &format!("{var}={call};\n");
                    number = Some((f.result.clone(), var));
                }
                "const char*" => {
                    ensure!(output.is_none(), "duplicate text result");
                    steps += &format!("const char *{var}={call}; if(!{var}) goto done;\n");
                    output = Some(var);
                }
                ty if ty.ends_with('*') && ident(&ty[..ty.len() - 1]) => {
                    ensure!(
                        handles.insert(ty.to_owned(), var.clone()).is_none(),
                        "ambiguous handle type"
                    );
                    declarations += &format!("{ty} {var}=NULL;\n");
                    steps += &format!("{var}={call}; if(!{var}) goto done;\n");
                }
                _ => anyhow::bail!("unsupported result type {}", f.result),
            }
        }
        ensure!(
            context != callback.is_empty(),
            "callback requires a context pointer"
        );
        match (number, output, context) {
            (Some((ty, var)), None, true) => {
                ensure!(ty == "int", "expected integer callback status");
                steps += &format!(
                    "if({var}!={} || events.failed) goto done;\nprintf(\"[%s]\\n\",events.text);\n",
                    plan.success
                );
            }
            (Some((_, var)), None, false) => {
                steps += &format!(
                    "if(!isfinite((double){var})) goto done;\nprintf(\"%.17g\\n\",(double){var});\n"
                )
            }
            (None, Some(var), false) => {
                steps += &format!(
                    "quote(&events,{var}); if(events.failed) goto done; puts(events.text);\n"
                )
            }
            _ => anyhow::bail!("workflow needs a single result"),
        }
        let mut cleanup = String::new();
        for symbol in &plan.cleanup {
            let f = self.lookup(symbol)?;
            ensure!(
                f.result == "void" && f.args.len() == 1,
                "expected unary void release"
            );
            let var = handles
                .remove(&f.args[0].0)
                .context("release needs a matching owned handle")?;
            cleanup += &format!("if({var}) {symbol}({var});\n");
        }
        ensure!(
            handles.is_empty(),
            "every owned pointer needs exactly one matching release"
        );
        Ok(format!(
            "{callback}\nstatic int run_{name}(size_t argc,const char *const *argv) {{\nif(argc!={count}) return 1;\nint status=2; Events events={{0}};\n{declarations}{steps}status=0;\ndone:\n{cleanup}return status;\n}}\n"
        ))
    }
}

impl Function {
    fn callback(&self, name: &str, success: i32) -> Result<String> {
        ensure!(
            self.result == "int" && (2..=10).contains(&self.args.len()),
            "unsupported callback"
        );
        let mut params = vec![];
        let mut body = String::new();
        let mut context = None;
        for (i, (ty, _)) in self.args.iter().enumerate() {
            params.push(format!("{ty} a{i}"));
            if ty == "void*" {
                ensure!(context.replace(i).is_none(), "multiple callback contexts");
                continue;
            }
            if !body.is_empty() {
                body += "append(e,\",\");\n";
            }
            match ty.as_str() {
                "const char*" => body += &format!("quote(e,a{i});\n"),
                "int" | "double" | "float" | "unsigned int" => {
                    body += &format!("numeric(e,a{i});\n")
                }
                _ => anyhow::bail!("unsupported callback argument {ty}"),
            }
        }
        let ctx = context.context("callback missing context")?;
        Ok(format!(
            "static int event_{name}({}) {{\nEvents *e=a{ctx}; if(e->used) append(e,\",\"); append(e,\"[\");\n{body}append(e,\"]\");return e->failed ? {} : {success};\n}}\n",
            params.join(", "),
            i32::from(success == 0)
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn workflow(calls: &[&str], cleanup: &[&str]) -> Workflow {
        Workflow {
            calls: calls.iter().map(|s| s.to_string()).collect(),
            cleanup: cleanup.iter().map(|s| s.to_string()).collect(),
            success: 0,
            callback_return: 1,
        }
    }
    #[test]
    fn chain_requires_matching_release_and_emits_it_once() -> Result<()> {
        let api = Api::parse(
            "Buffer *open_buffer(const char *s); int count(const Buffer *b); void drop_buffer(Buffer *b); void wrong(Other *b);",
        )?;
        let calls = ["open_buffer", "count", "drop_buffer"];
        let source = api.generate("size", &workflow(&calls, &["drop_buffer"]))?;
        assert_eq!(source.matches("drop_buffer(").count(), 1);
        assert!(source.contains("count(v0)"));
        for bad in [
            workflow(&calls[..2], &[]),
            workflow(&calls[..2], &["wrong"]),
            workflow(&calls, &["drop_buffer", "drop_buffer"]),
            workflow(&["count"], &[]),
            workflow(&["count();"], &[]),
        ] {
            assert!(api.generate("test", &bad).is_err());
        }
        Ok(())
    }
    #[test]
    fn scalar_imports_require_a_complete_floating_point_prototype() -> Result<()> {
        use crate::ir::Width::*;
        let api = Api::parse(
            "typedef float Weight; Weight blend(double a, Weight b); int count(int x); double text(const char *s); double many(double a,double b,double c,double d,double e,double f,double g,double h,double i);",
        )?;
        let import = |calls: &[&str]| api.import("test", &workflow(calls, &[]));
        let blend = import(&["blend"]).unwrap();
        assert_eq!(blend.params, [F64, F32]);
        assert_eq!(blend.result, F32);
        for symbol in ["count", "text", "unknown", "many", "blend()"] {
            assert!(import(&[symbol]).is_none());
        }
        assert!(import(&["blend", "blend"]).is_none());
        assert!(
            api.import("test", &workflow(&["blend"], &["drop"]))
                .is_none()
        );
        Ok(())
    }
    #[test]
    fn typed_callback_and_numeric_calls() -> Result<()> {
        let api = Api::parse(
            "typedef int (*visit)(double value, void *context); int entries(visit cb, void *context); double square(double x); int unsafe_fn(char *data);",
        )?;
        let cb = api.generate("rows", &workflow(&["entries"], &[]))?;
        assert!(cb.contains("entries(event_rows, &events)"));
        let chain = api.generate("fourth", &workflow(&["square", "square"], &[]))?;
        assert!(chain.contains("square(v0)"));
        assert!(api.generate("bad", &workflow(&["unsafe_fn"], &[])).is_err());
        Ok(())
    }
}
