//! A short numeric brief has one public result. Ask for examples separately so
//! generated tests cannot bias the implementation or reveal independent checks.
use crate::{Compiler, Program, hash, pointers::Source, read_json, spec::Documents, structured};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use std::path::{Path, PathBuf};

pub const CASES: &str = include_str!("../prompts/prose_cases.md");
const BODY: &str = include_str!("../prompts/prose.md");

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Example {
    input: Vec<Number>,
    result: Number,
}

#[derive(Serialize, Deserialize)]
struct Examples {
    examples: Vec<Example>,
}

#[derive(Serialize, Deserialize)]
struct Answer {
    fingerprint: String,
    examples: Vec<Example>,
    code: String,
}

pub fn brief(docs: &Documents, single_file: bool) -> Option<(&str, &str)> {
    let (name, text) = docs.first_key_value()?;
    if docs.len() != 1
        || (!single_file && !matches!(name.as_str(), "Goal.md" | "Project.md"))
        || matches!(
            name.as_str(),
            "Task.md" | "Grid.md" | "Brief.md" | "Interface.md"
        )
        || text.trim_start().starts_with("# Program ")
        || text
            .lines()
            .any(|line| line.trim_start().starts_with("## "))
    {
        return None;
    }
    Some((name, text))
}

impl Compiler {
    pub fn prose(&self, root: &Path, brief: &str) -> Result<PathBuf> {
        ensure!(
            !brief.is_empty(),
            "describe what the program should do in your Markdown file"
        );
        let brief = brief.trim();
        let fingerprint = hash((CASES, BODY, brief))?;
        let cached = if self.fresh {
            None
        } else {
            read_json::<Value>(&self.lock_path(root))?
                .filter(|v| v.get("fingerprint").and_then(Value::as_str) == Some(&fingerprint))
                .map(serde_json::from_value::<Answer>)
                .transpose()?
        };
        let answer = if let Some(saved) = cached {
            self.event("Reusing the description and its examples");
            saved
        } else {
            ensure!(
                self.bridge,
                "this description needs a model. Use --model NAME or send /hushc build in Hush"
            );
            let written = crate::arrays::number_examples::<Number>(brief);
            let examples = if written.is_empty() {
                self.event("Reading examples from your description");
                let reply = self.request(CASES, Value::String(brief.into()))?;
                let cases: Examples = structured::decode(&reply).context(
                    "could not interpret the examples. Include a specific input and result in your description"
                )?;
                cases.examples
            } else {
                written
                    .into_iter()
                    .map(|(input, result)| {
                        ensure!(result.len() == 1, "each example needs one numeric result");
                        Ok(Example {
                            input,
                            result: result[0].clone(),
                        })
                    })
                    .collect::<Result<_>>()?
            };
            ensure!(
                (1..=128).contains(&examples.len()),
                "give at least one example with a numeric result"
            );
            self.event("Generating the program");
            let code = self.request(BODY, Value::String(brief.into()))?;
            Answer {
                fingerprint,
                examples,
                code,
            }
        };
        let lock = serde_json::to_vec_pretty(&answer)?;
        let tests = answer
            .examples
            .into_iter()
            .map(|e| (e.input, vec![e.result]))
            .collect();
        let source = Source {
            definitions: Documents::from([("run".into(), answer.code)]),
            tests,
            data: vec![],
            workers: 1,
            shared: None,
        };
        source.validate(&source.definitions)?;
        for (input, result) in &source.tests {
            self.event(format!(
                "Example {} gives {}",
                serde_json::to_string(input)?,
                result[0]
            ));
        }
        let program = Program {
            name: "program".into(),
            pointer: Some(source),
            ..Default::default()
        };
        self.publish(root, program, Some(lock), "")
    }
}
