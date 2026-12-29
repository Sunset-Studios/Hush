//! Plan a single interface at a time. Each candidate owns a snapshot so that
//! a failed descendant can invalidate a decision without leaking declarations.
use super::*;

pub(super) const SIZE: &str = include_str!("../../../prompts/granularity.md");
pub(super) const OUTER: &str = include_str!("../../../prompts/expand.md");
pub(super) const SUBTASK: &str = include_str!("../../../prompts/subtask.md");
pub(super) const INNER: &str = include_str!("../../../prompts/refine.md");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Helper {
    signature: String,
    purpose: String,
}

#[derive(Default, Deserialize)]
#[serde(default, deny_unknown_fields)]
struct Step {
    signature: Option<String>,
    purpose: Option<String>,
    records: Vec<String>,
    helpers: Vec<Helper>,
}

fn extend(
    build: &mut Build,
    index: usize,
    proposal: &str,
    item: Option<&str>,
) -> Result<Vec<usize>> {
    // Some models answer a planning question with a stub. Only retain
    // the declared interface and request the actual body independently.
    let mut step: Step = if let Some(description) = item
        && proposal.starts_with("```c\n")
    {
        let signature = proposal
            .trim_start_matches("```c\n")
            .split(['{', ';'])
            .next()
            .context("missing signature")?
            .trim();
        Step {
            signature: Some(signature.into()),
            purpose: Some(description.into()),
            ..Step::default()
        }
    } else {
        serde_json::from_str(proposal)?
    };
    if let Some(signature) = step.signature {
        step.helpers.insert(
            0,
            Helper {
                signature,
                purpose: step.purpose.context("missing helper purpose")?,
            },
        );
    } else {
        ensure!(step.purpose.is_none(), "missing helper signature");
    }
    build.plan.records.extend(step.records);
    let mut children = vec![];
    for h in step.helpers {
        let c = Contract {
            signature: h.signature.trim().trim_end_matches(';').to_owned(),
            purpose: h.purpose,
            calls: vec![],
        };
        let key = c.name()?;
        build.plan.functions[index].calls.push(key);
        children.push(build.plan.functions.len());
        build.plan.functions.push(c);
    }
    build.plan.order()?;
    Ok(children)
}

fn check_partial(build: &Build) -> Result<()> {
    let mut definitions = build.plan.layouts();
    for f in &build.plan.functions {
        let name = f.name()?;
        let code = build
            .bodies
            .get(&name)
            .cloned()
            .unwrap_or_else(|| format!("{} {{}}", f.signature));
        definitions.insert(name, code);
    }
    Source {
        definitions,
        data: vec![],
        tests: vec![],
        workers: 1,
        shared: None,
    }
    .compile()?;
    Ok(())
}

struct Search<'a> {
    compiler: &'a Compiler,
    details: Option<&'a str>,
    overview: &'a str,
    remaining: usize,
    repairs: Vec<String>,
}

impl Search<'_> {
    fn request(&mut self, system: &str, query: String) -> Result<String> {
        ensure!(self.remaining > 0, "planning request limit");
        self.remaining -= 1;
        self.compiler.request(system, query.into())
    }

    fn implement(&mut self, build: &mut Build, index: usize, children: &[usize]) -> Result<()> {
        let f = &build.plan.functions[index];
        let name = f.name()?;
        let mut prompt = if children.is_empty() {
            self.details.unwrap_or(self.overview)
        } else {
            self.overview
        }
        .to_owned();
        prompt += &format!(
            "\n{}\nImplement only {}\n{}",
            build.plan.records.join("\n"),
            f.signature,
            f.purpose
        );
        for &i in children {
            let h = &build.plan.functions[i];
            prompt += &format!(
                "\nCall this existing helper: {}. {} Do not implement its work yourself.",
                h.signature, h.purpose
            );
        }
        if children.is_empty() {
            prompt += "\nUse byte(value) once per output byte. Never assign to data or input. Use if for absolute values. Return the number of items processed if counting items. No arrays or extra functions.";
        }
        let mut query = prompt.clone();
        let mut system = BODY;
        for attempt in 0..3 {
            let body = self.request(system, query)?;
            let result = build.plan.functions[index].check(&body).and_then(|_| {
                build.bodies.insert(name.clone(), body.clone());
                check_partial(build)
            });
            match result {
                Ok(()) => return Ok(()),
                Err(e) if attempt < 2 => {
                    build.bodies.remove(&name);
                    self.repairs.push(format!("{name}: {e:#}"));
                    system = BODY;
                    query = format!("{prompt}\nRejected: {body}\nCorrect: {e:#}");
                    if format!("{e:#}").contains("is read-only")
                        && lex(&body)?.windows(3).any(|w| w == ["=", "byte", "("])
                    {
                        system = "Edit the supplied C function. Return only the entire corrected function. Preserve its signature and all calculations. The byte function writes directly to the output stream. It must be called as a standalone statement.";
                        query = format!(
                            "Remove every assignment prefix before byte calls. Delete the left-hand side and equals sign, keeping the byte calls and their arguments exactly as written. Never write to a read-only array.\n{body}"
                        );
                    }
                }
                Err(e) => return Err(e),
            }
        }
        anyhow::bail!("implementation failed")
    }

    fn solve(&mut self, base: &Build, index: usize, depth: usize) -> Result<Build> {
        ensure!(depth <= 6, "decomposition too deep");
        let f = &base.plan.functions[index];
        let name = f.name()?;
        self.compiler
            .event(format!("Planning {name} at depth {depth}"));
        let (system, prompt, item) = match (depth, self.details) {
            (0, _) => (OUTER, self.overview.to_owned(), None),
            (1, Some(details)) => {
                let description = details
                    .split_once("\n\n")
                    .map_or(details, |(first, _)| first);
                (INNER, description.to_owned(), Some(description))
            }
            _ => {
                let size = self.request(SIZE, f.purpose.clone())?;
                if size.trim().eq_ignore_ascii_case("one") {
                    let mut leaf = base.clone();
                    match self.implement(&mut leaf, index, &[]) {
                        Ok(()) => return Ok(leaf),
                        Err(e) => self.repairs.push(format!("{name}: {e:#}")),
                    }
                }
                (SUBTASK, format!("Current task: {}", f.purpose), None)
            }
        };
        let mut query = prompt.clone();
        for attempt in 0..3 {
            let proposal = self.request(system, query)?;
            let mut next = base.clone();
            let result = extend(&mut next, index, &proposal, item).and_then(|children| {
                self.implement(&mut next, index, &children)?;
                for child in children {
                    next = self.solve(&next, child, depth + 1)?;
                }
                Ok(next)
            });
            match result {
                Ok(b) => return Ok(b),
                Err(e) if attempt < 2 && self.remaining > 0 => {
                    self.repairs.push(format!("{name}: {e:#}"));
                    self.compiler.event(format!("Replanning {name}: {e:#}"));
                    query = format!(
                        "{prompt}\nRejected plan: {proposal}\nRevise this interface: {e:#}"
                    );
                }
                Err(e) => return Err(e).with_context(|| format!("cannot implement {name}")),
            }
        }
        anyhow::bail!("planning failed")
    }
}

pub(super) fn plan(compiler: &Compiler, brief: &str, fingerprint: String) -> Result<Build> {
    let (overview, details) = brief
        .split_once("\n\n## Details\n")
        .map_or((brief, None), |(outer, inner)| (outer, Some(inner.trim())));
    ensure!(
        !overview.is_empty() && details != Some(""),
        "empty goal or details"
    );
    let mut search = Search {
        compiler,
        details,
        overview,
        remaining: 48,
        repairs: vec![],
    };
    let initial = Build {
        fingerprint,
        plan: Plan {
            records: vec![],
            functions: vec![Contract {
                signature: "int run()".into(),
                purpose: "Implement the top-level operation.".into(),
                calls: vec![],
            }],
        },
        bodies: Documents::new(),
        repairs: vec![],
    };
    let mut build = search.solve(&initial, 0, 0)?;
    build.repairs = search.repairs;
    Ok(build)
}
