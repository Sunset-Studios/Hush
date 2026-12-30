//! Target-independent application functions. Each function has one numeric
//! argument and a bounded list of guarded blocks. Effects are staged before
//! the host commits them. The host API is a table of names, never source code.
use crate::pointers;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Flow {
    rules: Vec<Rule>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    event: String,
    every: u32,
    when: String,
    actions: Vec<Call>,
}
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Call {
    #[serde(deserialize_with = "target")]
    call: String,
    #[serde(default = "once")]
    repeat: usize,
    value: Value,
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
                ensure!(
                    actions.contains(&a.call.as_str())
                        || (a.call != "frame" && self.rules.iter().any(|f| f.event == a.call))
                        || a.call == "clear_all"
                        || (pool && a.call == "remove_last")
                        || (frame && a.call == "skip"),
                    "invalid call {}",
                    a.call
                );
                ensure!(
                    a.value.is_number() || a.value.is_string(),
                    "expected numeric expression"
                );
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

// The instruction stream is a checked sequence of function definitions.
// Parameters are the current collection length and the caller's numeric input.
// Calls return the new logical length, so later conditions see prior effects.
impl Flow {
    pub(crate) fn events(&self) -> Vec<&str> {
        self.rules
            .iter()
            .map(|r| r.event.as_str())
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect()
    }

    pub(crate) fn lower(&self, actions: &[&str], source: &mut pointers::Source) -> Result<()> {
        let events = self.events();
        let mut costs = std::collections::BTreeMap::new();
        for &event in &events {
            self.cost(event, &mut costs)?;
        }
        for (id, &event) in events.iter().enumerate() {
            let name = format!("app_{event}");
            let mut body = format!(
                "int {name}(int count,double arg){{int tick=hc_integer(input[1]); int capacity=hc_integer(input[3]);int signal=hc_integer(input[5]);"
            );
            for r in self.rules.iter().filter(|r| r.event == event) {
                let condition = formula(&r.when, false)?;
                body += &format!("if(tick % {} == 0 && ({condition})){{", r.every);
                for a in &r.actions {
                    let value = formula(
                        &a.value
                            .as_str()
                            .map_or_else(|| a.value.to_string(), str::to_owned),
                        true,
                    )?;
                    body += &format!("for(int i=0;i<{};i++){{", a.repeat);
                    match a.call.as_str() {
                        "clear_all" => body += "hc_word(-1); hc_word(0); count=0;",
                        "remove_last" => body += "count=count-1; hc_word(-2); hc_word(count);",
                        "skip" => body += "hc_word(-3); hc_word(0);",
                        target if events.contains(&target) => {
                            body += &format!("count=app_{target}(count,{value});")
                        }
                        target => {
                            let index = actions
                                .iter()
                                .position(|&n| n == target)
                                .context("unknown action")?;
                            body += &format!(
                                "hc_word({index});hc_word({value});count=count+hc_integer(input[6]);"
                            );
                        }
                    }
                    body += "}";
                }
                body += "}";
            }
            body += "return count;}";
            source.definitions.insert(name.clone(), body);
            let run = source.definitions.get_mut("run").unwrap();
            run.insert_str(
                run.find('{').unwrap() + 1,
                &format!(
                    "if(input[0]==-{}){{return {name}(hc_integer(input[2]),input[4]);}}",
                    id + 1
                ),
            );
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

fn formula(s: &str, iteration: bool) -> Result<String> {
    let text = match s.trim() {
        "always" | "true" => "1",
        "false" => "0",
        "empty" => "count == 0",
        "active" => "count > 0",
        "full" => "count == capacity",
        v => v,
    };
    ensure!(
        text.len() <= 200 && !text.contains("//") && !text.contains('`'),
        "invalid expression"
    );
    let mut out = Vec::new();
    let mut depth = 0i32;
    for token in pointers::lex(text)? {
        let term = match token.as_str() {
            "(" => {
                depth += 1;
                "("
            }
            ")" => {
                depth -= 1;
                ensure!(depth >= 0, "unmatched parenthesis");
                ")"
            }
            "input" => "arg",
            "i" if iteration => "i",
            "tick" | "count" | "capacity" | "signal" | "+" | "-" | "*" | "/" | "%" | "=="
            | "!=" | "<" | ">" | "<=" | ">=" | "&&" | "||" | "!" | "?" | ":" => &token,
            n if n.parse::<f64>().is_ok_and(f64::is_finite) && n.as_bytes()[0].is_ascii_digit() => {
                n
            }
            _ => anyhow::bail!("unknown application expression token {token}"),
        };
        out.push(term.to_string());
    }
    ensure!(depth == 0 && !out.is_empty(), "incomplete expression");
    Ok(out.join(" "))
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
    fn formulas_are_closed_over_the_event_arguments() {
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
