//! Target-independent application functions. Each function has one numeric
//! argument and a bounded list of guarded blocks. Effects are staged before
//! the host commits them. The host API is a table of names, never source code.
mod expression;
mod state;
use crate::pointers;
use anyhow::{Context, Result, ensure};
pub(crate) use expression::{Scalar, expression};
use serde::{Deserialize, Serialize};
use serde_json::Value;
pub(crate) use state::{Layout, Record};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Flow {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) records: Vec<state::Record>,
    rules: Vec<Rule>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    event: String,
    every: u32,
    when: String,
    actions: Vec<Call>,
}
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    #[serde(deserialize_with = "target")]
    call: String,
    #[serde(default = "once")]
    repeat: usize,
    value: Value,
}

impl Call {
    fn expression(&self) -> String {
        self.value
            .as_str()
            .map_or_else(|| self.value.to_string(), str::to_owned)
    }
}

fn target<'de, D: serde::Deserializer<'de>>(d: D) -> std::result::Result<String, D::Error> {
    let name = String::deserialize(d)?;
    Ok(name.strip_prefix('@').unwrap_or(&name).to_string())
}
fn once() -> usize {
    1
}
impl Flow {
    pub(crate) fn validate(&self, actions: &[&str], pool: bool) -> Result<()> {
        ensure!((1..=16).contains(&self.rules.len()), "expected 1–16 rules");
        let layout = Layout::new(&self.records)?;
        let mut writes = BTreeSet::new();
        for r in &self.rules {
            let frame = r.event == "frame";
            ensure!(
                crate::identifier(&r.event)
                    && r.event.len() <= 40
                    && !actions.contains(&r.event.as_str())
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
                pool || !matches!(r.when.as_str(), "empty" | "full" | "active" | "signal"),
                "collection condition requires a native pool"
            );
            ensure!((1..=16).contains(&r.actions.len()), "expected 1–16 actions");
            for a in &r.actions {
                ensure!((1..=256).contains(&a.repeat), "repeat must be 1 to 256");
                if let Some(path) = a.call.strip_prefix("set.") {
                    layout.member(path)?;
                    writes.insert(path);
                } else {
                    ensure!(
                        actions.contains(&a.call.as_str())
                            || (a.call != "frame" && self.rules.iter().any(|f| f.event == a.call))
                            || a.call == "clear_all"
                            || (pool && a.call == "remove_last")
                            || (frame && a.call == "skip"),
                        "invalid call {}",
                        a.call
                    );
                }
                ensure!(
                    a.value.is_number() || a.value.is_string(),
                    "expected numeric expression"
                );
            }
        }
        layout.check_writes(&writes)
    }
    // A second proposal may permute complete operations only inside a
    // straight-line region. Preserve loop bodies, event boundaries and guards.
    pub(crate) fn review_order(
        &mut self,
        imports: &BTreeSet<String>,
        fields: &[&str],
        mut propose: impl FnMut(&str, &BTreeMap<String, String>) -> Result<Vec<String>>,
    ) -> Result<()> {
        if self.records.is_empty() {
            return Ok(());
        }
        let layout = Layout::new(&self.records)?;
        for group in self.rules.chunk_by_mut(|a, b| {
            a.event == b.event && a.every == b.every && a.when == "1" && b.when == "1"
        }) {
            let mut steps = group
                .iter()
                .flat_map(|r| &r.actions)
                .cloned()
                .collect::<Vec<_>>();
            if !(2..=16).contains(&steps.len()) {
                continue;
            }
            let expressions = steps
                .iter()
                .map(|a| formula(&a.expression(), true, &layout, imports, fields))
                .collect::<Result<Vec<_>>>()?;
            let dependent = steps.iter().enumerate().any(|(i, a)| {
                a.call.strip_prefix("set.").is_some_and(|path| {
                    expressions
                        .iter()
                        .enumerate()
                        .any(|(j, v)| j != i && v.reads(path))
                })
            });
            if !dependent {
                continue;
            }
            let menu = steps
                .iter()
                .map(|a| (a.call.clone(), a.expression()))
                .collect::<BTreeMap<_, _>>();
            // Repeated target names would not identify a unique permutation.
            if menu.len() != steps.len() {
                continue;
            }
            let order = propose(&group[0].event, &menu)?;
            let ranks = order
                .iter()
                .enumerate()
                .map(|(i, name)| (name, i))
                .collect::<BTreeMap<_, _>>();
            ensure!(
                order.len() == steps.len() && ranks.keys().copied().eq(menu.keys()),
                "invalid action permutation"
            );
            steps.sort_by_key(|a| ranks[&a.call]);
            for (slot, step) in group.iter_mut().flat_map(|r| &mut r.actions).zip(steps) {
                *slot = step;
            }
        }
        Ok(())
    }
    pub(crate) fn removes(&self) -> bool {
        self.rules
            .iter()
            .any(|r| r.actions.iter().any(|a| a.call == "remove_last"))
    }
}

// Structured control flow. Resolve names, operand types and host slots before
// emitting any functions. A block falls through to the next guard in order.
struct Block {
    period: u32,
    guard: Scalar,
    steps: Vec<(usize, Operation)>,
}

enum Operation {
    Store(Scalar, Scalar),
    Invoke(String, Scalar),
    Effect(usize, Scalar),
    Clear,
    RemoveLast,
    Skip,
}

impl Block {
    fn emit(&self, body: &mut String, layout: &Layout<'_>, arg: &str) {
        use std::fmt::Write;
        write!(
            body,
            "if(tick % {} == 0 && ({})){{",
            self.period, self.guard
        )
        .unwrap();
        for (repeat, op) in &self.steps {
            write!(body, "for(int i=0;i<{repeat};i++){{").unwrap();
            match op {
                Operation::Store(dst, value) => write!(body, "{dst}={value};").unwrap(),
                Operation::Invoke(name, value) => {
                    write!(body, "count=app_{name}(count,{value}{arg});").unwrap()
                }
                Operation::Effect(index, value) => write!(
                    body,
                    "hc_word({index});hc_word({value});count=count+hc_integer(input[6]);"
                )
                .unwrap(),
                Operation::Clear => {
                    body.push_str("hc_word(-1); hc_word(0); count=0;");
                    body.push_str(&layout.reset());
                }
                Operation::RemoveLast => {
                    body.push_str("count=count-1; hc_word(-2); hc_word(count);")
                }
                Operation::Skip => body.push_str("hc_word(-3); hc_word(0);"),
            }
            body.push('}');
        }
        body.push('}');
    }
}

impl Flow {
    pub(crate) fn events(&self) -> Vec<&str> {
        self.rules
            .iter()
            .map(|r| r.event.as_str())
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    pub(crate) fn lower(
        &self,
        actions: &[&str],
        source: &mut pointers::Source,
        imports: &BTreeSet<String>,
        fields: &[&str],
    ) -> Result<()> {
        let layout = Layout::new(&self.records)?;
        let stateful = !self.records.is_empty();
        let (param, arg) = if stateful {
            (",AppState *state", ",state")
        } else {
            ("", "")
        };
        let formula = |s: &str, it| formula(s, it, &layout, imports, fields);
        let events = self.events();
        let mut costs = std::collections::BTreeMap::new();
        for &event in &events {
            self.cost(event, &mut costs)?;
        }
        let mut functions = std::collections::BTreeMap::new();
        for r in &self.rules {
            let guard = formula(&r.when, false)?;
            let mut steps = vec![];
            for a in &r.actions {
                let value = formula(&a.expression(), true)?;
                let op = match a.call.as_str() {
                    "clear_all" => Operation::Clear,
                    "remove_last" => Operation::RemoveLast,
                    "skip" => Operation::Skip,
                    name if name.starts_with("set.") => layout.store(&name[4..], value)?,
                    name if events.contains(&name) => Operation::Invoke(name.into(), value),
                    name => Operation::Effect(
                        actions
                            .iter()
                            .position(|&n| n == name)
                            .context("unknown action")?,
                        value,
                    ),
                };
                steps.push((a.repeat, op));
            }
            functions
                .entry(r.event.as_str())
                .or_insert_with(Vec::new)
                .push(Block {
                    period: r.every,
                    guard,
                    steps,
                });
        }
        for (id, (event, blocks)) in functions.into_iter().enumerate() {
            let name = format!("app_{event}");
            let mut body = format!(
                "int {name}(int count,double arg{param}){{int tick=hc_integer(input[1]); int capacity=hc_integer(input[3]);int signal=hc_integer(input[5]);"
            );
            for block in blocks {
                block.emit(&mut body, &layout, arg);
            }
            body += "return count;}";
            source.definitions.insert(name.clone(), body);
            if stateful {
                continue;
            }
            let run = source.definitions.get_mut("run").unwrap();
            run.insert_str(
                run.find('{').unwrap() + 1,
                &format!(
                    "if(input[0]==-{}){{return {name}(hc_integer(input[2]),input[4]);}}",
                    id + 1
                ),
            );
        }
        if stateful {
            layout.define(source, &events);
        }
        Ok(())
    }

    fn cost<'a>(
        &'a self,
        event: &'a str,
        costs: &mut std::collections::BTreeMap<&'a str, usize>,
    ) -> Result<usize> {
        if let Some(&cost) = costs.get(event) {
            ensure!(cost > 0, "recursive handler {event}");
            return Ok(cost);
        }
        costs.insert(event, 0);
        let mut cost = 0;
        for a in self
            .rules
            .iter()
            .filter(|r| r.event == event)
            .flat_map(|r| &r.actions)
        {
            let nested = if self.rules.iter().any(|r| r.event == a.call) {
                self.cost(&a.call, costs)?
            } else {
                1
            };
            cost += nested * a.repeat;
            ensure!(cost <= 256, "event exceeds 256 effects");
        }
        costs.insert(event, cost);
        Ok(cost)
    }
}

fn formula(
    s: &str,
    iteration: bool,
    layout: &Layout<'_>,
    imports: &BTreeSet<String>,
    fields: &[&str],
) -> Result<Scalar> {
    let text = match s.trim() {
        "always" | "true" => "1",
        "false" => "0",
        "empty" => "count == 0",
        "active" => "count > 0",
        "full" => "count == capacity",
        v => v,
    };
    use state::Kind::*;
    expression(text, false, imports, |name| {
        Ok(match name {
            "input" => Scalar::local(Real, "arg"),
            "i" if iteration => Scalar::local(Int, "i"),
            "tick" | "count" | "capacity" | "signal" => Scalar::local(Int, name),
            "true" => Scalar::boolean(true),
            "false" => Scalar::boolean(false),
            path if path.starts_with("first.") || path.starts_with("last.") => {
                let (end, field) = path.split_once('.').unwrap();
                let column = fields
                    .iter()
                    .position(|&n| n == field)
                    .with_context(|| format!("unknown row field {field}"))?;
                let offset = usize::from(end == "last") * fields.len() + column;
                Scalar::input(7 + layout.len() + offset)
            }
            path => layout.read(path)?,
        })
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bound_transitive_calls_before_running() {
        let flow = |target: &str, repeats| -> Flow {
            serde_json::from_value(json!({"rules":[
                {"event":"a","every":1,"when":"1","actions":[{"call":"b","repeat":16,"value":"i"}]},
                {"event":"b","every":1,"when":"input > 0","actions":[{"call":target,"repeat":repeats,"value":"input"}]}
            ]})).unwrap()
        };
        let cost = |f: &Flow| f.cost("a", &mut std::collections::BTreeMap::new());
        assert!(cost(&flow("a", 1)).is_err());
        assert!(cost(&flow("add", 17)).is_err());
        assert_eq!(cost(&flow("add", 16)).unwrap(), 256);
    }

    #[test]
    fn order_review_preserves_operands_repeats_and_guard_boundaries() {
        let mut flow:Flow=serde_json::from_value(json!({
            "records":[{"name":"sound","fields":[{"name":"gain","kind":"real","initial":1}]}],
            "rules":[
                {"event":"play","every":1,"when":"1","actions":[{"call":"set.sound.gain","value":"sound.gain * 2"}]},
                {"event":"play","every":1,"when":"1","actions":[{"call":"tone","repeat":3,"value":"min(gain + i, 4)"}]},
                {"event":"play","every":1,"when":"tick > 2","actions":[{"call":"mute","value":"sound.gain"}]}
            ]
        })).unwrap();
        let imports = BTreeSet::new();
        assert!(
            flow.review_order(&imports, &[], |_, _| Ok(vec!["tone".into(), "tone".into()]))
                .is_err()
        );
        flow.review_order(&imports, &[], |event, menu| {
            assert_eq!(event, "play");
            assert_eq!(menu.len(), 2);
            Ok(vec!["tone".into(), "set.sound.gain".into()])
        })
        .unwrap();
        let first = &flow.rules[0].actions[0];
        assert_eq!(first.repeat, 3);
        assert_eq!(first.expression(), "min(gain + i, 4)");
        assert_eq!(flow.rules[1].actions[0].call, "set.sound.gain");
        assert_eq!(flow.rules[2].actions[0].call, "mute");
    }

    #[test]
    fn distinguish_missing_writes_from_fixed_settings() {
        let check = |access: &str, call: &str| {
            let flow:Flow=serde_json::from_value(json!({
                "records":[{"name":"settings","fields":[{"name":"gain","kind":"real","access":access,"initial":1}]}],
                "rules":[{"event":"change","every":1,"when":"1","actions":[{"call":call,"value":"settings.gain + 1"}]}]
            })).unwrap();
            flow.validate(&["play"], false)
        };
        assert!(check("constant", "play").is_ok());
        assert!(check("constant", "set.settings.gain").is_err());
        assert!(check("mutable", "play").is_err());
        assert!(check("mutable", "set.settings.gain").is_ok());
    }

    #[test]
    fn formulas_are_closed_over_the_event_arguments() {
        let formula = |s: &str, it| formula(s, it, &Layout::default(), &BTreeSet::new(), &[]);
        for text in [
            "input[0]",
            "1); hc_word(1); (1",
            "i",
            "1e900",
            "count++",
            "tick // 2",
            "1 + (2",
        ] {
            assert!(formula(text, false).is_err(), "{text}");
        }
        assert!(formula("input + i * 0.5", true).is_ok());
        assert!(formula("tick % 3 == 0 && count < capacity", false).is_ok());
    }
}
