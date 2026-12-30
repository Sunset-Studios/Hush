//! Numeric application policies are compiled through the checked typed frontend.
//! Only bounded configuration values enter the native runtime template.
use crate::{Compiler, Program, hash, pointers, read_json, spec::Documents, structured};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use std::path::{Path, PathBuf};

pub const PROMPT: &str = include_str!("../prompts/application.md");

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    width: usize,
    height: usize,
    population: usize,
    radius: f64,
    color: String,
    range: f64,
    #[serde(rename = "move")]
    motion: String,
    force: String,
    impact: String,
}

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

impl Plan {
    fn validate(&self) -> Result<()> {
        ensure!(
            (32..=4096).contains(&self.width) && (32..=4096).contains(&self.height),
            "canvas sides must be 32–4096 pixels"
        );
        ensure!(
            (1..=250000).contains(&self.population)
                && (0.5..=12.0).contains(&self.radius)
                && (0.0..=8192.0).contains(&self.range),
            "invalid population, radius or interaction range"
        );
        ensure!(
            self.color.trim_start_matches('#').len() == 6
                && self
                    .color
                    .trim_start_matches('#')
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit()),
            "expected a six-digit foreground color"
        );
        Ok(())
    }

    fn source(&self) -> Result<pointers::Source> {
        self.validate()?;
        let motion = expression(&self.motion, &["x", "v", "dt"])?;
        let force = expression(&self.force, &["d"])?;
        let impact = expression(&self.impact, &["u"])?;
        let run = format!(
            "double run() {{
            if (input[0] == 1) {{ double d=input[1]; return {force}; }}
            if (input[0] == 2) {{ double u=input[1]; return {impact}; }}
            double x=input[1]; double v=input[2]; double dt=input[3];
            return {motion};
        }}"
        );
        Ok(pointers::Source {
            definitions: Documents::from([("run".into(), run)]),
            workers: 1,
            shared: None,
            data: vec![],
            tests: vec![(
                vec![0, 5, 2, 0].into_iter().map(Number::from).collect(),
                vec![5.into()],
            )],
        })
    }

    pub fn runtime(&self) -> Result<String> {
        let rgb = u32::from_str_radix(self.color.trim_start_matches('#'), 16)?;
        Ok(include_str!("application_runtime.rs.in")
            .replace(
                "/* canvas */",
                &format!("({}, {})", self.width, self.height),
            )
            .replace("/* population */", &self.population.to_string())
            .replace("/* radius */", &format!("{:?}", self.radius))
            .replace("/* range */", &format!("{:?}", self.range))
            .replace(
                "/* contact */",
                &(self.impact.trim().parse::<f64>() != Ok(0.0)).to_string(),
            )
            .replace("/* color */", &format!("{:?}", &rgb.to_be_bytes()[1..])))
    }
}

impl Compiler {
    pub fn application(&mut self, root: &Path, brief: &str) -> Result<PathBuf> {
        let brief = brief.trim();
        ensure!(
            !brief.is_empty(),
            "describe the application in Application.md"
        );
        let fingerprint = hash((PROMPT, brief))?;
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
            let reply = self.request(PROMPT, Value::String(brief.into()))?;
            Snapshot {
                fingerprint,
                plan: structured::decode(&reply).context("invalid application plan")?,
            }
        };
        let source = snapshot.plan.source()?;
        source.validate(&source.definitions)?;
        let bytes = serde_json::to_vec_pretty(&snapshot)?;
        self.inputs
            .insert("Application.md".into(), snapshot.fingerprint);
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
