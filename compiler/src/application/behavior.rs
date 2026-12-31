//! Checked application functions lowered through the same register IR as numeric kernels.
use super::*;
use crate::ir::application::{Flow, Layout};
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
    pub(super) fn layout(&self) -> Result<Layout<'_>> {
        Layout::new(&self.program.records)
    }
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
            &plan.imports,
            &plan.init.keys().map(String::as_str).collect::<Vec<_>>(),
        )
    }
}
impl Compiler {
    pub(super) fn behavior(
        &self,
        text: &str,
        state: Option<&str>,
        app: &Plan,
        package: Option<&str>,
        saved: Option<Lock>,
    ) -> Result<Lock> {
        let plan = &app.plan;
        let pool = package.is_some();
        let fields = plan.init.keys().map(String::as_str).collect::<Vec<_>>();
        let calls = plan.actions.keys().map(String::as_str).collect::<Vec<_>>();
        ensure!(
            !plan.actions.contains_key("skip")
                && !plan.actions.contains_key("remove_last")
                && !plan.actions.contains_key("clear_all")
                && !plan.actions.contains_key("frame"),
            "behavior reserves remove_last, skip, clear_all and frame"
        );
        let fingerprint = hash((PROMPT, batch::RELEASE, text, &calls, package))?;
        let imports = app.imports();
        let fingerprint = if state.is_some() || !imports.is_empty() {
            hash((&fingerprint, state, &imports, &fields))?
        } else {
            fingerprint
        };
        let check = |flow: &Flow| -> Result<()> {
            ensure!(
                flow.records.is_empty() == state.is_none(),
                "expected records exactly when State is specified"
            );
            flow.validate(&calls, pool)?;
            let mut source = plan.source()?;
            flow.lower(&calls, &mut source, &plan.imports, &fields)?;
            source.compile_with(imports.clone())?;
            Ok(())
        };
        if let Some(lock) = saved.filter(|l| l.fingerprint == fingerprint) {
            check(&lock.program)?;
            return Ok(lock);
        }
        let program = {
            ensure!(self.bridge, "use a model to plan behavior");
            self.event("Planning application events");
            let mut question = format!("Existing actions: {calls:?}\n{text}");
            let mut targets = calls.clone();
            targets.extend(["clear_all", "skip"]);
            if pool {
                targets.push("remove_last");
            }
            let mut choices =
                json!([{"enum":targets},{"type":"string","pattern":"^@[a-z][a-z0-9_]{0,39}$"}]);
            if !imports.is_empty() {
                for f in imports.values() {
                    question += &format!(
                        "\nAvailable numeric function {} with {} arguments in conditions and values.",
                        f.name,
                        f.params.len()
                    );
                }
            }
            let mut properties = json!({});
            if let Some(state) = state {
                question += &format!(
                    "\nState: {state}\nInclude records with name and fields. Each field has name, kind (int, real or bool), and numeric initial (0 or 1 for bool). Read record.field in when and value. Write using call set.record.field with value equal to the new expression. input is real. Use integers for int fields. Assignments are visible immediately to later actions and rules. For optional read-only access to the first and last active items at event entry, check count > 0 and use first.field or last.field. Available item fields: {fields:?}. Never name a record first or last."
                );
                let id = json!({"type":"string","pattern":"^[a-z][a-z0-9_]{0,31}$"});
                let field = batch::object(
                    json!({"name":id,"kind":{"enum":["int","real","bool"]},"initial":{"type":"number"}}),
                );
                let record = batch::object(json!({"name":id,"fields":batch::list(field,1,8)}));
                properties["records"] = batch::list(record, 1, 8);
                choices.as_array_mut().unwrap().push(json!({"type":"string","pattern":"^set[.][a-z][a-z0-9_]{0,31}[.][a-z][a-z0-9_]{0,31}$"}));
            }
            let call = batch::object(
                json!({"call":{"anyOf":choices},"repeat":{"type":"integer"},"value":{"type":"string"}}),
            );
            let rule = batch::object(
                json!({"event":{"type":"string","pattern":"^[a-z][a-z0-9_]{0,47}$"},"every":{"type":"integer"},"when":{"type":"string"},"actions":batch::list(call,1,16)}),
            );
            properties["rules"] = batch::list(rule, 1, 16);
            self.select_batch(PROMPT, question, batch::object(properties), check)?
        };

        Ok(Lock {
            fingerprint,
            program,
            release: None,
        })
    }
}
