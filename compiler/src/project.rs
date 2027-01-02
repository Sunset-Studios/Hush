//! Section-based projects. Definitions are independently reusable, while
//! numeric tables are compiled verbatim and never sent to a model.
use crate::{Compiler, Program, hash, read_json, spec::Documents};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

mod kernel;
mod plan;
mod synthesis;
mod task;

const PROMPT: &str = include_str!("../prompts/sections.md");

#[derive(Serialize, Deserialize)]
struct Definition {
    fingerprint: String,
    code: String,
}

type Lock = BTreeMap<String, Definition>;

#[derive(Default)]
struct Project {
    sections: Documents,
    data: Vec<f64>,
    workers: usize,
    shared: Option<String>,
}

impl Project {
    fn parse(text: &str) -> Result<Self> {
        let mut project = Self::default();
        let mut heading = None;
        let mut table = false;
        let mut has_data = false;
        let mut width = None;
        for line in text.lines() {
            if let Some(name) = line.strip_prefix("## ") {
                let name = name.trim();
                ensure!(
                    !name.is_empty() && name.len() <= 128,
                    "invalid section heading"
                );
                table = name == "Data";
                if table {
                    ensure!(!has_data, "duplicate Data section");
                    has_data = true;
                    heading = None;
                } else {
                    ensure!(
                        project.sections.len() < 48
                            && project
                                .sections
                                .insert(name.to_owned(), String::new())
                                .is_none(),
                        "duplicate or excess section {name}"
                    );
                    heading = Some(name);
                }
            } else if let Some(section) = heading {
                let body = project.sections.get_mut(section).unwrap();
                body.push_str(line);
                body.push('\n');
            } else if table && line.trim_start().starts_with('|') {
                let cells = line
                    .trim()
                    .trim_matches('|')
                    .split('|')
                    .map(str::trim)
                    .collect::<Vec<_>>();
                if width.is_none() {
                    width = Some(cells.len());
                    continue;
                }
                ensure!(width == Some(cells.len()), "inconsistent row width in Data");
                if cells
                    .iter()
                    .all(|v| v.trim_matches(':').chars().all(|c| c == '-'))
                {
                    continue;
                }
                for cell in cells {
                    let value = cell
                        .parse::<f64>()
                        .with_context(|| format!("invalid number {cell} in Data"))?;
                    ensure!(
                        value.is_finite() && project.data.len() < 16384,
                        "invalid or excess table data"
                    );
                    project.data.push(value);
                }
            }
        }
        project.shared = project
            .sections
            .remove("Shared")
            .map(|s| s.trim().to_owned());
        project.workers = match project.sections.remove("Workers") {
            Some(value) => value
                .trim()
                .parse()
                .context("Workers needs an integer from 1 to 8")?,
            None => 1,
        };
        ensure!((1..=8).contains(&project.workers), "Workers must be 1 to 8");
        ensure!(
            !project.sections.is_empty(),
            "add a ## heading for each definition in Project.md"
        );
        ensure!(
            !has_data || !project.data.is_empty(),
            "Data needs a Markdown table with at least one numeric row"
        );
        for (name, section) in &mut project.sections {
            *section = section.trim().to_owned();
            ensure!(!section.is_empty(), "empty section {name}");
        }
        Ok(project)
    }
}

impl Compiler {
    pub fn project(&mut self, root: &Path, text: &str) -> Result<(Program, Vec<u8>)> {
        let project = Project::parse(text)?;
        if project.sections.contains_key("Synthesize") {
            return self.synthesize(root, project);
        }
        if project
            .sections
            .keys()
            .any(|key| key.starts_with("Compete ") || key == "Optimize")
        {
            return self.compete(root, project);
        }
        self.generate(root, project, None, false)
    }

    fn generate(
        &self,
        root: &Path,
        project: Project,
        plan: Option<Definition>,
        demand: bool,
    ) -> Result<(Program, Vec<u8>)> {
        let path = self.lock_path(root);
        let mut old: Lock = if self.fresh {
            Lock::default()
        } else {
            read_json(&path)?.unwrap_or_default()
        };
        let mut lock = Lock::default();
        let planned = plan.is_some();
        if let Some(entry) = plan {
            lock.insert("@plan".to_owned(), entry);
        }
        let mut definitions = Documents::new();
        let tests = project
            .sections
            .iter()
            .filter(|(key, _)| !planned || *key == "Examples")
            .flat_map(|(_, s)| crate::arrays::number_examples(s))
            .collect::<Vec<_>>();
        ensure!(
            !tests.is_empty(),
            "include an example such as [] gives [42] in a section"
        );
        let mut sections = project.sections;
        if planned {
            sections.remove("Examples");
        }
        let mut order = sections.keys().cloned().collect::<Vec<_>>();
        if demand {
            order.sort_by_key(|name| name != "run");
        }
        let mut calls = Vec::new();
        for key in order {
            if demand && key != "run" && !calls.windows(2).any(|w| w[0] == key && w[1] == "(") {
                self.event(format!("Skipping unused proposal {key}"));
                sections.remove(&key);
                continue;
            }
            let (name, section) = sections.get_key_value(&key).unwrap();

            let prompt = if section.split(|c: char| !c.is_alphabetic()).any(|word| {
                ["pointer", "pointers", "structure"]
                    .iter()
                    .any(|term| word.eq_ignore_ascii_case(term))
            }) {
                crate::pointers::NUMERIC
            } else {
                PROMPT
            };
            let fingerprint = hash((prompt, section))?;
            let code = if let Some(previous) =
                old.remove(name).filter(|d| d.fingerprint == fingerprint)
            {
                self.event(format!("Reusing {name}"));
                previous.code
            } else {
                ensure!(
                    self.bridge,
                    "no matching hushc.lock definition for '{name}'. Use --model NAME or open this project in Hush and send /hushc build."
                );
                self.event(format!("Generating {name}"));
                self.request(prompt, serde_json::Value::String(section.clone()))?
            };
            if demand && name == "run" {
                calls = crate::pointers::lex(&code)?;
            }
            lock.insert(
                name.clone(),
                Definition {
                    fingerprint,
                    code: code.clone(),
                },
            );
            definitions.insert(name.clone(), code);
        }
        let program = Program {
            name: "program".into(),
            pointer: Some(crate::pointers::Source {
                definitions,
                tests,
                data: project.data,
                workers: project.workers,
                shared: project.shared,
            }),
            ..Default::default()
        };
        program.validate(&sections)?;
        Ok((program, serde_json::to_vec_pretty(&lock)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn workers_are_local_metadata() {
        let body = "## Entry\nReturn the integer zero.\n";
        assert_eq!(Project::parse(body).unwrap().workers, 1);
        let project = Project::parse(&format!("{body}## Workers\n4")).unwrap();
        assert_eq!(project.workers, 4);
        assert_eq!(project.sections.len(), 1);
        for bad in ["", "0", "9", "-1", "1.5", "2\n## Workers\n3"] {
            assert!(Project::parse(&format!("{body}## Workers\n{bad}")).is_err());
        }
    }
}
