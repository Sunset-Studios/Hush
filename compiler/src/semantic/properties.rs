//! Translate prose to a small, inspectable vocabulary. Neither prose nor
//! generated source is interpolated into the executable.
use super::*;

pub type Requests = BTreeMap<String, BTreeSet<String>>;
pub(super) type Properties = BTreeMap<String, BTreeMap<String, Vec<Rule>>>;

#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Rule {
    Min(i64),
    Max(i64),
    Commutative,
    Idempotent,
    Sorted,
    Permutation,
    Length,
}

pub fn extract_properties(docs: &mut spec::Documents) -> Result<Requests> {
    let mut requests = Requests::new();
    let files: Vec<_> = docs
        .iter()
        .filter(|(_, t)| t.lines().next() == Some("# Properties"))
        .map(|(k, _)| k.clone())
        .collect();
    for path in files {
        let text = docs.remove(&path).unwrap();
        let mut id = None;
        for line in text
            .lines()
            .skip(1)
            .map(str::trim)
            .filter(|s| !s.is_empty())
        {
            if let Some(name) = line.strip_prefix("## ") {
                ensure!(spec::identifier(name), "invalid property target {name}");
                id = Some(name);
            } else {
                let rule = line
                    .strip_prefix("- ")
                    .context("expected - property")?
                    .trim();
                ensure!(!rule.is_empty() && rule.len() <= 512, "invalid property");
                requests
                    .entry(id.context("expected ## operation")?.to_string())
                    .or_default()
                    .insert(rule.into());
            }
        }
    }
    ensure!(
        requests.values().map(BTreeSet::len).sum::<usize>() <= 64,
        "too many properties"
    );
    Ok(requests)
}

const PROMPT: &str = r#"Translate this single requirement completely into an array of executable properties. Only ["commutative","idempotent",{"min":0},{"max":12},"length","sorted","permutation"] are allowed. Use only relevant items and actual integer bounds. Min/max are inclusive bounds on each successful result element. For binary integers commutative means swapping inputs preserves result and error; idempotent means f(x,x)=x. For arrays length preserves the input length, sorted means nondecreasing and permutation preserves the input multiset. If not fully expressible return []. No other text."#;

// Some models return one tagged bound as a pair instead of a list of
// externally tagged rules. Accept only these exact integer pairs.
fn decode_rules(reply: &str) -> Result<Vec<Rule>> {
    let value: serde_json::Value = crate::structured::decode(reply)?;
    if let Some([tag, n]) = value.as_array().map(Vec::as_slice)
        && let Some(bound) = n.as_i64()
    {
        match tag.as_str() {
            Some("min") => return Ok(vec![Rule::Min(bound)]),
            Some("max") => return Ok(vec![Rule::Max(bound)]),
            _ => {}
        }
    }
    let rules: Vec<Rule> = serde_json::from_value(value)?;
    ensure!(
        (1..=8).contains(&rules.len()),
        "expected one to eight executable properties"
    );
    Ok(rules)
}

fn translate(c: &Compiler, kind: &str, text: &str) -> Result<Vec<Rule>> {
    use Rule::*;
    let s = text.trim_end_matches('.').to_ascii_lowercase();
    let s = s
        .strip_prefix("the result must be ")
        .or_else(|| s.strip_prefix("the output must be "))
        .unwrap_or(&s);
    let rule = match s {
        "commutative" | "swapping the inputs must not change the result" => Commutative,
        "idempotent" => Idempotent,
        "nonnegative" | "non-negative" | "never negative" => Min(0),
        "positive" => Min(1),
        "sorted" | "sorted in ascending order" | "nondecreasing" => Sorted,
        "a permutation of the input" | "preserve all input values" => Permutation,
        "the same length as the input" | "preserve length" => Length,
        _ if s.starts_with("at least ") => Min(s[9..].parse()?),
        _ if s.starts_with("at most ") => Max(s[8..].parse()?),
        _ => {
            ensure!(
                c.bridge && !c.offline,
                "unsupported property '{text}', use a supported form or provide a model"
            );
            let rules = decode_rules(
                &c.request(PROMPT, serde_json::json!({"kind":kind,"requirement":text}))?,
            )
            .with_context(|| format!("unsupported property '{text}'"))?;
            c.event(format!("Property '{text}' interpreted as {rules:?}"));
            return Ok(rules);
        }
    };
    Ok(vec![rule])
}

impl Graph {
    pub(super) fn carry_properties(&mut self, old: Properties) -> Result<()> {
        for (name, props) in old {
            let target = self.resolve(&name).to_string();
            for (text, rules) in props {
                let previous = self
                    .properties
                    .entry(target.clone())
                    .or_default()
                    .insert(text.clone(), rules.clone());
                ensure!(
                    previous.is_none_or(|p| p == rules),
                    "conflicting translations for {target}: {text}"
                );
            }
        }
        Ok(())
    }

    pub(super) fn property_cases(&mut self, c: &Compiler) -> Result<String> {
        use Rule::*;
        for (name, texts) in &c.properties {
            let target = self.resolve(name).to_string();
            let node = self
                .nodes
                .get(&target)
                .with_context(|| format!("unknown property target {name}"))?;
            for text in texts {
                if let Some(args) = text
                    .trim_end_matches('.')
                    .to_ascii_lowercase()
                    .strip_prefix("preserve the exact output bytes for ")
                {
                    ensure!(
                        node.kind == "entry",
                        "output checks require the typed run operation"
                    );
                    let inputs: Vec<Number> = serde_json::from_str(args)?;
                    self.outputs
                        .entry(serde_json::to_string(&inputs)?)
                        .or_default();
                    continue;
                }
                let props = self.properties.entry(target.clone()).or_default();
                if !props.contains_key(text) {
                    props.insert(text.clone(), translate(c, &node.kind, text)?);
                }
            }
        }
        let mut cases = String::new();
        for (id, props) in &self.properties {
            let kind = self
                .nodes
                .get(id)
                .context("missing verified property target")?
                .kind
                .as_str();
            let scalar = kind == "scalar";
            let rules = props.values().flatten().collect::<BTreeSet<_>>();
            let mut low = i64::MIN;
            let mut high = i64::MAX;
            let mut flags = vec![];
            for rule in rules {
                match rule {
                    Min(n) => low = low.max(*n),
                    Max(n) => high = high.min(*n),
                    Commutative if scalar => flags.push("swap"),
                    Idempotent if scalar => flags.push("same"),
                    Sorted if kind == "array" => flags.push("sorted"),
                    Length if kind == "array" => flags.push("length"),
                    Permutation if kind == "array" => flags.push("permutation"),
                    _ => anyhow::bail!("unsupported property {rule:?} for {kind} {id}"),
                }
            }
            ensure!(
                low <= high,
                "conflicting bounds for {id}: {low} exceeds {high}"
            );
            ensure!(
                !flags.contains(&"same") || (low == i64::MIN && high == i64::MAX),
                "idempotence conflicts with bounded output for {id}"
            );
            let mut inputs = BTreeSet::new();
            for (key, result) in &self.tasks {
                let Some((name, args)) = key.split_once(' ') else {
                    continue;
                };
                if name != id {
                    continue;
                }
                inputs.insert(args.to_string());
                if scalar {
                    let (value, status) = result.split_once(' ').context("invalid scalar task")?;
                    if status == "0" {
                        ensure!(
                            (low..=high).contains(&value.parse::<i64>()?),
                            "verified example {key} violates bounds"
                        );
                    }
                    if flags.contains(&"swap") {
                        let (a, b) = args.split_once(' ').context("invalid inputs")?;
                        ensure!(
                            self.tasks
                                .get(&format!("{id} {b} {a}"))
                                .is_none_or(|v| v == result),
                            "verified examples contradict commutativity for {id}"
                        );
                    }
                }
            }
            if scalar {
                let samples = [i64::MIN, -17, -2, -1, 0, 1, 2, 17, i64::MAX];
                for a in samples {
                    for b in samples {
                        inputs.insert(format!("{a} {b}"));
                    }
                }
            } else if kind == "array" {
                for input in ["[]", "[0]", "[2,1]", "[-1,0,2]", "[3,1,3,-1]"] {
                    inputs.insert(input.into());
                }
            }
            ensure!(!inputs.is_empty(), "no verification inputs for {id}");
            let flags = if flags.is_empty() {
                "bounds".into()
            } else {
                flags.join(",")
            };
            for args in inputs {
                cases.push_str(&format!("{id} @property {low} {high} {flags} {args}\n"));
            }
        }
        Ok(cases)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accept_exact_bound_pairs_without_guessing() {
        assert_eq!(decode_rules(r#"["min",0]"#).unwrap(), vec![Rule::Min(0)]);
        assert_eq!(decode_rules(r#"["max",-2]"#).unwrap(), vec![Rule::Max(-2)]);
        assert_eq!(
            decode_rules(r#"[{"min":1},{"max":8}]"#).unwrap(),
            vec![Rule::Min(1), Rule::Max(8)]
        );
        for invalid in [
            r#"["min","0"]"#,
            r#"["max",1.5]"#,
            r#"["min",1,2]"#,
            r#"["unknown",0]"#,
            "[]",
        ] {
            assert!(decode_rules(invalid).is_err(), "{invalid}");
        }
    }
}
