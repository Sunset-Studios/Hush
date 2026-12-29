//! A model owns the contracts and examples. Each subtree compiles against
//! just its descendants before its parent can use the new interface.
use super::*;
use serde_json::Number;
use std::collections::BTreeSet;

pub(super) const PLAN: &str = include_str!("../../../prompts/kernel_plan.md");
const MAX_HELPERS: usize = 8;
const MAX_DEPTH: usize = 3;

#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
pub(super) struct Plan {
    pub strategy: String,
    pub helpers: Vec<Helper>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Helper {
    signature: String,
    purpose: String,
    #[serde(deserialize_with = "read_examples")]
    tests: Vec<Example>,
    #[serde(default)]
    helpers: Vec<Helper>,
}

type Example = (Vec<Number>, Vec<Number>);

// Scalar model replies commonly omit the one-element result array.
// Normalize at the boundary and still validate widths against the signature.
fn read_examples<'de, D: serde::Deserializer<'de>>(
    de: D,
) -> std::result::Result<Vec<Example>, D::Error> {
    use serde_json::Value;
    fn lanes(value: Value) -> Result<Vec<Number>> {
        let items = match value {
            Value::Array(values) => values,
            scalar => vec![scalar],
        };
        items
            .into_iter()
            .flat_map(|v| match v {
                Value::Array(a) => a,
                v => vec![v],
            })
            .map(|v| match v {
                Value::Number(n) => Ok(n),
                Value::String(s) => Ok(s.parse::<Number>()?),
                _ => anyhow::bail!("expected numeric helper example"),
            })
            .collect()
    }
    Vec::<(Value, Value)>::deserialize(de)?
        .into_iter()
        .map(|(args, out)| {
            Ok((
                lanes(args).map_err(serde::de::Error::custom)?,
                lanes(out).map_err(serde::de::Error::custom)?,
            ))
        })
        .collect()
}

struct Signature {
    name: String,
    result: String,
    args: Vec<String>,
}

fn width(kind: &str) -> Result<usize> {
    match kind {
        "int" | "float" => Ok(1),
        "vec3" => Ok(3),
        _ => anyhow::bail!("expected int, float or vec3, got {kind}"),
    }
}

fn id(name: &str) -> bool {
    name.len() <= 48
        && name.starts_with(|c: char| c.is_ascii_alphabetic())
        && name.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

impl Helper {
    fn parse(&self) -> Result<Signature> {
        let t = lex(&self.signature)?;
        ensure!(
            t.len() >= 6 && id(&t[1]) && t[2] == "(" && t.last().unwrap() == ")",
            "invalid helper signature"
        );
        let mut args = vec![];
        let mut size = 0;
        let mut names = BTreeSet::new();
        for p in t[3..t.len() - 1].split(|s| s == ",") {
            ensure!(
                p.len() == 2 && id(&p[1]) && names.insert(&p[1]),
                "expected distinct typed parameters"
            );
            size += width(&p[0])?;
            args.push(p[0].clone());
        }
        let lanes = width(&t[0])?;
        ensure!(
            size <= 8 && !self.purpose.trim().is_empty(),
            "give a purpose and at most eight argument components"
        );
        ensure!(
            (2..=8).contains(&self.tests.len()),
            "give 2 to 8 examples for {}",
            t[1]
        );
        let mut seen = BTreeSet::new();
        for (input, output) in &self.tests {
            ensure!(
                input.len() == size && output.len() == lanes,
                "wrong example shape for {}",
                t[1]
            );
            ensure!(
                seen.insert(
                    input
                        .iter()
                        .map(|v| v.as_f64().unwrap().to_bits())
                        .collect::<Vec<_>>()
                ),
                "repeat input for {}",
                t[1]
            );
            for (kind, value) in args
                .iter()
                .flat_map(|k| std::iter::repeat_n(k, if k == "vec3" { 3 } else { 1 }))
                .zip(input)
                .chain(std::iter::once((&t[0], &output[0])))
            {
                ensure!(
                    kind != "int" || value.is_i64(),
                    "integer example required for {}",
                    t[1]
                );
            }
        }
        Ok(Signature {
            name: t[1].clone(),
            result: t[0].clone(),
            args,
        })
    }

    // Select an example and a result lane. Only numeric literals enter the
    // wrapper. Expected values remain outside the program under test.
    fn harness(&self, sig: &Signature) -> Result<(String, String)> {
        let result = if sig.result == "int" { "int" } else { "float" };
        let mut body = format!("{result} run(){{");
        let mut cases = String::new();
        for (index, (input, expected)) in self.tests.iter().enumerate() {
            let mut values = input.iter();
            let mut args = vec![];
            for kind in &sig.args {
                let parts = values
                    .by_ref()
                    .take(width(kind)?)
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(",");
                args.push(if kind == "vec3" {
                    format!("vec3({parts})")
                } else {
                    parts
                });
            }
            let call = format!("{}({})", sig.name, args.join(","));
            body += &format!("if(input[0]=={index}){{");
            if sig.result == "vec3" {
                body += &format!(
                    "vec3 v={call};if(input[1]==0)return v.x;if(input[1]==1)return v.y;return v.z;"
                );
            } else {
                body += &format!("return {call};");
            }
            body += "}";
            for (lane, value) in expected.iter().enumerate() {
                cases += &format!("run [{index},{lane}] [{value}]\n");
            }
        }
        body += "return 0;}";
        Ok((body, cases))
    }
}

impl Plan {
    fn validate(&self, api: &str) -> Result<()> {
        fn visit(
            nodes: &[Helper],
            depth: usize,
            names: &mut BTreeSet<String>,
            api: &str,
        ) -> Result<()> {
            for h in nodes {
                ensure!(
                    depth <= MAX_DEPTH && names.len() < MAX_HELPERS,
                    "helper tree too large"
                );
                let sig = h.parse()?;
                ensure!(
                    !matches!(
                        sig.name.as_str(),
                        "run"
                            | "dot"
                            | "normalize"
                            | "vec3"
                            | "sqrt"
                            | "min"
                            | "max"
                            | "pow"
                            | "abs"
                            | "byte"
                            | "alloc"
                    ) && !api.contains(&format!("{}(", sig.name))
                        && names.insert(sig.name.clone()),
                    "duplicate or reserved helper {}",
                    sig.name
                );
                visit(&h.helpers, depth + 1, names, api)?;
            }
            Ok(())
        }
        ensure!(!self.strategy.trim().is_empty(), "missing strategy");
        visit(&self.helpers, 1, &mut BTreeSet::new(), api)
    }
}

pub(super) fn plan(
    compiler: &Compiler,
    query: &str,
    api: &str,
    trace: &mut Vec<String>,
    required: bool,
) -> Result<Plan> {
    let mut prompt = query.to_owned();
    for attempt in 0..3 {
        let answer = compiler.request(PLAN, prompt.into())?;
        ensure!(
            !answer.is_empty() && answer.len() <= 16384,
            "invalid algorithm design"
        );
        trace.push(answer.clone());
        let result = (|| -> Result<_> {
            let p = if answer.contains('{') || answer.starts_with('`') || answer.starts_with('[') {
                crate::structured::decode::<Plan>(&answer)?
            } else {
                // Keep the original single-function path for plain strategies.
                Plan {
                    strategy: answer.clone(),
                    ..Plan::default()
                }
            };
            ensure!(
                !required || !p.helpers.is_empty(),
                "supply JSON with at least one helper and its examples"
            );
            p.validate(api)?;
            Ok(p)
        })();
        match result {
            Ok(p) => return Ok(p),
            Err(e) if attempt < 2 => {
                prompt = format!(
                    "{query}\nRejected design: {answer}\nCorrect the complete JSON plan: {e:#}"
                )
            }
            Err(e) => return Err(e),
        }
    }
    unreachable!()
}

pub(super) fn interfaces(nodes: &[Helper]) -> String {
    nodes
        .iter()
        .map(|h| {
            format!(
                "\nCall this existing helper: {}. {}",
                h.signature, h.purpose
            )
        })
        .collect()
}

// Formal parameter names are local. Only the ordered types, function name
// and result type participate in the calling convention.
pub(super) fn matches_signature(definition: &[String], signature: &[String]) -> bool {
    definition.get(signature.len()).is_some_and(|s| s == "{")
        && signature.iter().enumerate().all(|(i, expected)| {
            &definition[i] == expected
                || (i >= 4
                    && signature
                        .get(i + 1)
                        .is_some_and(|s| matches!(s.as_str(), "," | ")"))
                    && id(expected)
                    && id(&definition[i]))
        })
}

// Some models repeat dependencies along with the requested definition.
// Drop only exact previously checked signatures, never replacing their bodies.
pub(super) fn composition(nodes: &[Helper], answer: &str) -> Result<String> {
    let code = extract(answer)?;
    if nodes.is_empty() {
        return Ok(code.into());
    }
    let signatures = nodes
        .iter()
        .map(|h| lex(&h.signature))
        .collect::<Result<Vec<_>>>()?;
    let tokens = lex(code)?;
    let mut depth = 0usize;
    let mut start = 0;
    let mut selected = None;
    for (i, token) in tokens.iter().enumerate() {
        match token.as_str() {
            "{" => depth += 1,
            "}" => {
                depth = depth.checked_sub(1).context("unexpected closing brace")?;
                if depth == 0 {
                    let definition = &tokens[start..=i];
                    let known = signatures.iter().any(|s| matches_signature(definition, s));
                    if !known {
                        ensure!(selected.is_none(), "return one function only");
                        selected = Some(definition);
                    }
                    start = i + 1;
                }
            }
            _ => {}
        }
    }
    ensure!(start == tokens.len(), "missing complete function");
    let body = selected.context("missing requested function")?;
    Ok(if body.len() == tokens.len() {
        code.into()
    } else {
        body.join(" ")
    })
}

pub(super) fn require_calls(nodes: &[Helper], tokens: &[String]) -> Result<()> {
    for node in nodes {
        let name = node.parse()?.name;
        ensure!(
            tokens.windows(2).any(|w| w[0] == name && w[1] == "("),
            "missing call to {name}"
        );
    }
    Ok(())
}

pub(super) fn build(
    compiler: &Compiler,
    search: &mut Search,
    api: &str,
    replay: bool,
) -> Result<Documents> {
    search.plan.validate(api)?;
    let mut builder = Builder {
        compiler,
        replay,
        bodies: &mut search.bodies,
        trace: &mut search.trace,
    };
    builder.solve(&search.plan.helpers)
}

struct Builder<'a> {
    compiler: &'a Compiler,
    replay: bool,
    bodies: &'a mut Documents,
    trace: &'a mut Vec<String>,
}

impl Builder<'_> {
    fn solve(&mut self, nodes: &[Helper]) -> Result<Documents> {
        let mut definitions = Documents::new();
        for h in nodes {
            let sig = h.parse()?;
            let mut subtree = self.solve(&h.helpers)?;
            let prompt = format!(
                "Implement only {}. {}\nPure function, no global state or recursion. {}\nExamples: {}",
                h.signature,
                h.purpose,
                interfaces(&h.helpers),
                serde_json::to_string(&h.tests)?
            );
            let mut query = prompt.clone();
            for attempt in 1..=3 {
                let answer = if self.replay {
                    self.bodies
                        .get(&sig.name)
                        .context("missing saved helper")?
                        .clone()
                } else {
                    self.compiler
                        .event(format!("Implementing {} attempt {attempt}", sig.name));
                    let response = self.compiler.request(SYSTEM, query.into())?;
                    self.trace.push(response.clone());
                    response
                };
                match self.check(h, &sig, &subtree, &answer) {
                    Ok(code) => {
                        self.bodies.insert(sig.name.clone(), answer);
                        subtree.insert(sig.name.clone(), code);
                        definitions.extend(subtree);
                        break;
                    }
                    Err(e)
                        if !self.replay
                            && attempt < 3
                            && e.downcast_ref::<std::io::Error>().is_none() =>
                    {
                        self.compiler.event(format!("Rejected {}: {e:#}", sig.name));
                        query = format!(
                            "{prompt}\nRejected: {answer}\nCorrect only this function: {e:#}"
                        );
                    }
                    Err(e) => return Err(e).with_context(|| format!("checking {}", sig.name)),
                }
            }
        }
        Ok(definitions)
    }

    fn check(
        &self,
        h: &Helper,
        sig: &Signature,
        children: &Documents,
        answer: &str,
    ) -> Result<String> {
        let code = composition(&h.helpers, answer)?;
        let tokens = checked_tokens(&code)?;
        let signature = lex(&h.signature)?;
        ensure!(
            matches_signature(&tokens, &signature),
            "expected {}",
            h.signature
        );
        let body = &tokens[signature.len()..];
        require_calls(&h.helpers, body)?;
        ensure!(
            !body
                .windows(2)
                .any(|w| (w[0] == sig.name || w[0] == "run") && w[1] == "("),
            "recursive helper call"
        );
        let (wrapper, cases) = h.harness(sig)?;
        let mut definitions = children.clone();
        definitions.insert("@kernel".into(), code.to_owned());
        definitions.insert("@test".into(), wrapper);
        let source = Source {
            definitions,
            tests: vec![],
            data: vec![],
            workers: 1,
            shared: None,
        };
        let (assembly, runtime) = source.compile()?;
        if self.compiler.native {
            let stage = tempfile::tempdir_in(&self.compiler.cache)?;
            let dir = stage.path();
            let assembly = self.compiler.target.lower(&assembly)?;
            std::fs::write(dir.join("run.s"), &assembly)?;
            self.compiler.object(dir, "run", &assembly)?;
            crate::native::link_program(dir, &[], &[], &runtime, true)?;
            crate::native::check(dir, &cases)?;
            self.compiler.event(format!(
                "Verified helper {} against {} examples",
                sig.name,
                h.tests.len()
            ));
        } else {
            self.compiler
                .event(format!("Emitted helper {} without execution", sig.name));
        }
        Ok(code)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn parameter_names_are_local_but_argument_types_must_match() {
        let signature = lex("float f(int a, float b)").unwrap();
        for (code, valid) in [
            ("float f(int x,float y){}", true),
            ("float f(float x,int y){}", false),
            ("float f(int x){}", false),
            ("int f(int a,float b){}", false),
            ("float g(int a,float b){}", false),
        ] {
            assert_eq!(matches_signature(&lex(code).unwrap(), &signature), valid);
        }
    }
    #[test]
    fn scalar_examples_still_enforce_result_width() {
        let mut helper: Helper = serde_json::from_str(
            r#"{"signature":"float f(float x)","purpose":"identity","tests":[[[1],1],[[2],[2]]]}"#,
        )
        .unwrap();
        helper.parse().unwrap();
        helper.signature = "vec3 f(float x)".into();
        assert!(helper.parse().is_err());
    }
}
