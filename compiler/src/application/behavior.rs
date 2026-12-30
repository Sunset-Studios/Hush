//! Bounded event programs. Calls can target only the original numeric callbacks.
use super::*;
use serde_json::json;
pub(crate) const PROMPT: &str = include_str!("../../prompts/behavior.md");

#[derive(Serialize, Deserialize)]
pub(crate) struct Lock {
    fingerprint: String,
    program: Flow,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) release: Option<String>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Flow {
    rules: Vec<Rule>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    event: String,
    every: u32,
    when: Guard,
    actions: Vec<Call>,
}
#[derive(Serialize, Deserialize, PartialEq, Debug)]
#[serde(rename_all = "lowercase")]
enum Guard {
    Always,
    Empty,
    Active,
    Full,
    Signal,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    call: String,
    value: Value,
}

impl Flow {
    fn validate(&self, plan: &canvas::Plan, pool: bool) -> Result<()> {
        ensure!((1..=16).contains(&self.rules.len()), "expected 1–16 rules");
        for r in &self.rules {
            let frame = r.event == "frame";
            ensure!(
                crate::identifier(&r.event)
                    && !plan.actions.contains_key(&r.event)
                    && !matches!(
                        r.event.as_str(),
                        "quit"
                            | "reset"
                            | "pause"
                            | "reload"
                            | "step"
                            | "load"
                            | "save"
                            | "export"
                            | "screenshot"
                    ),
                "invalid or reserved event {}",
                r.event
            );
            ensure!(
                (1..=1_000_000).contains(&r.every) && (frame || r.every == 1),
                "invalid event period"
            );
            ensure!(
                pool || r.when == Guard::Always,
                "collection condition requires a native pool"
            );
            ensure!((1..=16).contains(&r.actions.len()), "expected 1–16 actions");
            for a in &r.actions {
                ensure!(
                    plan.actions.contains_key(&a.call)
                        || a.call == "clear_all"
                        || (pool && a.call == "remove_last")
                        || (frame && a.call == "skip"),
                    "invalid call {}",
                    a.call
                );
                ensure!(
                    (!frame && a.value == "input")
                        || a.value
                            .as_f64()
                            .is_some_and(|n| n.is_finite() && n.abs() <= f32::MAX as f64),
                    "invalid argument"
                );
            }
        }
        Ok(())
    }
}
impl Lock {
    pub(super) fn removes(&self) -> bool {
        self.program
            .rules
            .iter()
            .any(|r| r.actions.iter().any(|a| a.call == "remove_last"))
    }
    pub(super) fn emit(&self) -> String {
        let mut s = String::new();
        for r in &self.program.rules {
            s += &format!(
                "Rule {{event:{:?},every:{},guard:Guard::{:?},actions:&[",
                r.event, r.every, r.when
            );
            for a in &r.actions {
                s += &format!("({:?},{:?}),", a.call, a.value.as_f64());
            }
            s += "]},";
        }
        s
    }
}
impl Compiler {
    pub(super) fn behavior(
        &self,
        text: &str,
        plan: &canvas::Plan,
        package: Option<&str>,
        saved: Option<Lock>,
    ) -> Result<Lock> {
        let pool = package.is_some();
        let calls = plan.actions.keys().collect::<Vec<_>>();
        ensure!(
            !plan.actions.contains_key("skip")
                && !plan.actions.contains_key("remove_last")
                && !plan.actions.contains_key("clear_all")
                && !plan.actions.contains_key("frame"),
            "behavior reserves remove_last, skip, clear_all and frame"
        );
        let fingerprint = hash((PROMPT, batch::RELEASE, text, &calls, package))?;
        if let Some(lock) = saved.filter(|l| l.fingerprint == fingerprint) {
            lock.program.validate(plan, pool)?;
            return Ok(lock);
        }
        let program = {
            ensure!(self.bridge, "use a model to plan behavior");
            self.event("Planning application events");
            let question = format!("Existing actions: {calls:?}\n{text}");
            let mut names = calls.into_iter().map(String::as_str).collect::<Vec<_>>();
            names.extend(["clear_all", "skip"]);
            if pool {
                names.push("remove_last");
            }
            let call = batch::object(
                json!({"call":{"enum":names},"value":{"anyOf":[{"type":"number"},{"const":"input"}]}}),
            );
            let rule = batch::object(
                json!({"event":{"type":"string","pattern":"^[a-z][a-z0-9_]{0,47}$"},"every":{"type":"integer"},"when":{"enum":["always","empty","active","full","signal"]},"actions":batch::list(call,1,16)}),
            );
            self.select_batch(
                PROMPT,
                question,
                batch::object(json!({"rules":batch::list(rule,1,16)})),
                |f: &Flow| f.validate(plan, pool),
            )?
        };
        program.validate(plan, pool)?;
        Ok(Lock {
            fingerprint,
            program,
            release: None,
        })
    }
}
