//! Read public prototypes only from the selected header. The host C compiler
//! resolves conditional declarations, attributes, calling conventions and typedefs.
use super::*;
use crate::ir::foreign::*;

use crate::ir::Prototype as Function;
#[derive(Default)]
pub(super) struct Api {
    pub(super) records: layout::Records,
    pub(super) handles: BTreeMap<String, String>,
    header: Option<PathBuf>,
    pub(super) functions: BTreeMap<String, Function>,
    callbacks: BTreeMap<String, Function>,
}

pub(super) fn split_name(text: &str) -> Option<(String, String)> {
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

pub(super) fn ident(s: &str) -> bool {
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
                if line.starts_with("# ")
                    && let Some(file) = line.split('"').nth(1)
                {
                    local = Path::new(file) == path;
                }
            } else if local {
                public.push_str(line);
                public.push(' ');
            }
        }
        let mut api = Self::parse(&public)?;
        api.header = Some(path.into());
        Ok(api)
    }
    pub(super) fn memory_choices(&self) -> Option<String> {
        let records: BTreeSet<_> = self
            .functions
            .values()
            .filter_map(|f| f.result.strip_suffix('*'))
            .collect();
        let fields: Vec<_> = records
            .into_iter()
            .flat_map(|record| layout::paths(&self.records, record))
            .take(64)
            .collect();
        if fields.is_empty() {
            return None;
        }
        let (calls, cleanup): (Vec<_>, Vec<_>) = self
            .functions
            .iter()
            .take(128)
            .partition(|(_, f)| f.result != "void");
        let names = |entries: Vec<(&String, &Function)>| {
            entries
                .into_iter()
                .map(|(n, _)| n.clone())
                .collect::<Vec<_>>()
        };
        Some(format!(
            "Allowed calls: {:?}. Cleanup candidates: {:?}. Field paths for memory only: {fields:?}.",
            names(calls),
            names(cleanup)
        ))
    }
    fn parse(text: &str) -> Result<Self> {
        let mut api = Self {
            records: layout::records(text),
            ..Self::default()
        };
        for part in text.split(';') {
            if let Some((ty, name)) = part
                .trim()
                .strip_prefix("typedef struct ")
                .and_then(split_name)
                && let Some(record) = ty.strip_suffix('*')
                && ident(record)
                && api.records.contains_key(record)
            {
                api.handles.insert(name, record.to_string());
            }
        }
        let mut aliases = BTreeMap::<String, String>::new();
        for decl in text.split(';') {
            let decl = decl.trim().trim_start_matches("extern ");
            if let Some((ty, name)) = decl.strip_prefix("typedef ").and_then(split_name) {
                if Scalar::parse(&ty).is_some() {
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
    pub(super) fn declarations(
        &self,
        plan: &Workflow,
        scope: &Scope,
    ) -> BTreeMap<String, Function> {
        plan.calls
            .iter()
            .chain(&plan.cleanup)
            .chain(scope.kernel.iter().flat_map(|k| k.imports.keys()))
            .filter_map(|symbol| {
                self.functions
                    .get(symbol)
                    .map(|f| (symbol.clone(), f.clone()))
            })
            .collect()
    }
    pub(super) fn import(&self, name: &str, plan: &Workflow) -> Option<crate::ir::Foreign> {
        let [symbol] = plan.calls.as_slice() else {
            return None;
        };
        if !plan.cleanup.is_empty() {
            return None;
        }
        self.numeric_import(name, symbol)
    }
    fn numeric_import(&self, name: &str, symbol: &str) -> Option<Foreign> {
        let f = self.functions.get(symbol)?;
        if f.args.len() > 8 {
            return None;
        }
        let width = |ty: &str| match ty {
            "float" => Some(Width::F32),
            "double" => Some(Width::F64),
            _ => None,
        };
        Some(Foreign {
            name: name.into(),
            symbol: symbol.into(),
            params: f
                .args
                .iter()
                .map(|(ty, _)| width(ty))
                .collect::<Option<_>>()?,
            result: width(&f.result)?,
        })
    }
    fn kernel(&self, t: &Transform, record: &str) -> Result<Kernel> {
        use layout::Selection;
        let header = self
            .header
            .as_deref()
            .context("kernel needs a native header")?;
        let paths = layout::paths(&self.records, record);
        ensure!(
            t.params.len() <= 8 && t.updates.len() <= 16,
            "kernel exceeds parameter or update limit"
        );
        for (i, p) in t.params.iter().enumerate() {
            ensure!(
                ident(p)
                    && !matches!(p.as_str(), "acc" | "i")
                    && !paths.contains(p)
                    && !t.params[..i].contains(p),
                "invalid or ambiguous parameter {p}"
            );
        }
        let mut required = BTreeMap::from([(t.over.clone(), false)]);
        let mut imports = BTreeMap::new();
        for update in &t.updates {
            required.insert(update.field.clone(), true);
        }
        for expr in t.updates.iter().map(|u| &u.expr).chain([&t.result]) {
            ensure!(
                expr.len() <= 512 && !expr.contains("//") && !expr.contains('`'),
                "invalid kernel formula"
            );
            let tokens = crate::pointers::lex(expr)?;
            let mut iter = tokens.into_iter().peekable();
            while let Some(mut s) = iter.next() {
                if !ident(&s) {
                    continue;
                }
                if iter.peek().is_some_and(|x| x == "(") {
                    if !matches!(s.as_str(), "sqrt" | "min" | "max" | "abs" | "pow") {
                        let f = self
                            .numeric_import(&s, &s)
                            .with_context(|| format!("expected public floating function {s}"))?;
                        imports.insert(s, f);
                    }
                    continue;
                }
                if iter.peek().is_some_and(|x| x == ".") {
                    iter.next();
                    s.push('.');
                    s += &iter.next().context("missing member")?;
                } else if matches!(s.as_str(), "acc" | "i") || t.params.contains(&s) {
                    continue;
                }
                required.entry(s).or_insert(false);
            }
        }
        ensure!(required.len() <= 16, "too many kernel fields");
        let mut fields = BTreeMap::new();
        for (path, write) in required {
            ensure!(
                paths.contains(&path) && !matches!(path.as_str(), "i" | "acc"),
                "unknown or reserved field {path}"
            );
            let selection = if write {
                Selection::Write(path.clone())
            } else {
                Selection::Read(path.clone())
            };
            fields.insert(path, selection.measure(header, &self.records, record)?);
        }
        Ok(Kernel {
            transform: t.clone(),
            fields,
            imports,
        })
    }
    fn lookup(&self, symbol: &str) -> Result<&Function> {
        self.functions
            .get(symbol)
            .with_context(|| format!("undeclared function {symbol}"))
    }
    pub(super) fn scope(&self, plan: &Workflow) -> Result<Scope> {
        ensure!(
            (1..=12).contains(&plan.calls.len()) && plan.cleanup.len() <= 12,
            "invalid call count"
        );
        let mut scope = Scope::default();
        let mut owners = BTreeMap::new();
        let mut pending = None;
        let mut callback_type = None;
        for symbol in &plan.calls {
            if plan.cleanup.contains(symbol) || callback_type == Some(symbol) {
                continue;
            }
            let f = self.lookup(symbol)?;
            if f.result == "void" {
                if let [(ty, _)] = f.args.as_slice()
                    && owners.contains_key(ty)
                {
                    let mut cleanup = plan.cleanup.clone();
                    cleanup.push(symbol.clone());
                    anyhow::bail!(
                        "{symbol} returns void and takes the owned {ty}. If it releases that handle, set \"cleanup\":{} and omit all cleanup functions from \"calls\"",
                        serde_json::to_string(&cleanup)?
                    );
                }
                anyhow::bail!("void function {symbol} cannot produce a value");
            }
            let mut args = vec![];
            let mut context = false;
            let mut callback = false;
            let mut j = 0;
            while j < f.args.len() {
                let (ty, arg) = &f.args[j];
                ensure!(
                    !["file", "filename", "path", "pathname"].contains(&arg.as_str()),
                    "file arguments are unsupported"
                );
                let operand = match ty.as_str() {
                    "const char*" if matches!(pending, Some((_, Type::BorrowedText))) => {
                        let (id, _) = pending.take().unwrap();
                        Operand::Value(id)
                    }
                    "const char*" => scope.input(Type::BorrowedText),
                    "const unsigned char*"
                        if f.args
                            .get(j + 1)
                            .is_some_and(|(t, n)| t == "size_t" && is_length(n)) =>
                    {
                        scope.input(Type::BorrowedBytes)
                    }
                    "size_t"
                        if j > 0
                            && matches!(
                                f.args[j - 1].0.as_str(),
                                "const char*" | "const unsigned char*"
                            )
                            && is_length(arg) =>
                    {
                        match args.last() {
                            Some(Operand::Input(i)) => Operand::InputLength(*i),
                            Some(Operand::Value(i)) => Operand::TextLength(*i),
                            _ => anyhow::bail!("length requires a buffer"),
                        }
                    }
                    "int*" if !owners.contains_key(ty) => Operand::IntOut,
                    "void*" if !owners.contains_key(ty) => {
                        ensure!(!context, "duplicate callback context");
                        context = true;
                        Operand::Context
                    }
                    _ if self.callbacks.contains_key(ty) => {
                        ensure!(
                            scope.callback.is_none(),
                            "only one synchronous callback per workflow"
                        );
                        callback = true;
                        callback_type = Some(ty);
                        scope.callback = Some(Callback {
                            prototype: self.callbacks[ty].clone(),
                            success: plan.success,
                            reply: plan.callback_return,
                        });
                        Operand::Callback
                    }
                    _ if ty.ends_with('*') => {
                        let base = ty.trim_start_matches("const ");
                        if let Some(&owner) = owners.get(base) {
                            Operand::Borrow {
                                owner,
                                read_only: ty != base,
                            }
                        } else if ty.starts_with("const ")
                            && f.args
                                .get(j + 1)
                                .is_some_and(|(t, _)| matches!(t.as_str(), "int" | "size_t"))
                        {
                            j += 1;
                            args.push(Operand::Null);
                            Operand::Zero
                        } else {
                            anyhow::bail!("no live handle for {ty}")
                        }
                    }
                    _ => {
                        let scalar = Scalar::parse(ty)
                            .with_context(|| format!("unsupported argument type {ty}"))?;
                        if let Some((id, previous)) = pending.take() {
                            ensure!(
                                previous == Type::Number(scalar),
                                "scalar result type mismatch"
                            );
                            Operand::Value(id)
                        } else {
                            scope.input(Type::Number(scalar))
                        }
                    }
                };
                args.push(operand);
                j += 1;
            }
            ensure!(
                context == callback,
                "callback requires a context pointer in the same call"
            );
            ensure!(
                !matches!(pending, Some((_, Type::BorrowedText))),
                "borrowed text must be consumed by the next call"
            );
            let id = scope.calls.len();
            let result = match f.result.as_str() {
                "const char*" => Type::BorrowedText,
                ty if ty.ends_with('*') && ident(&ty[..ty.len() - 1]) => {
                    ensure!(
                        owners.insert(ty.to_owned(), id).is_none(),
                        "ambiguous handle type"
                    );
                    Type::Owned(ty.into())
                }
                ty => Type::Number(
                    Scalar::parse(ty).with_context(|| format!("unsupported result type {ty}"))?,
                ),
            };
            if callback {
                ensure!(
                    result == Type::Number(Scalar::I32),
                    "expected integer callback status"
                );
            }
            if !matches!(result, Type::Owned(_)) {
                ensure!(
                    pending.replace((id, result.clone())).is_none(),
                    "unused foreign result"
                );
            }
            scope.calls.push(Call {
                symbol: symbol.clone(),
                args,
                result,
            });
        }
        if let Some(transform) = &plan.kernel {
            ensure!(
                plan.memory.is_none()
                    && scope.calls.len() == 1
                    && scope.calls[0].args.is_empty()
                    && scope.callback.is_none(),
                "kernel needs a single zero-argument constructor"
            );
            let Type::Owned(ty) = &scope.calls[0].result else {
                anyhow::bail!("kernel requires an owned record")
            };
            scope.kernel = Some(self.kernel(transform, ty.trim_end_matches('*'))?);
            scope.inputs = vec![Type::Number(Scalar::F64); transform.params.len()];
        } else if let Some(selection) = &plan.memory {
            let last = scope
                .calls
                .len()
                .checked_sub(1)
                .context("missing record constructor")?;
            let owner = if let Some((output, Type::Number(_))) = pending {
                ensure!(
                    matches!(selection, layout::Selection::Write(_))
                        && output == last
                        && scope.callback.is_none(),
                    "only a write can feed a final numeric consumer"
                );
                let owner = last.checked_sub(1).context("missing record constructor")?;
                ensure!(
                    scope.calls[last]
                        .args
                        .iter()
                        .any(|a| matches!(a,Operand::Borrow{owner:id,..} if *id==owner)),
                    "consumer must borrow the written record"
                );
                owner
            } else {
                last
            };
            scope.output = last;
            let Type::Owned(ty) = &scope.calls[owner].result else {
                anyhow::bail!("expected an owned record")
            };
            let layout = selection.measure(
                self.header
                    .as_deref()
                    .context("field access requires a native header")?,
                &self.records,
                ty.trim_end_matches('*'),
            )?;
            scope.memory = Some(selection.bind(&mut scope, owner, layout)?);
        } else {
            scope.output = pending.context("workflow needs a single result")?.0;
        }
        if scope.callback.is_some() {
            ensure!(
                scope.calls[scope.output].args.contains(&Operand::Callback),
                "callback status must be the workflow result"
            );
        }
        for symbol in &plan.cleanup {
            let f = self.lookup(symbol)?;
            ensure!(
                f.result == "void" && f.args.len() == 1,
                "expected unary void release"
            );
            let owner = owners
                .remove(&f.args[0].0)
                .context("release needs a matching owned handle")?;
            scope.releases.push(Release {
                owner,
                lifetime: Lifetime::Invocation,
                symbol: symbol.clone(),
            });
        }
        ensure!(
            owners.is_empty(),
            "missing cleanup for {:?}. Include one unary void release per owned handle in cleanup",
            owners.keys().collect::<Vec<_>>()
        );
        scope.releases.sort_by_key(|r| std::cmp::Reverse(r.owner));
        Ok(scope)
    }

    #[cfg(test)]
    fn generate(&self, name: &str, plan: &Workflow) -> Result<String> {
        self.scope(plan)?.emit(name)
    }
}

fn is_length(name: &str) -> bool {
    matches!(name, "size" | "length" | "len")
}

#[cfg(test)]
mod tests {
    use super::*;
    fn workflow(calls: &[&str], cleanup: &[&str]) -> Workflow {
        Workflow {
            memory: None,
            kernel: None,
            calls: calls.iter().map(|s| s.to_string()).collect(),
            cleanup: cleanup.iter().map(|s| s.to_string()).collect(),
            success: 0,
            callback_return: 1,
        }
    }
    #[test]
    fn kernel_checks_views_and_runs_with_both_optimization_modes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().canonicalize()?;
        let header = root.join("fields.h");
        fs::write(
            &header,
            r#"
#include <stddef.h>
typedef struct { int x[2]; float y[2]; unsigned int z[2]; size_t total; const double scale; unsigned char short_view[1]; } Data;
Data *create(void);
void destroy(Data *owner);
"#,
        )?;
        let api = Api::load(&header)?;
        let mut t: Transform = serde_json::from_value(serde_json::json!({
            "over":"x","params":["factor"],
            "updates":[{"field":"x","expr":"x-1"},
                       {"field":"y","expr":"x < 0 ? abs(x)*scale : sqrt(x)"},
                       {"field":"z","expr":"z + i"},
                       {"field":"total","expr":"total + z"}],
            "result":"acc + y / factor + total"
        }))?;
        let k = api.kernel(&t, "Data")?;
        let mut cases = vec![("compute", k.code("compute")?)];
        t.result = "short_view".into();
        cases.push(("shorter", api.kernel(&t, "Data")?.code("shorter")?));
        t.updates.clear();
        t.result = "acc + x".into();
        cases.push(("sum", api.kernel(&t, "Data")?.code("sum")?));
        for bad in [
            "input[1]",
            "worker",
            "destroy(x)",
            "x; y",
            "x = 9",
            "rows.bad",
            "x[1]",
        ] {
            t.result = bad.into();
            assert!(
                api.kernel(&t, "Data").and_then(|k| k.code("bad")).is_err(),
                "{bad}"
            );
        }
        t.result = "acc".into();
        t.updates.push(Update {
            field: "scale".into(),
            expr: "1".into(),
        });
        assert!(api.kernel(&t, "Data").is_err());
        fs::write(
            root.join("check.c"),
            r#"
#include "fields.h"
#include <stdint.h>
#include <math.h>
#include <string.h>
#include <assert.h>
extern uint64_t hc_kernel_compute(void*,const double*);
extern uint64_t hc_kernel_shorter(void*,const double*);
extern uint64_t hc_kernel_sum(void*,const double*);
static double number(uint64_t bits){double d;memcpy(&d,&bits,sizeof d);return d;}
int main(void){
    Data d={{-2,5},{0,0},{3000000000u,1},0,0.5,{1}};
    double factor=1;
    assert(isnan(number(hc_kernel_shorter(&d,&factor))));
    assert(d.x[0]==-2 && d.total==0);
    assert(number(hc_kernel_sum(&d,&factor))==3);
    assert(number(hc_kernel_compute(&d,&factor))==6000000005.5);
    assert(d.y[0]==1.5 && d.y[1]==2 && d.x[0]==-3 && d.z[1]==2 && d.total==3000000002ULL);
    factor=0;
    assert(isnan(number(hc_kernel_compute(&d,&factor))));
}
"#,
        )?;
        let target = crate::target::Target::select("host", true)?;
        for optimize in [false, true] {
            let mut cc = Command::new("cc");
            cc.current_dir(&root).arg("check.c");
            for (name, body) in &cases {
                let file = format!("{name}.s");
                let body = if optimize {
                    crate::optimize::optimize(body)
                } else {
                    body.clone()
                };
                fs::write(root.join(&file), target.unit(&body, optimize, name)?)?;
                cc.arg(file);
            }
            native::command(cc.args(["-o", "check"]))?;
            native::command(&mut Command::new(root.join("check")))?;
        }
        Ok(())
    }
    #[test]
    fn chain_requires_matching_release_and_emits_it_once() -> Result<()> {
        let api = Api::parse(
            "Buffer *open_buffer(const char *s); int count(const Buffer *b); void drop_buffer(Buffer *b); void wrong(Other *b);",
        )?;
        let calls = ["open_buffer", "count", "drop_buffer"];
        let err = api.scope(&workflow(&calls, &[])).unwrap_err().to_string();
        assert!(err.contains("drop_buffer") && err.contains("Buffer*") && err.contains("cleanup"));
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
    fn repair_can_preserve_individually_selected_releases() -> Result<()> {
        let api = Api::parse(
            "A *open_a(void); B *open_b(A *a); int size(B *b); void free_b(B *b); void free_a(A *a);",
        )?;
        let first = workflow(
            &["open_a", "open_b", "size", "free_b", "free_a"],
            &["free_b"],
        );
        let mut next = workflow(&["open_a", "open_b", "size", "free_b"], &["free_a"]);
        assert!(api.scope(&first).is_err() && api.scope(&next).is_err());
        next.reconcile_releases(&first);
        let scope = api.scope(&next)?;
        assert_eq!(scope.releases[0].symbol, "free_b");
        assert_eq!(scope.releases[1].symbol, "free_a");
        let mut other = workflow(&["open_a", "size", "free_b"], &["free_a"]);
        other.reconcile_releases(&first);
        assert_eq!(other.cleanup, ["free_a"]);
        Ok(())
    }
    #[test]
    fn typed_operands_and_lifetimes() -> Result<()> {
        let api = Api::parse(
            "Reader *reader(const unsigned char *bytes, size_t length); const char *title(const Reader *r); int measure(const char *s,size_t len); void release(Reader *r); double offset(double x); int repeat(int n);",
        )?;
        let mut scope = api.scope(&workflow(&["reader", "title", "measure"], &["release"]))?;
        assert_eq!(scope.inputs, [Type::BorrowedBytes]);
        assert_eq!(
            scope.calls[0].args,
            [Operand::Input(0), Operand::InputLength(0)]
        );
        assert_eq!(
            scope.calls[1].args,
            [Operand::Borrow {
                owner: 0,
                read_only: true
            }]
        );
        assert_eq!(
            scope.calls[2].args,
            [Operand::Value(1), Operand::TextLength(1)]
        );
        assert!(scope.retain_root().is_err());
        assert!(api.scope(&workflow(&["offset", "repeat"], &[])).is_err());
        assert!(
            api.scope(&workflow(&["reader", "reader", "title"], &["release"]))
                .is_err()
        );
        assert!(
            api.scope(&workflow(&["reader", "title", "offset"], &["release"]))
                .is_err()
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
