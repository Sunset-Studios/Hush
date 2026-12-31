//! Checked application functions lowered through the same register IR as numeric kernels.
use super::*;
use crate::ir::application::{Flow, Layout, Record};
use serde_json::json;
pub(crate) const PROMPT: &str = include_str!("../../prompts/behavior.md");

pub(crate) const ORDER: &str = include_str!("../../prompts/order.md");
pub(crate) const STATE: &str = include_str!("../../prompts/state.md");

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Declarations {
    records: Vec<Record>,
}

// Only explicit, quoted command names are contracts. Leave all other
// event names and the implementation up to the model.
fn commands(text: &str) -> Vec<&str> {
    let mut names = vec![];
    let mut parts = text.split('"');
    while let (Some(before), Some(name)) = (parts.next(), parts.next()) {
        if before
            .split_whitespace()
            .next_back()
            .is_some_and(|w| w.eq_ignore_ascii_case("command"))
            && crate::identifier(name)
        {
            names.push(name);
        }
    }
    names
}

#[derive(Serialize, Deserialize)]
pub(crate) struct Lock {
    fingerprint: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    state_key: Option<String>,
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
        let canvas::Layout::Single(c) = &plan.layout else {
            anyhow::bail!("event handlers require a single collection")
        };
        self.program.lower(
            &c.actions.keys().map(String::as_str).collect::<Vec<_>>(),
            source,
            &plan.imports,
            &c.init.keys().map(String::as_str).collect::<Vec<_>>(),
        )
    }
}
impl Compiler {
    fn order_actions(
        &self,
        text: &str,
        event: &str,
        actions: &std::collections::BTreeMap<String, String>,
    ) -> Result<Vec<String>> {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Sequence {
            order: Vec<String>,
        }

        let names = actions.keys().collect::<Vec<_>>();
        let items = batch::list(json!({"enum":names}), names.len(), names.len());
        let schema = batch::object(json!({"order": items}));
        let question = format!(
            "Event: {event}\nAvailable actions and value expressions: {}\nUser instructions:\n{text}",
            serde_json::to_string(actions)?
        );
        self.event(format!("Checking action order in {event}"));
        let sequence = self.select_batch(ORDER, question, schema, |s: &Sequence| {
            let mut proposed = s.order.iter().collect::<Vec<_>>();
            proposed.sort();
            ensure!(proposed == names, "use each supplied action exactly once");
            Ok(())
        })?;
        Ok(sequence.order)
    }

    fn declarations(&self, state: &str) -> Result<Vec<Record>> {
        self.event("Planning shared application state");
        let id = json!({"type":"string","pattern":"^[a-z][a-z0-9_]{0,31}$"});
        let field = batch::object(
            json!({"access":{"enum":["mutable","constant"]},"name":id,"kind":{"enum":["int","real","bool"]},"initial":{"type":"number"}}),
        );
        let record = batch::object(json!({"name":id,"fields":batch::list(field,1,8)}));
        let schema = batch::object(json!({"records":batch::list(record,1,8)}));
        let result = self.select_batch(STATE, state.into(), schema, |d: &Declarations| {
            ensure!(!d.records.is_empty(), "expected state records");
            Layout::new(&d.records)?;
            Ok(())
        })?;
        Ok(result.records)
    }

    pub(super) fn behavior(
        &self,
        text: &str,
        state: Option<&str>,
        app: &Plan,
        package: Option<&str>,
        saved: Option<Lock>,
    ) -> Result<Lock> {
        let plan = &app.plan;
        let canvas::Layout::Single(c) = &plan.layout else {
            anyhow::bail!("event handlers require a single collection")
        };
        let pool = package.is_some();
        let fields = c.init.keys().map(String::as_str).collect::<Vec<_>>();
        let calls = c.actions.keys().map(String::as_str).collect::<Vec<_>>();
        ensure!(
            !c.actions.contains_key("skip")
                && !c.actions.contains_key("remove_last")
                && !c.actions.contains_key("clear_all")
                && !c.actions.contains_key("frame"),
            "behavior reserves remove_last, skip, clear_all and frame"
        );
        let fingerprint = hash((PROMPT, batch::RELEASE, text, &calls, package))?;
        let imports = app.imports();
        let fingerprint = if state.is_some() || !imports.is_empty() {
            hash((&fingerprint, STATE, ORDER, state, &imports, &fields))?
        } else {
            fingerprint
        };
        let required = commands(text)
            .into_iter()
            .filter(|name| !calls.contains(name))
            .collect::<Vec<_>>();
        let check = |flow: &Flow| -> Result<()> {
            ensure!(
                flow.records.is_empty() == state.is_none(),
                "expected records exactly when State is specified"
            );
            flow.validate(&calls, pool)?;
            for name in &required {
                ensure!(
                    flow.events().contains(name),
                    "missing requested command {name}. Use event {name} for its actions"
                );
            }
            let mut source = plan.source()?;
            flow.lower(&calls, &mut source, &plan.imports, &fields)?;
            source.compile_with(imports.clone())?;
            Ok(())
        };
        let state_key = state.map(|s| hash((STATE, s))).transpose()?;
        let cached_records = match saved {
            Some(lock) if lock.fingerprint == fingerprint => {
                check(&lock.program)?;
                return Ok(lock);
            }
            Some(lock) if lock.state_key == state_key => Some(lock.program.records),
            _ => None,
        };
        let program = {
            ensure!(self.bridge, "use a model to plan behavior");
            let records = match (state, cached_records) {
                (None, _) => vec![],
                (Some(_), Some(records)) => records,
                (Some(s), None) => self.declarations(s)?,
            };
            self.event("Planning application events");
            let mut question = format!("Existing actions: {calls:?}\n");
            let mut targets = calls.clone();
            targets.extend(["clear_all", "skip"]);
            if pool {
                targets.push("remove_last");
            }
            let layout = Layout::new(&records)?;
            let setters = layout
                .writable()
                .map(|p| format!("set.{p}"))
                .collect::<Vec<_>>();
            targets.extend(setters.iter().map(String::as_str));
            if let Some(state) = state {
                question += &format!(
                    "Shared state: {state}\nVariables for value and when: {:?}\n",
                    layout.paths().collect::<Vec<_>>()
                );
                for path in layout.writable() {
                    question += &format!(
                        "Required action: set.{path} changes {path}. Use a separate action for this update, with the new expression as value.\n"
                    );
                }
                if text
                    .split_whitespace()
                    .any(|s| s.eq_ignore_ascii_case("first") || s.eq_ignore_ascii_case("last"))
                {
                    question += &format!(
                        "Read first.field or last.field at event entry only when count > 0. Item fields: {fields:?}.\n"
                    );
                }
                question += &format!(
                    "Required command events: {required:?}. Keep actions in the requested order. Use separate rules for different conditions. Only use frame for an explicit timer. Use when 1 for unconditional commands.\n"
                );
            }
            question += text;
            let choices =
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
            let call = batch::object(
                json!({"call":{"anyOf":choices},"repeat":{"type":"integer"},"value":{"type":"string"}}),
            );
            let rule = batch::object(
                json!({"event":{"type":"string","pattern":"^[a-z][a-z0-9_]{0,47}$"},"every":{"type":"integer"},"when":{"type":"string"},"actions":batch::list(call,1,16)}),
            );
            let schema = batch::object(json!({"rules":batch::list(rule,1,16)}));
            let mut flow = self.select_batch(PROMPT, question, schema, |proposal: &Flow| {
                ensure!(proposal.records.is_empty(), "use only declared state");
                let mut flow = proposal.clone();
                flow.records = records.clone();
                check(&flow)
            })?;
            flow.records = records;
            flow.review_order(&plan.imports, &fields, |event, actions| {
                self.order_actions(text, event, actions)
            })?;
            flow
        };

        Ok(Lock {
            fingerprint,
            state_key,
            program,
            release: None,
        })
    }
}
