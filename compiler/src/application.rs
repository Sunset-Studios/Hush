//! Numeric application policies are compiled through the checked typed frontend.
//! Only bounded configuration values enter the native runtime template.
use crate::{Compiler, Program, hash, pointers, read_json, spec::Documents, structured};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::{Number, Value};
use std::path::{Path, PathBuf};

pub const EXCHANGE: &str = include_str!("../prompts/exchange.md");
pub const PROMPT: &str = include_str!("../prompts/application.md");

pub(crate) mod behavior;
mod bindings;
mod canvas;
mod discovery;
mod foreign;
pub use foreign::Example as ForeignExample;
pub(crate) use foreign::batch;
pub const FOREIGN: &str = include_str!("../prompts/foreign.md");
pub static FOREIGN_MEMORY: std::sync::LazyLock<String> = std::sync::LazyLock::new(|| {
    FOREIGN.replace("exactly these keys", "these required keys")
        + include_str!("../prompts/foreign_memory.md")
});
pub const DISCOVER: &str = include_str!("../prompts/discover_binding.md");
mod packages;
mod spatial;

pub static BINDINGS: std::sync::LazyLock<String> = std::sync::LazyLock::new(bindings::prompt);
pub const CANVAS: &str = include_str!("../prompts/canvas.md");

fn template(implementation: &str) -> String {
    include_str!("application_runtime.rs.in").replace("/* implementation */", implementation)
}

impl Plan {
    pub fn runtime(&self) -> Result<String> {
        let batch = match &self.batch {
            Some(batch) => batch.runtime()?,
            None => String::from(
                "const COLLECTION:Option<(usize,usize)>=None;
                 #[derive(Default)] struct Native; impl Native {fn remove(&self,_:usize){} fn step(&mut self,_: &mut [Row])->Result<(),String>{Ok(())}}",
            ),
        };
        Ok(self
            .plan
            .runtime()?
            .replace("/* batch */", &batch)
            .replace(
                "/* state */",
                &self
                    .behavior
                    .as_ref()
                    .map(behavior::Lock::layout)
                    .transpose()?
                    .unwrap_or_default()
                    .runtime(),
            )
            .replace(
                "/* events */",
                &format!(
                    "{:?}",
                    self.behavior
                        .as_ref()
                        .map(behavior::Lock::events)
                        .unwrap_or_default()
                ),
            )
            .replace(
                "/* window */",
                &bindings::emit(
                    self.bindings.as_ref(),
                    self.discovery.as_ref(),
                    &self.foreign,
                )?,
            ))
    }
}

#[derive(Serialize, Deserialize)]
pub struct Plan {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) behavior: Option<behavior::Lock>,
    fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) batch: Option<batch::Lock>,
    plan: canvas::Plan,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bindings: Option<bindings::Lock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    discovery: Option<discovery::Lock>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    foreign: Vec<foreign::Lock>,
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
    pub fn application(
        &mut self,
        root: &Path,
        name: &str,
        brief: &str,
        features: Option<&str>,
        library: Option<&str>,
        foreign: Option<&str>,
    ) -> Result<PathBuf> {
        let (brief, behavior) = brief
            .split_once("\n## Behavior\n")
            .map_or((brief, None), |(a, b)| (a, Some(b.trim())));
        let (brief, state) = brief
            .split_once("\n## State\n")
            .map_or((brief, None), |(a, b)| (a, Some(b.trim())));
        if let Some(state) = state {
            ensure!(
                !state.is_empty() && behavior.is_some(),
                "describe State before Behavior and supply handlers"
            );
        }
        let brief = brief.trim();
        ensure!(!brief.is_empty(), "describe the application in {name}");
        let canvas = name == "Canvas.md";
        let prompt = if canvas { CANVAS } else { PROMPT };
        let mut saved = if self.fresh {
            None
        } else {
            read_json::<Value>(&self.lock_path(root))?
                .filter(|v| v.get("plan").is_some())
                .map(serde_json::from_value::<Plan>)
                .transpose()?
        };
        let previous = saved.as_mut().and_then(|s| s.behavior.take());
        let mut batch = if canvas && foreign.is_none() {
            self.batch(brief, saved.as_ref().and_then(|s| s.batch.as_ref()))?
        } else {
            None
        };
        let features = features.or_else(|| batch.as_ref().map(|_| brief));
        let locks = if let Some(text) = foreign {
            self.foreign(text, saved.as_ref().map_or(&[], |s| s.foreign.as_slice()))?
        } else {
            vec![]
        };
        let mut imports = std::collections::BTreeSet::new();
        let mut signatures = vec![];
        if canvas {
            for f in locks.iter().filter_map(|l| l.import.as_ref()) {
                ensure!(
                    !matches!(
                        f.name.as_str(),
                        "min" | "max" | "sqrt" | "i" | "tick" | "value" | "dt"
                    ),
                    "reserved callback name {}",
                    f.name
                );
                imports.insert(f.name.clone());
                let args = (0..f.params.len())
                    .map(|i| format!("x{i}"))
                    .collect::<Vec<_>>()
                    .join(",");
                signatures.push(format!("{}({args})", f.name));
            }
        }
        let extended;
        let brief = if signatures.is_empty() {
            brief
        } else {
            extended = format!(
                "Additional numeric functions available in arithmetic expressions: {}. Use these names exactly when requested.\n\n{brief}\n\nCopy the given arithmetic literally. Each init and update value is ONE quoted scalar formula for a single item. Keep i as a variable. Never evaluate formulas into lists, even inside strings.",
                signatures.join(", ")
            );
            &extended
        };
        let fingerprint = if let Some(batch) = &batch {
            hash((prompt, brief, batch))?
        } else if canvas {
            hash((prompt, brief))?
        } else {
            hash((prompt, EXCHANGE, brief))?
        };
        let cached = saved.filter(|s| s.fingerprint == fingerprint);
        let mut snapshot = if let Some(b) = &batch {
            Plan {
                fingerprint,
                plan: b.canvas()?,
                behavior: None,
                batch: None,
                bindings: cached.and_then(|c| c.bindings),
                discovery: None,
                foreign: vec![],
            }
        } else if let Some(saved) = cached {
            self.event("Reusing application");
            saved
        } else {
            ensure!(self.bridge, "use --model NAME or send /hushc build in Hush");
            self.event("Planning the 2D application");
            let mut reply = self.request(prompt, Value::String(brief.into()))?;
            Plan {
                behavior: None,
                batch: None,
                bindings: None,
                discovery: None,
                foreign: vec![],
                fingerprint,
                plan: if canvas {
                    let mut attempts = 0;
                    loop {
                        let checked = (|| -> Result<canvas::Plan> {
                            let mut plan = structured::decode::<canvas::Plan>(&reply)
                                .context("invalid canvas plan")?;
                            plan.imports = imports.clone();
                            let source = plan.source()?;
                            source.compile_with(foreign::imports(&locks))?;
                            Ok(plan)
                        })();
                        match checked {
                            Ok(plan) => break plan,
                            Err(error) if attempts < 2 => {
                                attempts += 1;
                                self.event(format!("Repairing canvas expressions: {error:#}"));
                                let previous = reply.chars().take(2400).collect::<String>();
                                let correction = format!(
                                    "{brief}\n\nRejected plan:\n{previous}\nCompiler error: {error:#}\nCorrect the invalid expressions. Return the complete JSON object."
                                );
                                reply = self.request(prompt, Value::String(correction))?;
                            }
                            Err(error) => return Err(error),
                        }
                    }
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
        snapshot.bindings = if let Some(text) = features {
            let text = text.trim();
            ensure!(!text.is_empty(), "describe the requested features");
            let fingerprint = hash((BINDINGS.as_str(), text))?;
            self.inputs
                .insert("Features.md".into(), fingerprint.clone());
            let lock = if let Some(lock) = snapshot
                .bindings
                .take()
                .filter(|l| l.fingerprint == fingerprint)
            {
                lock
            } else {
                ensure!(
                    self.bridge,
                    "use --model NAME or send /hushc build in Hush to select native operations"
                );
                self.event("Selecting native operations");
                let reply = self.request(&BINDINGS, Value::String(text.into()))?;
                bindings::Lock {
                    fingerprint,
                    selection: structured::decode(&reply).context("invalid native operations")?,
                }
            };
            lock.selection.validate(&snapshot.plan)?;
            self.event(format!(
                "Native bindings {}",
                serde_json::to_string(&lock.selection)?
            ));
            Some(lock)
        } else {
            None
        };
        snapshot.discovery = if let Some(text) = library {
            ensure!(
                !snapshot.plan.actions.contains_key("export"),
                "application action shadows export"
            );
            Some(self.discover(text.trim(), snapshot.discovery.take())?)
        } else {
            None
        };
        snapshot.foreign = locks;
        snapshot.plan.imports = imports;
        if let Some(text) = behavior {
            ensure!(!text.is_empty(), "describe the behavior");
            snapshot.behavior = Some(self.behavior(
                text,
                state,
                &snapshot,
                batch.as_ref().map(|b| b.pin.as_str()),
                previous,
            )?);
        }
        if let (Some(b), Some(flow)) = (&mut batch, &mut snapshot.behavior)
            && flow.removes()
        {
            b.bind_release(self, &mut flow.release)?;
        }
        snapshot.batch = batch;
        let mut source = snapshot.plan.source()?;
        if let Some(flow) = &snapshot.behavior {
            flow.lower(&snapshot.plan, &mut source)?;
        }
        if let Some(batch) = &snapshot.batch {
            batch.graphics(&mut source)?;
        }
        source.validate(&source.definitions)?;
        let bytes = serde_json::to_vec_pretty(&snapshot)?;
        self.inputs
            .insert(name.into(), snapshot.fingerprint.clone());
        self.event(format!(
            "Application {}",
            serde_json::to_string(&snapshot.plan)?
        ));
        self.application = Some(snapshot);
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
