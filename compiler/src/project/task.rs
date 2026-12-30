//! Goal.md plans recursively and Task.md plans all interfaces up front.
//! Both feed the same contract checks, cache and typed emitter.
use super::{Compiler, Documents, Program, Project, hash, read_json};
use crate::pointers::{Source, lex};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

mod expand;
const PLAN: &str = include_str!("../../prompts/task_plan.md");
const BODY: &str = include_str!("../../prompts/task_body.md");

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Contract {
    signature: String,
    purpose: String,
    calls: Vec<String>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    records: Vec<String>,
    functions: Vec<Contract>,
}

#[derive(Clone, Serialize, Deserialize)]
struct Build {
    fingerprint: String,
    plan: Plan,
    bodies: Documents,
    repairs: Vec<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    algorithms: BTreeMap<String, Vec<String>>,
}

impl Contract {
    fn name(&self) -> Result<String> {
        let t = lex(&self.signature)?;
        let i = t
            .iter()
            .position(|s| s == "(")
            .context("missing parameter list")?;
        ensure!(
            i >= 2
                && t.last().is_some_and(|s| s == ")")
                && !t.iter().any(|s| matches!(s.as_str(), "{" | "}" | ";"))
                && !self.purpose.trim().is_empty(),
            "invalid contract {}",
            self.signature
        );
        Ok(t[i - 1].clone())
    }

    fn dependencies(&self, answer: &str) -> Result<Vec<String>> {
        let t = lex(answer)?;
        let signature = lex(&self.signature)?;
        ensure!(
            t.starts_with(&signature) && t.get(signature.len()).is_some_and(|s| s == "{"),
            "expected {}",
            self.signature
        );
        let mut depth = 0;
        let mut used = BTreeSet::new();
        for (i, s) in t.iter().enumerate().skip(signature.len()) {
            match s.as_str() {
                "{" => depth += 1,
                "}" => {
                    depth -= 1;
                    ensure!(depth > 0 || i + 1 == t.len(), "extra definitions");
                }
                "if" | "while" | "for" | "return" | "alloc" | "min" | "max" | "abs" | "sqrt"
                | "byte" => {}
                _ if s.starts_with(|c: char| c.is_ascii_alphabetic())
                    && t.get(i + 1).is_some_and(|v| v == "(") =>
                {
                    used.insert(s.clone());
                }
                _ => {}
            }
        }
        ensure!(depth == 0, "unclosed function");
        Ok(used.into_iter().collect())
    }

    fn check(&self, answer: &str) -> Result<()> {
        let used = self.dependencies(answer)?;
        ensure!(
            used.iter().collect::<BTreeSet<_>>() == self.calls.iter().collect(),
            "expected calls {:?}, got {:?}",
            self.calls,
            used
        );
        Ok(())
    }
}

impl Plan {
    fn layouts(&self) -> Documents {
        self.records
            .iter()
            .enumerate()
            .map(|(i, s)| (format!("@{i}"), s.clone()))
            .collect()
    }

    fn order(&self) -> Result<Vec<String>> {
        ensure!(
            self.records.len() <= 32 && (1..=32).contains(&self.functions.len()),
            "invalid plan size"
        );
        let mut definitions = self.layouts();
        for r in &self.records {
            let t = lex(r)?;
            ensure!(
                t.first().is_some_and(|s| s == "struct") && t.get(2).is_some_and(|s| s == "{"),
                "expected a record declaration"
            );
        }
        let mut map = BTreeMap::new();
        for f in &self.functions {
            let key = f.name()?;
            ensure!(map.insert(key.clone(), f).is_none(), "duplicate {key}");
            definitions.insert(key, format!("{} {{}}", f.signature));
        }
        Source {
            definitions,
            data: vec![],
            tests: vec![],
            workers: 1,
            shared: None,
        }
        .compile()?;
        fn visit(
            name: &str,
            map: &BTreeMap<String, &Contract>,
            seen: &mut BTreeSet<String>,
            order: &mut Vec<String>,
        ) -> Result<()> {
            if seen.insert(name.to_owned()) {
                for call in &map
                    .get(name)
                    .with_context(|| format!("undefined {name}"))?
                    .calls
                {
                    visit(call, map, seen, order)?;
                }
                order.push(name.to_owned());
            }
            Ok(())
        }
        let mut order = vec![];
        visit("run", &map, &mut BTreeSet::new(), &mut order)?;
        ensure!(order.len() == map.len(), "unreachable functions");
        Ok(order)
    }

    fn prompt(&self, f: &Contract) -> String {
        let mut text = self.records.join("\n");
        for other in &self.functions {
            if f.calls.contains(&other.name().unwrap()) {
                text += &format!("\nAvailable: {};", other.signature);
            }
        }
        format!(
            "{}\nImplement only {}\n{}",
            text.trim(),
            f.signature,
            f.purpose
        )
    }
}

impl Compiler {
    pub fn task(&self, root: &Path, text: &str, recursive: bool) -> Result<PathBuf> {
        let normalized = text.replace("\r\n", "\n");
        let (goal, tail) = normalized
            .split_once("\n## Examples\n")
            .context("document requires ## Examples")?;
        let project = Project::parse(&format!("## Examples\n{tail}"))?;
        ensure!(
            !goal.trim().is_empty()
                && project
                    .sections
                    .keys()
                    .all(|k| matches!(k.as_str(), "Examples" | "Probes"))
                && project.shared.is_none()
                && project.workers == 1,
            "invalid task sections"
        );
        let examples =
            crate::arrays::number_examples::<serde_json::Number>(&project.sections["Examples"]);
        ensure!(!examples.is_empty(), "missing acceptance examples");
        let checks = crate::probes(project.sections.get("Probes").map_or("", String::as_str))?;
        let mut brief = goal.trim().to_owned();
        if let Some((_, data)) = tail.split_once("\n## Data\n") {
            let header = data
                .lines()
                .find(|l| l.trim_start().starts_with('|'))
                .context("missing table header")?;
            brief += &format!("\n\nTable columns: {}", header.trim());
        }
        let discovery = recursive && brief.lines().any(|s| s == "## Discover");
        let fingerprint = if discovery {
            hash((
                expand::DISCOVER,
                expand::OUTER,
                expand::INNER,
                expand::SIZE,
                expand::SUBTASK,
                BODY,
                &brief,
            ))?
        } else if recursive {
            hash((
                "recursive-v1",
                expand::OUTER,
                expand::INNER,
                expand::SUBTASK,
                expand::SIZE,
                BODY,
                &brief,
            ))?
        } else {
            hash((PLAN, BODY, &brief))?
        };
        let path = self.lock_path(root);
        // Pre-array offline plans still use the same language subset.
        let legacy = if !recursive && !self.bridge {
            Some(hash((
                PLAN,
                include_str!("../../prompts/task_body_v1.md"),
                &brief,
            ))?)
        } else {
            None
        };
        let cached: Option<Build> = if self.fresh {
            None
        } else {
            read_json::<serde_json::Value>(&path)?
                .filter(|v| {
                    v.get("fingerprint")
                        .and_then(|v| v.as_str())
                        .is_some_and(|key| key == fingerprint || legacy.as_deref() == Some(key))
                })
                .map(serde_json::from_value)
                .transpose()?
        };
        let mut build = if let Some(b) = cached {
            b
        } else if recursive {
            ensure!(
                self.bridge,
                "Goal.md needs a model. Use --model NAME or send /hushc build in Hush"
            );
            expand::plan(self, &brief, fingerprint)?
        } else {
            ensure!(self.bridge, "open Task.md in Hush and send /hushc build");
            self.event("Planning execution and types");
            let mut query = brief.clone();
            let mut tries = 0;
            loop {
                let proposal = self.request(PLAN, query.into())?;
                let result = crate::structured::decode::<Plan>(&proposal).and_then(|p| {
                    p.order()?;
                    Ok(p)
                });
                match result {
                    Ok(plan) => {
                        break Build {
                            plan,
                            fingerprint,
                            bodies: Documents::new(),
                            repairs: vec![],
                            algorithms: BTreeMap::new(),
                        };
                    }
                    Err(err) if tries < 2 => {
                        tries += 1;
                        query = format!(
                            "{brief}\nPrevious plan: {proposal}\nCorrect this error: {err:#}"
                        );
                    }
                    Err(err) => return Err(err),
                }
            }
        };
        let order = build.plan.order()?;
        let plan = build.plan.clone();
        let functions: BTreeMap<_, _> = plan
            .functions
            .iter()
            .map(|f| (f.name().unwrap(), f))
            .collect();
        let mut feedback = Documents::new();
        for attempt in 0..=6 {
            let mut source = Source {
                data: project.data.clone(),
                tests: examples.clone(),
                definitions: build.plan.layouts(),
                workers: 1,
                shared: None,
            };
            let mut failed = None;
            for name in &order {
                let f = functions[name];
                if !build.bodies.contains_key(name) {
                    ensure!(self.bridge, "missing {name}");
                    self.event(format!("Generating {name}"));
                    let mut query = build.plan.prompt(f);
                    if let Some(error) = feedback.get(name) {
                        query += error;
                    }
                    build
                        .bodies
                        .insert(name.clone(), self.request(BODY, query.into())?);
                }
                let body = &build.bodies[name];
                if let Err(err) = f.check(body) {
                    failed = Some((name.clone(), err));
                    break;
                }
                source.definitions.insert(name.clone(), body.clone());
            }
            let (name, error) = if let Some(f) = failed {
                f
            } else {
                let mut program = Program {
                    name: "program".into(),
                    ..Default::default()
                };
                source.validate(&source.definitions)?;
                program.pointer = Some(source);
                match self.publish(
                    root,
                    program,
                    Some(serde_json::to_vec_pretty(&build)?),
                    &checks,
                ) {
                    Ok(path) => return Ok(path),
                    Err(err) => {
                        let diagnostic = format!("{err:#}");
                        if let Some(name) = diagnostic
                            .strip_prefix("in ")
                            .and_then(|s| s.split(':').next())
                            .filter(|n| functions.contains_key(*n))
                        {
                            (name.to_string(), err)
                        } else if self.bridge && diagnostic.starts_with("verification failed") {
                            if discovery
                                && build.algorithms.len() == 1
                                && (functions.len() == 1 || diagnostic.contains("byte mismatch"))
                            {
                                (build.algorithms.keys().next().unwrap().clone(), err)
                            } else {
                                let query = format!(
                                    "{brief}\n{}\n{diagnostic}\nChoose one faulty function.",
                                    serde_json::to_string(&build.bodies)?
                                );
                                let name = self.request(
                                    "Return only the name of the function to repair.",
                                    query.into(),
                                )?;
                                ensure!(
                                    functions.contains_key(&name),
                                    "invalid repair target: {name}"
                                );
                                (name, err)
                            }
                        } else {
                            return Err(err);
                        }
                    }
                }
            };
            if !self.bridge || attempt == 6 {
                return Err(error);
            }
            self.event(format!("Repairing {name}: {error:#}"));
            let old = build.bodies.remove(&name).unwrap();
            let mut diagnostic = format!("{name}: {error:#}");
            if lex(&old).is_ok_and(|tokens| tokens.windows(3).any(|w| w == ["return", "byte", "("]))
            {
                diagnostic += " The byte function returns zero. Return the numeric result directly and write bytes separately only if requested.";
            }
            build.repairs.push(diagnostic);
            if discovery && build.algorithms.contains_key(&name) {
                expand::retry(self, &brief, &mut build, &name)?;
                continue;
            }
            feedback.insert(
                name,
                format!("\nRejected answer: {old}\nCorrect it: {error:#}"),
            );
        }
        anyhow::bail!("repair limit")
    }
}
