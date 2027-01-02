//! Local competition keeps callers fixed and measures the complete native workload.
mod automatic;
use super::*;
use serde_json::{Value, json};

const REGION: &str = include_str!("../../../prompts/regions.md");
const STRATEGIES: [&str; 4] = [
    "Use the straightforward reference implementation with explicit loops.",
    "Replace repeated work with a closed form or a single pass where possible.",
    "Use a different decomposition with a private helper function.",
    "Try an alternative traversal or a compact lookup table.",
];

#[derive(Serialize, Deserialize)]
struct Portfolio {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    automatic: Option<automatic::Adaptive>,
    fingerprint: String,
    host: Lock,
    probes: Cases,
    regions: BTreeMap<String, Search>,
}

struct Region<'a> {
    section: &'a str,
    signature: &'a str,
    name: &'a str,
    task: &'a str,
}

impl<'a> Region<'a> {
    fn parse(section: &'a str, task: &'a str) -> Result<Self> {
        let signature = section.strip_prefix("Compete ").unwrap().trim();
        let (head, params) = signature
            .split_once('(')
            .context("Compete needs a typed function signature")?;
        let name = head
            .split_whitespace()
            .last()
            .context("missing function name")?
            .trim_start_matches('*');
        ensure!(
            crate::identifier(name)
                && name != "run"
                && params.ends_with(')')
                && !signature.contains(['{', '}', ';']),
            "invalid competing signature {signature}"
        );
        Ok(Self {
            section,
            signature,
            name,
            task,
        })
    }

    fn install(&self, source: &mut Source, code: &str) -> Result<()> {
        let tokens = lex(kernel::extract(code)?)?;
        let mut header = lex(self.signature)?;
        header.push("{".into());
        ensure!(tokens.starts_with(&header), "expected {}", self.signature);
        ensure!(
            !tokens.iter().any(|s| matches!(s.as_str(), "run" | "byte")),
            "competing code cannot invoke run or emit bytes"
        );
        source
            .definitions
            .insert(self.section.into(), tokens.join(" "));
        Ok(())
    }

    fn request(&self, c: &Compiler, strategy: &str, profile: &str) -> Result<String> {
        c.request(
            REGION,
            Value::String(format!(
                "{}\n{}\n{profile}\n{strategy}\nReturn only the definition starting with {} {{",
                self.signature, self.task, self.signature
            )),
        )
    }
}

fn workload(text: &str, checks: &Documents) -> Result<Cases> {
    let mut tests = vec![];
    for line in text.lines().map(str::trim).filter(|s| !s.is_empty()) {
        let (input, result) = line
            .trim_start_matches("- ")
            .split_once(" gives ")
            .context("expected [inputs] gives [result]")?;
        tests.push((serde_json::from_str(input)?, serde_json::from_str(result)?));
    }
    Source::validate_tests(&tests)?;
    let keys = tests
        .iter()
        .map(|(input, _)| format!("run {}", json!(input)))
        .collect::<BTreeSet<_>>();
    ensure!(
        checks
            .keys()
            .any(|k| k.starts_with("run [") && !keys.contains(k)),
        "add an independent run case in a # Verification file"
    );
    Ok(tests)
}

// The author opts into transformations that preserve the input domain.
// Only the first verified implementation supplies differential expectations.
pub(super) fn differential(dir: &Path, probes: &mut Cases) -> Result<()> {
    if probes.is_empty() {
        return Ok(());
    }
    if !probes[0].1.is_empty() {
        let rows = probes
            .iter()
            .map(|(input, out)| format!("run {} {}\n", json!(input), json!(out)))
            .collect::<String>();
        return native::check(dir, &rows).context("differential mismatch");
    }
    let output = dir.join("oracle");
    let mut measured = probes.clone();
    for (input, out) in &mut measured {
        let child = Command::new(dir.join("candidate"))
            .arg("run")
            .arg(json!(input).to_string())
            .env_clear()
            .stdin(Stdio::null())
            .stdout(fs::File::create(&output)?)
            .stderr(Stdio::piped())
            .spawn()?;
        native::finish(child, 3)?;
        *out = serde_json::from_slice(&fs::read(&output)?)?;
        ensure!(out.len() == 1, "invalid differential output");
    }
    *probes = measured;
    Ok(())
}

fn generate_probes(mode: Option<&str>, tests: &Cases) -> Result<Cases> {
    let Some(mode) = mode else { return Ok(vec![]) };
    ensure!(
        mode == "permutations",
        "expected permutations under Differential"
    );
    let mut seen = tests.iter().map(|t| t.0.clone()).collect::<HashSet<_>>();
    let mut probes = vec![];
    for (input, _) in tests.iter().filter(|t| t.0.len() > 1) {
        let mut reverse = input.clone();
        reverse.reverse();
        let mut rotate = input.clone();
        rotate.rotate_left(1);
        for values in [reverse, rotate] {
            if seen.insert(values.clone()) {
                probes.push((values, vec![]));
                if probes.len() == 8 {
                    return Ok(probes);
                }
            }
        }
    }
    ensure!(!probes.is_empty(), "no distinct permutations of Examples");
    Ok(probes)
}

fn as_program(source: &Source) -> Program {
    Program {
        name: "program".into(),
        pointer: Some(source.clone()),
        ..Default::default()
    }
}

impl Compiler {
    fn host_section(&self, key: &str, section: &str) -> Result<String> {
        let Some(signature) = key.strip_prefix("Host ") else {
            return Ok(
                kernel::extract(&self.request(PROMPT, Value::String(section.into()))?)?.into(),
            );
        };
        let mut header = lex(signature)?;
        header.push("{".into());
        for _ in 0..3 {
            let answer = self.request(
                REGION,
                Value::String(format!(
                    "{section}\nWrite only {signature} starting with {signature} {{"
                )),
            )?;
            if let Ok(tokens) = kernel::extract(&answer).and_then(lex)
                && tokens.starts_with(&header)
            {
                return Ok(tokens.join(" "));
            }
            self.event(format!("Retrying host signature {signature}"));
        }
        anyhow::bail!("expected host signature {signature}")
    }

    pub(in crate::project) fn compete(
        &mut self,
        root: &Path,
        mut project: Project,
    ) -> Result<(Program, Vec<u8>)> {
        ensure!(
            project.workers == 1 && project.shared.is_none(),
            "competition requires a single-worker project"
        );
        let tests = workload(
            &project
                .sections
                .remove("Examples")
                .context("missing Examples")?,
            &self.verification,
        )?;
        let mode = project.sections.remove("Differential");
        let probes = generate_probes(mode.as_deref(), &tests)?;
        ensure!(
            tests.len() + probes.len() <= 128,
            "too many examples and differential probes"
        );
        let mut sites = vec![];
        let mut names = BTreeSet::new();
        for (key, task) in &project.sections {
            if key.starts_with("Compete ") {
                let site = Region::parse(key, task)?;
                ensure!(
                    names.insert(site.name),
                    "duplicate competing name {}",
                    site.name
                );
                sites.push(site);
            }
        }
        let fingerprint = hash((
            REGION,
            STRATEGIES,
            PROMPT,
            &project.sections,
            &mode,
            &project.data,
            &tests,
            &self.verification,
            &self.properties,
            self.optimize,
        ))?;
        let auto = project.sections.get("Optimize");
        if let Some(mode) = auto {
            ensure!(mode == "automatic", "expected automatic under Optimize");
            ensure!(
                sites.is_empty()
                    && project
                        .sections
                        .keys()
                        .all(|k| k.starts_with("Host ") || k == "Optimize"),
                "automatic selection needs typed Host sections without manual Compete sections"
            );
        }
        let mut old = if self.fresh {
            None
        } else {
            read_json::<Value>(&self.lock_path(root))?
                .filter(|v| v.get("regions").is_some())
                .map(serde_json::from_value::<Portfolio>)
                .transpose()?
        };
        let replay = old.as_ref().is_some_and(|p| p.fingerprint == fingerprint);
        ensure!(
            replay || (self.native && self.bridge && !self.offline),
            "use a native Hush build or --model to compete"
        );
        let mut source = Source {
            definitions: Documents::new(),
            tests,
            data: project.data,
            workers: 1,
            shared: None,
        };
        let mut portfolio = Portfolio {
            automatic: None,
            fingerprint,
            host: Lock::new(),
            probes,
            regions: BTreeMap::new(),
        };
        for (key, section) in &project.sections {
            if key.starts_with("Compete ") || key == "Optimize" {
                continue;
            }
            let fingerprint = hash((key, REGION, PROMPT, section))?;
            let entry = if let Some(prev) = old
                .as_mut()
                .and_then(|p| p.host.remove(key))
                .filter(|d| d.fingerprint == fingerprint)
            {
                prev
            } else {
                ensure!(!replay, "missing locked host section {key}");
                self.event(format!("Generating host section {key}"));
                Definition {
                    fingerprint,
                    code: self.host_section(key, section)?,
                }
            };
            source.definitions.insert(key.clone(), entry.code.clone());
            portfolio.host.insert(key.clone(), entry);
        }
        if replay {
            let cached = old.unwrap();
            for site in &sites {
                let search = cached
                    .regions
                    .get(site.name)
                    .context("missing competition")?;
                let best = search
                    .trials
                    .get(search.winner)
                    .filter(|t| t.median_ns.is_some() && t.error.is_none())
                    .context("invalid winner")?;
                site.install(&mut source, &best.code)?;
            }
            portfolio.automatic = cached.automatic;
            self.event("Reusing competing typed subgraphs");
            ensure!(
                portfolio
                    .probes
                    .iter()
                    .map(|t| &t.0)
                    .eq(cached.probes.iter().map(|t| &t.0)),
                "invalid differential inputs"
            );
            portfolio.probes = cached.probes;
            portfolio.regions = cached.regions;
        } else {
            for site in &sites {
                self.event(format!("Synthesizing reference for {}", site.name));
                let mut result = None;
                for _ in 0..3 {
                    let code = site.request(self, STRATEGIES[0], "")?;
                    if site.install(&mut source, &code).is_ok() {
                        result = Some(code);
                        break;
                    }
                }
                let code = result.with_context(|| format!("expected {}", site.signature))?;
                portfolio.regions.insert(
                    site.name.into(),
                    Search {
                        fingerprint: hash(site.signature)?,
                        winner: 0,
                        trials: vec![Trial {
                            code,
                            ir: None,
                            median_ns: None,
                            error: None,
                            calls: None,
                        }],
                    },
                );
            }
            for site in &sites {
                self.race(
                    site,
                    &mut source,
                    portfolio.regions.get_mut(site.name).unwrap(),
                    &mut portfolio.probes,
                )?;
            }
        }
        source.tests.extend(portfolio.probes.iter().cloned());
        Source::validate_tests(&source.tests)?;
        if auto.is_some() {
            self.adapt(&mut source, &mut portfolio)?;
        }
        let bytes = serde_json::to_vec_pretty(&portfolio)?;
        if auto.is_some() && self.native && self.bridge && !self.offline {
            self.tracking = Some(blake3::hash(&bytes).to_hex().to_string());
        }
        Ok((as_program(&source), bytes))
    }

    fn race(
        &self,
        site: &Region,
        source: &mut Source,
        search: &mut Search,
        probes: &mut Cases,
    ) -> Result<()> {
        let mut seen = BTreeSet::new();
        let mut profile = String::new();
        let name = site.name;
        let mut passed = 0;
        for (index, strategy) in STRATEGIES.iter().enumerate() {
            if index > 0 {
                self.event(format!("Synthesizing {name} alternative {}", index + 1));
                let strategy = if passed == 1
                    && index == 1
                    && search.trials[search.winner].calls.unwrap() <= source.tests.len() as u64
                {
                    "Focus on full-input passes and memory traffic. Try a different algorithm or a smaller working set."
                } else {
                    strategy
                };
                let code = site.request(self, strategy, &profile)?;
                search.trials.push(Trial {
                    code,
                    ir: None,
                    median_ns: None,
                    error: None,
                    calls: None,
                });
            }
            let trial = &mut search.trials[index];
            let mut candidate = source.clone();
            let score = site.install(&mut candidate, &trial.code).and_then(|_| {
                self.measure(
                    &as_program(&candidate),
                    trial,
                    &mut seen,
                    name,
                    probes,
                    None,
                )
            });
            match score {
                Ok(ns) => {
                    trial.median_ns = Some(ns);
                    passed += 1;
                    let calls = trial.calls.unwrap();
                    self.event(format!(
                        "Verified {name} alternative {}: {calls} calls, {ns} ns per suite",
                        index + 1
                    ));
                    if passed == 1 {
                        search.winner = index;
                        let max = source.tests.iter().map(|t| t.0.len()).max().unwrap();
                        profile = format!(
                            "Native profile: {calls} calls across {} inputs, max length {max}, {ns} ns per suite. Optimize the following verified implementation using a different algorithm.\n{}",
                            source.tests.len(),
                            candidate.definitions[site.section]
                        );
                    } else {
                        if ns < search.trials[search.winner].median_ns.unwrap() {
                            search.winner = index;
                        }
                        break;
                    }
                }
                Err(e) => {
                    self.event(format!("Rejected {name} alternative {}: {e:#}", index + 1));
                    let diagnostic = format!("{e:#}");
                    if diagnostic.contains("unknown variable double")
                        || diagnostic.contains("unknown variable int")
                    {
                        profile.push_str("\nRemove all casts. Retry with implicit conversions and decimal constants.");
                    } else if diagnostic.contains("duplicate typed IR") {
                        profile.push_str("\nThe last proposal duplicated an existing implementation. Change the algorithm.");
                    } else {
                        profile.push_str("\nThe last proposal failed validation. Preserve the exact signature and handle boundary cases.");
                    }
                    trial.error = Some(diagnostic);
                }
            }
        }
        ensure!(
            passed == 2,
            "need two distinct verified implementations of {name}"
        );
        self.event(format!("Selected {name} alternative {}", search.winner + 1));
        site.install(source, &search.trials[search.winner].code)
    }
}
