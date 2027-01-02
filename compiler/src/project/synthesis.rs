//! Compete private typed function graphs behind a stable integer entry point.
mod regions;
use super::*;
use crate::{
    native,
    pointers::{Source, lex},
    semantic::Graph,
};
use serde_json::Number;
use std::{
    collections::{BTreeSet, HashSet},
    fs,
    process::{Command, Stdio},
};

const SYSTEM: &str = include_str!("../../prompts/synthesis.md");
const STRUCTURES: &str = "Fixed local int arrays like int table[32]; are zero-initialized. Use a positive literal size, at most 480 total slots. For linked structures you may declare a struct like struct Node { int key; Node *next; }; on its own before functions. Use Node *p = alloc(Node); and p->key, NULL.";
const STRATEGIES: [&str; 4] = [
    "Use brute force with nested loops and scalar counters only. Do not declare any arrays or tables. Read input[i] directly.",
    "Use a local int array as a lookup table to avoid repeated scans. No static variables. Write only the functions, no explanation.",
    "Try a different decomposition with a helper function and a different way of storing intermediate results.",
    "Find another efficient algorithm. Choose the representation yourself and check boundary cases.",
];

#[derive(Serialize, Deserialize)]
struct Search {
    fingerprint: String,
    winner: usize,
    trials: Vec<Trial>,
}
#[derive(Serialize, Deserialize)]
struct Trial {
    code: String,
    ir: Option<String>,
    median_ns: Option<u64>,
    error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    calls: Option<u64>,
}

type Cases = Vec<(Vec<Number>, Vec<Number>)>;

fn cases(text: &str) -> Result<Cases> {
    let tests = text
        .lines()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|line| {
            let (a, b) = line
                .trim_start_matches("- ")
                .split_once(" gives ")
                .context("expected [inputs] gives [result]")?;
            let values = |s: &str| -> Result<Vec<Number>> {
                Ok(serde_json::from_str::<Vec<i64>>(s)?
                    .into_iter()
                    .map(Number::from)
                    .collect())
            };
            Ok((values(a)?, values(b)?))
        })
        .collect::<Result<Cases>>()?;
    ensure!(
        tests.iter().map(|t| &t.0).collect::<HashSet<_>>().len() >= 2,
        "synthesis requires at least two distinct inputs"
    );
    Source::validate_tests(&tests)?;
    Ok(tests)
}

fn program(code: &str, tests: &Cases) -> Result<Program> {
    let tokens = lex(kernel::extract(code)?)?;
    ensure!(
        tokens.len() <= 4096
            && !tokens
                .iter()
                .any(|s| matches!(s.as_str(), "run" | "float" | "double" | "byte" | "vec3")),
        "expected only integer functions and records behind int solve()"
    );
    let mut definitions = Documents::from([("run".into(), "int run() { return solve(); }".into())]);
    let mut body = &tokens[..];
    while body.first().is_some_and(|s| s == "struct") {
        let end = body
            .windows(2)
            .position(|w| w == ["}", ";"])
            .context("unterminated record")?
            + 2;
        definitions.insert(
            format!("layout{}", definitions.len()),
            body[..end].join(" "),
        );
        body = &body[end..];
    }
    ensure!(
        body.windows(4).any(|w| w == ["int", "solve", "(", ")"]),
        "missing int solve()"
    );
    definitions.insert("Synthesize".into(), body.join(" "));
    let source = Source {
        definitions,
        tests: tests.clone(),
        workers: 1,
        data: vec![],
        shared: None,
    };
    Ok(Program {
        name: "program".into(),
        pointer: Some(source),
        ..Default::default()
    })
}

// Measure only the native invocation. Keep parsing, allocation of the arena,
// compilation and process startup outside each sample.
fn benchmark(dir: &Path, rows: &str, count: usize, target: &str, trial: &mut Trial) -> Result<u64> {
    let times = sample(dir, &rows.repeat(10), target)?;
    ensure!(times.len() == 10 * count, "incomplete native measurements");
    let calls = times[..count].iter().map(|v| v.1).sum();
    trial.calls = Some(calls);
    ensure!(calls > 0, "examples never execute {target}");
    let mut samples = times[count..]
        .chunks_exact(count)
        .map(|s| s.iter().map(|v| v.0).sum::<u64>())
        .collect::<Vec<_>>();
    samples.sort_unstable();
    Ok(samples[4])
}

fn sample(dir: &Path, rows: &str, target: &str) -> Result<Vec<(u64, u64)>> {
    let input = dir.join("sample");
    let output = dir.join("times");
    fs::write(&input, rows)?;
    let child = Command::new(dir.join("candidate"))
        .arg("--hush-check")
        .env_clear()
        .env("HUSHC_SAMPLE", target)
        .stdin(fs::File::open(input)?)
        .stdout(fs::File::create(&output)?)
        .stderr(Stdio::piped())
        .spawn()?;
    native::finish(child, 15)?;
    let times = fs::read_to_string(output)?
        .lines()
        .map(|line| {
            let (time, calls) = line.split_once(' ').context("missing profile counters")?;
            Ok((time.parse::<u64>()?, calls.parse::<u64>()?))
        })
        .collect::<Result<Vec<_>>>()?;
    Ok(times)
}

impl Compiler {
    fn measure(
        &self,
        p: &Program,
        trial: &mut Trial,
        seen: &mut BTreeSet<String>,
        target: &str,
        probes: &mut Cases,
        workload: Option<&Cases>,
    ) -> Result<u64> {
        let source = p.pointer.as_ref().unwrap();
        let (code, runtime) = source.compile()?;
        let (mut graph, extra) = Graph::plan(self, p, "")?;
        let stage = tempfile::tempdir_in(&self.cache)?;
        let dir = stage.path();
        let units = self.typed_units(dir, &code, &mut graph)?;
        let digest = crate::hash(fs::read(dir.join("run.ir"))?)?;
        trial.ir = Some(digest.clone());
        ensure!(seen.insert(digest), "duplicate typed IR");
        let measured = runtime
            .replace(
                "/* start measurement */",
                r#"let sample=std::env::var("HUSHC_SAMPLE").ok();
                let start=std::time::Instant::now();"#,
            )
            .replace(
                "/* end measurement */",
                r#"if let Some(name)=sample {
                    let ns=start.elapsed().as_nanos();
                    let index=FUNCTIONS.iter().position(|s|*s==name).ok_or("missing profiled function")?;
                    println!("{} {}",ns,counters[index+1]);
                }"#,
            );
        native::link_units(dir, &[], &[], &measured, &units, &graph.aliases, &[])?;
        let mut rows = String::new();
        for (input, result) in &source.tests {
            rows += &format!(
                "run {} {}\n",
                serde_json::to_string(input)?,
                serde_json::to_string(result)?
            );
        }
        if !extra.is_empty() {
            native::check(dir, &extra)?;
        }
        if workload.is_some() || source.definitions.keys().any(|k| k.starts_with("Compete ")) {
            let private = self
                .verification
                .iter()
                .filter(|(key, _)| {
                    key.starts_with("run [")
                        && !rows.lines().any(|row| row.starts_with(key.as_str()))
                })
                .map(|(key, out)| format!("{key} {out}\n"))
                .collect::<String>();
            let calls = sample(dir, &private, target)?
                .iter()
                .map(|t| t.1)
                .sum::<u64>();
            ensure!(calls > 0, "independent checks never execute {target}");
        }
        graph.check_outputs(dir, true)?;
        let count = if let Some(cases) = workload {
            native::check(dir, &rows)?;
            rows = cases
                .iter()
                .map(|(input, out)| {
                    format!(
                        "run {} {}\n",
                        serde_json::json!(input),
                        serde_json::json!(out)
                    )
                })
                .collect();
            cases.len()
        } else {
            source.tests.len()
        };
        let time = benchmark(dir, &rows, count, target, trial)?;
        regions::differential(dir, probes)?;
        Ok(time)
    }

    pub(super) fn synthesize(&self, root: &Path, project: Project) -> Result<(Program, Vec<u8>)> {
        ensure!(
            project.sections.len() == 2
                && project.data.is_empty()
                && project.shared.is_none()
                && project.workers == 1,
            "use only Synthesize and Examples"
        );
        let brief = &project.sections["Synthesize"];
        let tests = cases(
            project
                .sections
                .get("Examples")
                .context("missing Examples")?,
        )?;
        let fingerprint = hash((
            SYSTEM,
            STRUCTURES,
            STRATEGIES,
            brief,
            &tests,
            &self.verification,
            &self.properties,
            self.optimize,
        ))?;
        if !self.fresh
            && let Some(value) = read_json::<serde_json::Value>(&self.lock_path(root))?
            && value["fingerprint"] == fingerprint
        {
            let search: Search = serde_json::from_value(value)?;
            let best = search
                .trials
                .get(search.winner)
                .filter(|t| t.median_ns.is_some() && t.error.is_none())
                .context("invalid synthesis winner")?;
            self.event("Reusing selected typed subgraph");
            return Ok((
                program(&best.code, &tests)?,
                serde_json::to_vec_pretty(&search)?,
            ));
        }
        ensure!(
            self.native && self.bridge && !self.offline,
            "use a native Hush build or --model for a new synthesis"
        );
        let mut search = Search {
            fingerprint,
            winner: 0,
            trials: vec![],
        };
        let mut seen = BTreeSet::new();
        let mut passed = 0;
        for (i, strategy) in STRATEGIES.iter().enumerate() {
            self.event(format!("Synthesizing typed alternative {}", i + 1));
            let prompt = if i == 0 {
                SYSTEM.to_owned()
            } else {
                format!("{SYSTEM}{STRUCTURES}")
            };
            let code = self.request(
                &prompt,
                serde_json::Value::String(format!("{brief}\n{strategy}")),
            )?;
            let mut trial = Trial {
                code,
                ir: None,
                median_ns: None,
                error: None,
                calls: None,
            };
            match program(&trial.code, &tests)
                .and_then(|p| self.measure(&p, &mut trial, &mut seen, "solve", &mut vec![], None))
            {
                Ok(ns) => {
                    self.event(format!(
                        "Verified alternative {} in {ns} ns per suite",
                        i + 1
                    ));
                    trial.median_ns = Some(ns);
                    passed += 1;
                }
                Err(e) => {
                    self.event(format!("Rejected alternative {}: {e}", i + 1));
                    trial.error = Some(format!("{e:#}"));
                }
            }
            search.trials.push(trial);
            if passed >= 2 {
                break;
            }
        }
        ensure!(
            passed >= 2,
            "need two distinct verified typed subgraphs, got {passed}"
        );
        search.winner = search
            .trials
            .iter()
            .enumerate()
            .filter_map(|(i, t)| Some((t.median_ns?, i)))
            .min()
            .unwrap()
            .1;
        self.event(format!("Selected typed alternative {}", search.winner + 1));
        Ok((
            program(&search.trials[search.winner].code, &tests)?,
            serde_json::to_vec_pretty(&search)?,
        ))
    }
}
