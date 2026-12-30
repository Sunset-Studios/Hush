//! Numeric application policies are compiled through the checked typed frontend.
//! Only bounded configuration values enter the native runtime template.
use crate::{Compiler, Program, hash, pointers, read_json, spec::Documents, structured};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use std::path::{Path, PathBuf};

pub const EXCHANGE: &str = include_str!("../prompts/exchange.md");
pub const PROMPT: &str = include_str!("../prompts/application.md");

mod canvas;
mod spatial;
pub const CANVAS: &str = include_str!("../prompts/canvas.md");

fn template(implementation: &str) -> String {
    include_str!("application_runtime.rs.in")
        .replace("/* implementation */", implementation)
        .replace("/* window */", include_str!("application/window.rs.in"))
}

pub use canvas::Plan;

#[derive(Serialize, Deserialize)]
struct Snapshot {
    fingerprint: String,
    plan: Plan,
}

fn expression(text: &str, names: &[&str]) -> Result<String> {
    ensure!(
        text.len() <= 200 && !text.contains("//") && !text.contains('`'),
        "invalid application expression"
    );
    let tokens = pointers::lex(text)?;
    ensure!(!tokens.is_empty(), "missing expression");
    for token in &tokens {
        ensure!(
            names.contains(&token.as_str())
                || matches!(token.as_str(), "+" | "-" | "*" | "/" | "(" | ")")
                || token.parse::<f64>().is_ok_and(f64::is_finite),
            "unsupported expression token {token}"
        );
    }
    Ok(tokens.join(" "))
}

impl Compiler {
    pub fn application(&mut self, root: &Path, name: &str, brief: &str) -> Result<PathBuf> {
        let brief = brief.trim();
        ensure!(!brief.is_empty(), "describe the application in {name}");
        let canvas = name == "Canvas.md";
        let prompt = if canvas { CANVAS } else { PROMPT };
        let fingerprint = if canvas {
            hash((prompt, brief))?
        } else {
            hash((prompt, EXCHANGE, brief))?
        };
        let cached = if self.fresh {
            None
        } else {
            read_json::<Value>(&self.lock_path(root))?
                .filter(|v| v.get("fingerprint").and_then(Value::as_str) == Some(&fingerprint))
                .map(serde_json::from_value::<Snapshot>)
                .transpose()?
        };
        let snapshot = if let Some(saved) = cached {
            self.event("Reusing application");
            saved
        } else {
            ensure!(self.bridge, "use --model NAME or send /hushc build in Hush");
            self.event("Planning the 2D application");
            let reply = self.request(prompt, Value::String(brief.into()))?;
            Snapshot {
                fingerprint,
                plan: if canvas {
                    structured::decode(&reply).context("invalid canvas plan")?
                } else {
                    let mut plan = structured::decode::<spatial::Plan>(&reply)
                        .context("invalid spatial plan")?;
                    if let Some(question) = plan.review(brief) {
                        self.event("Checking the latest instruction for pair exchanges");
                        let review = self.request(EXCHANGE, Value::String(question))?;
                        plan.resolve(&review)?;
                    }
                    plan.expand()?
                },
            }
        };
        let source = snapshot.plan.source()?;
        source.validate(&source.definitions)?;
        let bytes = serde_json::to_vec_pretty(&snapshot)?;
        self.inputs.insert(name.into(), snapshot.fingerprint);
        self.event(format!(
            "Application {}",
            serde_json::to_string(&snapshot.plan)?
        ));
        self.application = Some(snapshot.plan);
        self.publish(
            root,
            Program {
                name: "program".into(),
                pointer: Some(source),
                ..Default::default()
            },
            Some(bytes),
            "",
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn input_is_limited_to_numeric_policy_expressions() {
        for value in [
            "x; return 7",
            "input[1]",
            "v++",
            "d // hidden",
            "alloc(B)",
            "NaN",
            "d*dt",
        ] {
            assert!(expression(value, &["d"]).is_err(), "{value}");
        }
        assert!(expression("12 / (d*d)", &["d"]).is_ok());
    }
}
