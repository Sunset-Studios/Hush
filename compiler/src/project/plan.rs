//! Resolve a brief into independently translated sections. Plans never supply
//! executable text, file paths, acceptance cases or numeric table entries.
use super::{Compiler, Definition, Documents, Lock, Program, Project, hash, read_json};
use crate::{identifier, pointers::lex};
use anyhow::{Context, Result, ensure};
use serde::Deserialize;
use std::{collections::BTreeMap, path::Path};

const DESIGN: &str = include_str!("../../prompts/plan.md");
const COMPOSE: &str = include_str!("../../prompts/compose.md");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Design {
    helpers: Vec<Helper>,
    run: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Helper {
    name: String,
    purpose: String,
}

impl Design {
    fn sections(&self, brief: &str) -> Result<Documents> {
        ensure!(
            (1..=4).contains(&self.helpers.len()) && !self.run.trim().is_empty(),
            "expected a reduction and 1–4 scalar helpers"
        );
        let mut sections = Documents::new();
        let mut calls = String::new();
        for Helper { name, purpose } in &self.helpers {
            ensure!(
                identifier(name)
                    && !matches!(
                        name.as_str(),
                        "run"
                            | "min"
                            | "max"
                            | "byte"
                            | "abs"
                            | "sqrt"
                            | "alloc"
                            | "length"
                            | "input"
                    )
                    && !sections.contains_key(name)
                    && !purpose.trim().is_empty(),
                "invalid helper {name}"
            );
            sections.insert(
                name.clone(),
                format!(
                    "Define only the integer function {name} with one integer argument x. {purpose}"
                ),
            );
            calls.push_str(&format!(
                " Call {name} with one integer argument. {purpose}"
            ));
        }
        sections.insert("run".into(),format!("{brief}\nDefine only the integer function run with no arguments. Read integers from global input using global length. Do not define helpers here. Available helper functions:{calls}\n{}",self.run));
        Ok(sections)
    }

    fn check(&self, code: &Documents) -> Result<()> {
        ensure!(code.len() > 1, "run must call a planned helper");
        for name in code.keys() {
            let t = lex(&code[name])?;
            let run = name == "run";
            ensure!(
                t.first().is_some_and(|s| s == "int")
                    && t.get(1) == Some(name)
                    && t.get(2).is_some_and(|v| v == "("),
                "wrong signature for {name}"
            );
            let end = t
                .iter()
                .position(|s| s == ")")
                .context("missing parameter list")?;
            ensure!(
                end >= 3
                    && (if run {
                        end == 3 || (end == 4 && t[3] == "void")
                    } else {
                        end == 5
                            && t[3] == "int"
                            && !t.iter().any(|s| s == "input" || s == "length")
                    }),
                "wrong parameters or array access in {name}"
            );
            let mut depth = 0i32;
            for (i, token) in t.iter().enumerate().skip(end + 1) {
                depth += match token.as_str() {
                    "{" => 1,
                    "}" => -1,
                    _ => 0,
                };
                ensure!(
                    depth > 0 || (depth == 0 && i + 1 == t.len()),
                    "expected one body for {name}"
                );
            }
            ensure!(depth == 0 && t.len() > end + 1, "missing function body");
        }
        Ok(())
    }
}

#[derive(Default)]
struct Library<'a> {
    catalog: String,
    roles: BTreeMap<&'a str, BTreeMap<&'a str, &'a str>>,
}

impl<'a> Library<'a> {
    fn parse(text: &'a str) -> Result<Self> {
        let mut lib = Self::default();
        for item in text
            .strip_prefix("# ")
            .context("expected # role option - description")?
            .split("\n# ")
        {
            let (title, body) = item.split_once('\n').unwrap_or((item, ""));
            let (role, choice) = title.split_once(' ').context("missing role")?;
            let (key, _) = choice.split_once(" - ").context("missing description")?;
            ensure!(
                identifier(role) && role != "workers" && identifier(key),
                "invalid role or option"
            );
            let options = lib.roles.entry(role).or_default();
            if options.is_empty() {
                lib.catalog.push_str(&format!("{role}:\n"));
            }
            ensure!(
                options.insert(key, body).is_none(),
                "duplicate {role} option"
            );
            lib.catalog.push_str(&format!("  {choice}\n"));
        }
        Ok(lib)
    }

    fn select(&self, plan: &str) -> Result<String> {
        let mut answers: BTreeMap<String, serde_json::Value> = serde_json::from_str(plan)?;
        let n = answers
            .remove("workers")
            .and_then(|v| v.as_u64())
            .context("missing worker count")?;
        let mut text = format!("## Workers\n{n}\n");
        for (role, options) in &self.roles {
            let name = answers
                .remove(*role)
                .with_context(|| format!("missing role {role}"))?;
            let body = name
                .as_str()
                .and_then(|s| options.get(s))
                .with_context(|| format!("unknown {role} option {name}"))?;
            ensure!(
                !body
                    .lines()
                    .any(|line| matches!(line.trim(), "## Examples" | "## Data" | "## @plan")),
                "reserved component section"
            );
            text.push_str(body);
            text.push('\n');
        }
        ensure!(answers.is_empty(), "unexpected choices");
        Ok(text)
    }
}

impl Compiler {
    pub fn brief(&self, root: &Path, docs: &Documents) -> Result<(Program, Vec<u8>)> {
        ensure!(
            docs.keys()
                .all(|k| matches!(k.as_str(), "Brief.md" | "Library.md")),
            "use Brief.md with an optional Library.md"
        );
        let normalized = docs["Brief.md"].replace("\r\n", "\n");
        let (goal, tail) = normalized
            .split_once("\n## Examples\n")
            .context("include ## Examples in Brief.md")?;
        let goal = goal.trim();
        let cases = Project::parse(&format!("## Examples\n{tail}"))?;
        ensure!(
            !goal.is_empty()
                && cases.sections.len() == 1
                && cases.sections.contains_key("Examples")
                && !crate::arrays::number_examples::<serde_json::Number>(
                    &cases.sections["Examples"]
                )
                .is_empty(),
            "provide a goal and example input/output pairs"
        );
        let source = docs.get("Library.md").map(|s| s.replace("\r\n", "\n"));
        let library = source.as_deref().map(Library::parse).transpose()?;
        let (system, input) = if let Some(lib) = &library {
            (COMPOSE, format!("{goal}\n\nCatalog:\n{}", lib.catalog))
        } else {
            (DESIGN, goal.to_owned())
        };
        let fingerprint = hash((system, &input))?;
        let path = if self.bridge { &self.cache } else { root }.join("hushc.lock");
        let mut previous: Lock = if self.fresh {
            Lock::new()
        } else {
            read_json(&path)?.unwrap_or_default()
        };
        let code = if let Some(old) = previous
            .remove("@plan")
            .filter(|d| d.fingerprint == fingerprint)
        {
            old.code
        } else {
            ensure!(self.bridge, "open the brief in Hush and send /hushc build");
            self.event("Planning Brief.md");
            self.request(system, input.into())?
        };
        let mut project = cases;
        let mut design = None;
        if let Some(lib) = library {
            let selected = Project::parse(&lib.select(&code)?)?;
            project.workers = selected.workers;
            project.shared = selected.shared;
            project.sections.extend(selected.sections);
        } else {
            ensure!(
                project.data.is_empty(),
                "standalone briefs use the input array"
            );
            let plan: Design = serde_json::from_str(&code)?;
            project.sections.extend(plan.sections(goal)?);
            design = Some(plan);
        }
        let result = self.generate(
            root,
            project,
            Some(Definition { fingerprint, code }),
            design.is_some(),
        )?;
        if let Some(plan) = design {
            plan.check(&result.0.pointer.as_ref().unwrap().definitions)?;
        }
        Ok(result)
    }
}
