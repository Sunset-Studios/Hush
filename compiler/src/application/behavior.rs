//! Checked application functions lowered through the same register IR as numeric kernels.
use super::*;
use crate::ir::application::Flow;
use serde_json::json;
pub(crate) const PROMPT: &str = include_str!("../../prompts/behavior.md");

#[derive(Serialize, Deserialize)]
pub(crate) struct Lock {
    fingerprint: String,
    program: Flow,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) release: Option<String>,
}
impl Lock {
    pub(super) fn removes(&self) -> bool {
        self.program.removes()
    }
    pub(super) fn events(&self) -> Vec<&str> {
        self.program.events()
    }
    pub(super) fn lower(&self, plan: &canvas::Plan, source: &mut pointers::Source) -> Result<()> {
        self.program.lower(
            &plan.actions.keys().map(String::as_str).collect::<Vec<_>>(),
            source,
        )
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
        let calls = plan.actions.keys().map(String::as_str).collect::<Vec<_>>();
        ensure!(
            !plan.actions.contains_key("skip")
                && !plan.actions.contains_key("remove_last")
                && !plan.actions.contains_key("clear_all")
                && !plan.actions.contains_key("frame"),
            "behavior reserves remove_last, skip, clear_all and frame"
        );
        let fingerprint = hash((PROMPT, batch::RELEASE, text, &calls, package))?;
        let check = |flow: &Flow| -> Result<()> {
            flow.validate(&calls, pool)?;
            let mut source = plan.source()?;
            flow.lower(&calls, &mut source)?;
            if plan.imports.is_empty() {
                source.compile()?;
            }
            Ok(())
        };
        if let Some(lock) = saved.filter(|l| l.fingerprint == fingerprint) {
            check(&lock.program)?;
            return Ok(lock);
        }
        let program = {
            ensure!(self.bridge, "use a model to plan behavior");
            self.event("Planning application events");
            let question = format!("Existing actions: {calls:?}\n{text}");
            let mut targets = calls.clone();
            targets.extend(["clear_all", "skip"]);
            if pool {
                targets.push("remove_last");
            }
            let call = batch::object(
                json!({"call":{"anyOf":[{"enum":targets},{"type":"string","pattern":"^@[a-z][a-z0-9_]{0,39}$"}]},"repeat":{"type":"integer"},"value":{"type":"string"}}),
            );
            let rule = batch::object(
                json!({"event":{"type":"string","pattern":"^[a-z][a-z0-9_]{0,47}$"},"every":{"type":"integer"},"when":{"type":"string"},"actions":batch::list(call,1,16)}),
            );
            self.select_batch(
                PROMPT,
                question,
                batch::object(json!({"rules":batch::list(rule,1,16)})),
                check,
            )?
        };

        Ok(Lock {
            fingerprint,
            program,
            release: None,
        })
    }
}
