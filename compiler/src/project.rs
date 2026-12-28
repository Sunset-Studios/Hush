//! Single-document projects. Definitions are independently reusable, while
//! numeric tables are compiled verbatim and never sent to a model.
use crate::{Compiler, Program, hash, read_json, spec::Documents};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::path::Path;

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
    pub fn project(&self, root: &Path, text: &str) -> Result<(Program, Vec<u8>)> {
        let project = Project::parse(text)?;
        let cached = self.cache.join("hushc.lock");
        let path = if self.bridge {
            cached.clone()
        } else {
            root.join("hushc.lock")
        };
        let mut old: Lock = if self.fresh {
            Lock::default()
        } else {
            read_json(&path)?.unwrap_or_default()
        };
        let mut lock = Lock::default();
        let mut definitions = Documents::new();
        let tests = project
            .sections
            .values()
            .flat_map(|s| crate::arrays::number_examples(s))
            .collect::<Vec<_>>();
        ensure!(
            !tests.is_empty(),
            "include an example such as [] gives [42] in a section"
        );
        for (name, section) in &project.sections {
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
                    "no matching hushc.lock definition for '{name}'. Open this project in Hush and send /hushc build."
                );
                self.event(format!("Generating {name}"));
                self.request(prompt, serde_json::Value::String(section.clone()))?
            };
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
        program.validate(&project.sections)?;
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
