//! Replay bounded local samples in private processes. Only aggregate work and
//! the selected function bodies are model-visible. Production IR has no probes.
use super::*;
use crate::ir::Inst;

const WINDOW: usize = 3;
const PROMPT: &str = include_str!("../../../../prompts/automatic.md");

#[derive(Serialize, Deserialize, Default)]
pub(super) struct Adaptive {
    epoch: u64,
    active: Option<Documents>,
    last: Option<Decision>,
}

#[derive(Serialize, Deserialize, Default)]
struct Decision {
    work: BTreeMap<String, u64>,
    path: Vec<String>,
    baseline_ns: u64,
    selected_ns: u64,
    selected: String,
    rejected: usize,
}

#[derive(Serialize, Deserialize)]
struct Window {
    revision: String,
    samples: Cases,
}

fn read_window(path: &Path) -> Option<Window> {
    read_json::<Window>(path)
        .ok()
        .flatten()
        .filter(|w| w.samples.len() <= WINDOW && Source::validate_tests(&w.samples).is_ok())
}

impl Compiler {
    pub(crate) fn record_workload(&self, input: &str, result: &str) -> Result<()> {
        let revision = self.tracking.as_ref().context("tracking disabled")?;
        let lock = fs::OpenOptions::new()
            .write(true)
            .open(self.cache.join("lock"))?;
        lock.try_lock()?;
        let bytes = fs::read(self.cache.join("hushc.lock"))?;
        ensure!(
            blake3::hash(&bytes).to_hex().as_str() == revision,
            "build changed"
        );
        let path = self.cache.join("workload.json");
        let mut window = read_window(&path)
            .filter(|w| &w.revision == revision)
            .unwrap_or_else(|| Window {
                revision: revision.clone(),
                samples: vec![],
            });
        let case = (serde_json::from_str(input)?, serde_json::from_str(result)?);
        window.samples.push(case);
        if window.samples.len() > WINDOW {
            window.samples.remove(0);
        }
        Source::validate_tests(&window.samples)?;
        crate::save(&path, &serde_json::to_vec(&window)?)
    }

    pub(super) fn adapt(&self, source: &mut Source, portfolio: &mut Portfolio) -> Result<()> {
        let revision = blake3::hash(&serde_json::to_vec_pretty(&portfolio)?)
            .to_hex()
            .to_string();
        let adaptive = portfolio.automatic.get_or_insert_with(Default::default);
        let original = source.clone();
        if let Some(active) = &adaptive.active {
            source.definitions = active.clone();
        }
        interfaces(source)?;
        if !self.native || self.fresh || self.offline || !self.bridge {
            return Ok(());
        }
        let path = self.cache.join("workload.json");
        let Some(window) =
            read_window(&path).filter(|w| w.revision == revision && w.samples.len() == WINDOW)
        else {
            return Ok(());
        };
        let mut report = Decision::default();
        self.event("Profiling recent native runs");
        match self.retune(source, &original, &window.samples, &mut report) {
            Ok(winner) => {
                adaptive.active = (winner.definitions != original.definitions)
                    .then(|| winner.definitions.clone());
                *source = winner;
            }
            Err(_) => {
                report.selected = "unchanged".into();
                self.event("Keeping verified program after unsuccessful workload replay");
            }
        }
        adaptive.epoch += 1;
        adaptive.last = Some(report);
        Ok(())
    }

    fn retune(
        &self,
        current: &Source,
        original: &Source,
        samples: &Cases,
        report: &mut Decision,
    ) -> Result<Source> {
        let mut seen = BTreeSet::new();
        let mut score = |source: &Source| {
            let mut trial = Trial {
                code: String::new(),
                ir: None,
                median_ns: None,
                error: None,
                calls: None,
            };
            self.measure(
                &as_program(source),
                &mut trial,
                &mut seen,
                "run",
                &mut vec![],
                Some(samples),
            )
        };
        let baseline = score(current)?;
        report.baseline_ns = baseline;
        report.selected_ns = baseline;
        report.selected = "incumbent".into();
        let mut best = current.clone();
        if current.definitions != original.definitions
            && let Ok(ns) = score(original)
            && faster(ns, baseline)
        {
            best = original.clone();
            report.selected = "original".into();
            report.selected_ns = ns;
        }
        let (work, edges) = self.hotspots(&best, samples)?;
        report.work = work;
        let functions = interfaces(&best)?;
        let (parent, child) = select(&report.work, &edges).context("no active function")?;
        let key = &functions[&parent];
        let signature = key.strip_prefix("Host ").unwrap();
        report.path.push(parent.clone());
        if let Some(name) = &child {
            report.path.push(name.clone());
        }
        self.event(format!(
            "Automatic target {} on {} runs ({baseline} ns)",
            report.path.join(" -> "),
            samples.len()
        ));
        let mut fused = None;
        let mut task = format!(
            "Measured work (calls plus loop visits): {:?}.\n{}",
            report.work, best.definitions[key]
        );
        if let Some(name) = &child {
            let helper = &functions[name];
            let header = helper.strip_prefix("Host ").unwrap();
            let request = format!(
                "Rewrite {header} as a single return expression with no loop if possible. Derive the exact closed form, preserving the endpoints. Use decimal division.\n{}\nReturn only {header} {{",
                best.definitions[helper]
            );
            let simplified = self.request(PROMPT, Value::String(request))?;
            let hint = extract(&simplified)
                .ok()
                .filter(|text| text.len() <= 4096)
                .unwrap_or(&best.definitions[helper]);
            fused = inline(&best.definitions[key], name, header, hint).ok();
            task += &format!(
                "\nInline this helper into the function above. Substitute each argument carefully.\n{hint}"
            );
        }
        task += &format!("\nReturn only {signature} {{");
        for attempt in 0..3 {
            let answer = if let Some(replacement) = fused.take() {
                self.event("Fusing synthesized expression into its caller");
                replacement
            } else {
                self.request(PROMPT, Value::String(task.clone()))?
            };
            let mut proposal = best.clone();
            if let Some(name) = &child {
                proposal.definitions.remove(&functions[name]);
            }
            let result = (|| -> Result<u64> {
                let body = lex(extract(&answer)?)?;
                proposal.definitions.insert(key.clone(), body.join(" "));
                interfaces(&proposal)?;
                ensure!(
                    real_input(&proposal)? == real_input(&best)?,
                    "changed input type"
                );
                score(&proposal)
            })();
            match result {
                Ok(ns) => {
                    self.event(format!("Verified synthesized workload in {ns} ns"));
                    if faster(ns, report.selected_ns) {
                        best = proposal;
                        report.selected_ns = ns;
                        report.selected = "synthesized".into();
                    }
                    break;
                }
                Err(_) => {
                    report.rejected += 1;
                    self.event("Rejected invalid, duplicate or non-equivalent automatic proposal");
                    if attempt == 0
                        && let Some(name) = &child
                    {
                        task.push_str(&format!(
                            "\nOriginal helper for comparison: {}.",
                            best.definitions[&functions[name]]
                        ));
                    }
                    task.push_str("\nThe last attempt was invalid or incorrect. Remove the helper call entirely, preserve all terms and check boundary cases.");
                }
            }
        }
        self.event(format!(
            "Workload selection {}: {} ns",
            report.selected, report.selected_ns
        ));
        Ok(best)
    }

    fn hotspots(&self, source: &Source, samples: &Cases) -> Result<(BTreeMap<String, u64>, Edges)> {
        let (code, runtime) = source.profile()?;
        let mut edges = Edges::new();
        let mut caller = None;
        for op in &code {
            match op {
                Inst::Label(l) if l.starts_with("Lfn_") => caller = Some(l[4..].to_owned()),
                Inst::Call(l)
                    if let Some(parent) = &caller
                        && let Some(child) = l.strip_prefix("Lfn_") =>
                {
                    edges
                        .entry(child.into())
                        .or_default()
                        .insert(parent.clone());
                }
                _ => (),
            }
        }
        let mut graph = Graph::plan(self, &as_program(source), "")?.0;
        let stage = tempfile::tempdir_in(&self.cache)?;
        let dir = stage.path();
        let units = self.typed_units(dir, &code, &mut graph)?;
        let runtime=runtime.replace("/* end measurement */",r#"for (i,name) in FUNCTIONS.iter().enumerate(){println!("{} {}",name,counters[i+1]);}"#);
        native::link_units(dir, &[], &[], &runtime, &units, &graph.aliases, &[])?;
        let rows = samples
            .iter()
            .map(|(input, out)| format!("run {} {}\n", json!(input), json!(out)))
            .collect::<String>();
        let file = dir.join("profile");
        fs::write(&file, rows)?;
        let output = dir.join("counts");
        let child = Command::new(dir.join("candidate"))
            .arg("--hush-check")
            .env_clear()
            .stdin(fs::File::open(file)?)
            .stdout(fs::File::create(&output)?)
            .stderr(Stdio::piped())
            .spawn()?;
        native::finish(child, 15)?;
        let mut work = BTreeMap::new();
        for line in fs::read_to_string(output)?.lines() {
            let (name, count) = line.split_once(' ').context("invalid counters")?;
            *work.entry(name.to_owned()).or_default() += count.parse::<u64>()?;
        }
        Ok((work, edges))
    }
}

type Edges = BTreeMap<String, BTreeSet<String>>;

fn faster(candidate: u64, current: u64) -> bool {
    candidate * 100 < current * 95
}

fn real_input(source: &Source) -> Result<bool> {
    Ok(source
        .compile()?
        .1
        .contains("const REAL_INPUT: bool = true;"))
}

fn interfaces(source: &Source) -> Result<Documents> {
    let mut functions = Documents::new();
    for (key, body) in &source.definitions {
        let signature = key
            .strip_prefix("Host ")
            .context("missing host signature")?;
        let mut header = lex(signature)?;
        header.push("{".into());
        let tokens = lex(body)?;
        ensure!(
            tokens.starts_with(&header) && !tokens.iter().any(|s| s == "byte"),
            "expected numeric {signature}"
        );
        let mut depth = 0i32;
        for (i, token) in tokens.iter().enumerate() {
            if token == "{" {
                depth += 1;
            }
            if token == "}" {
                depth -= 1;
                ensure!(
                    depth > 0 || i + 1 == tokens.len(),
                    "one definition per Host"
                );
            }
        }
        let head = signature.split_once('(').context("expected function")?.0;
        let name = head
            .split_whitespace()
            .last()
            .context("expected function name")?;
        ensure!(
            crate::identifier(name) && functions.insert(name.into(), key.clone()).is_none(),
            "invalid function {name}"
        );
    }
    Ok(functions)
}

fn select(work: &BTreeMap<String, u64>, parents: &Edges) -> Option<(String, Option<String>)> {
    let (name, _) = work
        .iter()
        .filter(|(_, n)| **n > 0)
        .max_by_key(|(_, n)| **n)?;
    if let Some(callers) = parents.get(name)
        && callers.len() == 1
        && !callers.contains(name)
    {
        return Some((callers.first()?.clone(), Some(name.clone())));
    }
    let child = parents
        .iter()
        .filter(|(child, p)| p.len() == 1 && p.contains(name) && *child != name && work[*child] > 0)
        .max_by_key(|(child, _)| work[*child])
        .map(|(child, _)| child.clone());
    Some((name.clone(), child))
}

fn extract(text: &str) -> Result<&str> {
    if let Some(body) = text
        .trim()
        .strip_prefix("```")
        .and_then(|s| s.strip_suffix("```"))
        && body.lines().next().is_some_and(|s| s.contains('('))
    {
        return Ok(body.trim());
    }
    kernel::extract(text)
}

// Fuse a single-expression helper at a direct assignment or return site.
// Typed bindings evaluate each argument once, before the substituted body.
fn inline(caller: &str, name: &str, header: &str, answer: &str) -> Result<String> {
    let caller = lex(caller)?;
    let helper = lex(answer)?;
    let signature = lex(header)?;
    let result = signature.first().context("missing result type")?;
    ensure!(
        matches!(result.as_str(), "int" | "double") && signature.len() >= 6,
        "expected numeric helper"
    );
    let expr = helper
        .strip_prefix(signature.as_slice())
        .context("signature changed")?;
    ensure!(
        expr.len() >= 5 && expr[..2] == ["{", "return"] && expr[expr.len() - 2..] == [";", "}"],
        "expected return expression"
    );
    let params = &signature[3..signature.len() - 1];
    let start = caller
        .iter()
        .position(|t| t == name)
        .context("missing call")?;
    let statement = caller[..start]
        .iter()
        .rposition(|t| matches!(t.as_str(), ";" | "{" | "}"))
        .context("expected statement")?
        + 1;
    let prefix = &caller[statement..start];
    ensure!(
        prefix == ["return"]
            || (prefix.len() == 2 && matches!(prefix[1].as_str(), "=" | "+=" | "-=" | "*=" | "/=")),
        "unsupported call context"
    );
    ensure!(
        caller.get(start + 1).is_some_and(|v| v == "(")
            && !caller.iter().any(|v| v.starts_with("hc_inline")),
        "unsupported binding"
    );
    let end = caller[start..]
        .iter()
        .position(|t| t == ";")
        .context("unterminated call")?
        + start;
    ensure!(end > start + 2 && caller[end - 1] == ")", "indirect call");
    let args = caller[start + 2..end - 1]
        .split(|t| t == ",")
        .collect::<Vec<_>>();
    let fields = params.split(|t| t == ",").collect::<Vec<_>>();
    ensure!(fields.len() == args.len(), "argument mismatch");
    let mut bindings = BTreeMap::new();
    let mut text = caller[..statement].join(" ");
    for (i, (arg, field)) in args.iter().zip(fields).enumerate() {
        ensure!(
            field.len() == 2 && matches!(field[0].as_str(), "double" | "int"),
            "expected numeric parameter"
        );
        let local = format!("hc_inline{i}");
        text += &format!(" {} {local} = {} ;", field[0], arg.join(" "));
        bindings.insert(&field[1], local);
    }
    text += &format!(" {result} hc_inline_result = ");
    for token in &expr[2..expr.len() - 2] {
        ensure!(
            bindings.contains_key(token)
                || token.parse::<f64>().is_ok()
                || matches!(token.as_str(), "(" | ")" | "+" | "-" | "*" | "/" | "%"),
            "not a pure arithmetic expression"
        );
        text += bindings.get(token).unwrap_or(token);
        text += " ";
    }
    text += &format!(
        "; {} hc_inline_result {}",
        prefix.join(" "),
        caller[end..].join(" ")
    );
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn changing_work_redirects_fusion_without_removing_shared_helpers() {
        let mut edges = Edges::from([
            ("left".into(), BTreeSet::from(["run".into()])),
            ("right".into(), BTreeSet::from(["run".into()])),
        ]);
        let mut work =
            BTreeMap::from([("run".into(), 3), ("left".into(), 100), ("right".into(), 1)]);
        assert_eq!(
            select(&work, &edges),
            Some(("run".into(), Some("left".into())))
        );
        work.insert("right".into(), 200);
        assert_eq!(
            select(&work, &edges),
            Some(("run".into(), Some("right".into())))
        );
        edges.get_mut("right").unwrap().insert("left".into());
        assert_eq!(select(&work, &edges), Some(("right".into(), None)));
        assert!(!faster(95, 100));
        assert!(faster(94, 100));
    }

    #[test]
    fn inlining_binds_each_argument_once_and_rejects_nonlocal_reads() -> Result<()> {
        let caller = "double run(){return f(input[0], length);}";
        let signature = "double f(double rate,int n)";
        let code = inline(
            caller,
            "f",
            signature,
            "double f(double rate,int n){return rate*rate+n;}",
        )?;
        assert_eq!(code.matches("input").count(), 1);
        assert_eq!(code.matches("length").count(), 1);
        assert!(
            inline(
                caller,
                "f",
                signature,
                "double f(double rate,int n){return input[0];}"
            )
            .is_err()
        );
        assert!(
            inline(
                caller,
                "f",
                signature,
                "double f(double rate,int n){return rate; } int extra(){return 0;}"
            )
            .is_err()
        );
        Ok(())
    }
}
