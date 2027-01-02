//! Discover a numerical algorithm against an existing program's public API.
//! Only the brief and interface are model-visible. The host stays local.
mod helpers;
use super::*;
use crate::pointers::{Source, lex};
use std::path::PathBuf;
const SYSTEM: &str = include_str!("../../prompts/kernel_discover.md");
const LIMIT: usize = 5;
const REVIEW: &str = "Independently design a different numerical algorithm from the specification. Audit the failed approach for missing behaviors and math errors. Give a concrete alternative for each behavior and numerical guard in under 200 words. No code.";

#[derive(Serialize, Deserialize)]
struct Search {
    fingerprint: String,
    plan: helpers::Plan,
    bodies: Documents,
    trace: Vec<String>,
    answers: Vec<String>,
    failures: Vec<String>,
    #[serde(default)]
    reviews: BTreeMap<usize, String>,
}

pub(super) fn extract(answer: &str) -> Result<&str> {
    let text = answer
        .rsplit_once("</think>")
        .map_or(answer, |(_, text)| text)
        .trim();
    if let Some((_, rest)) = text.split_once("```") {
        let (_, body) = rest
            .split_once('\n')
            .context("expected a fenced function")?;
        return Ok(body
            .split_once("```")
            .context("truncated code block")?
            .0
            .trim());
    }
    Ok(text)
}

// Report all missing calls at once so repair attempts can fix them together.
fn unlisted_calls(tokens: &[String], api: &str) -> String {
    use std::collections::BTreeSet;
    let mut known: BTreeSet<_> = api
        .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
        .collect();
    known.extend([
        "if",
        "for",
        "while",
        "return",
        "vec3",
        "dot",
        "normalize",
        "min",
        "max",
        "sqrt",
        "abs",
        "pow",
    ]);
    tokens
        .windows(2)
        .filter(|w| w[1] == "(" && w[0].starts_with(|c: char| c.is_ascii_alphabetic()))
        .map(|w| w[0].as_str())
        .filter(|name| !known.contains(name))
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect::<Vec<_>>()
        .join(", ")
}

fn diagnostic(answer: &str, error: String) -> String {
    let Some((_, tail)) = error.split_once("at kernel token ") else {
        return error;
    };
    let Some(end) = tail
        .split_whitespace()
        .next()
        .and_then(|s| s.parse::<usize>().ok())
    else {
        return error;
    };
    let Ok(tokens) = extract(answer).and_then(lex) else {
        return error;
    };
    let Some(before) = tokens.get(..end) else {
        return error;
    };
    let start = before
        .iter()
        .rposition(|s| matches!(s.as_str(), ";" | "{" | "}"))
        .map_or(0, |i| i + 1);
    format!(
        "{} near `{}`. Check domains of sqrt, nonzero vector lengths and divisors.",
        error.trim(),
        before[start.max(end.saturating_sub(48))..].join(" ")
    )
}

fn checked_tokens(code: &str) -> Result<Vec<String>> {
    let tokens = lex(code)?;
    if let Some((_, token)) = tokens.iter().enumerate().find(|(i, t)| {
        if t.as_str() == "length"
            && *i > 0
            && tokens[i - 1] == "."
            && tokens.get(i + 1).is_none_or(|s| s != "(")
        {
            return false;
        }
        matches!(
            t.as_str(),
            "input"
                | "data"
                | "worker"
                | "lanes"
                | "length"
                | "count"
                | "byte"
                | "alloc"
                | "->"
                | "run"
        )
    }) {
        anyhow::bail!(
            "unsupported token {token}. Use only the public API, no methods, global access or pointer dereferences"
        );
    }
    let mut depth = 0usize;
    for (i, t) in tokens.iter().enumerate() {
        match t.as_str() {
            "{" => depth += 1,
            "}" => {
                depth = depth.checked_sub(1).context("unexpected closing brace")?;
                ensure!(
                    depth != 0 || i + 1 == tokens.len(),
                    "return one function only"
                );
            }
            _ => {}
        }
    }
    ensure!(
        depth == 0 && tokens.last().is_some_and(|t| t == "}"),
        "missing complete function"
    );
    Ok(tokens)
}

impl Compiler {
    pub(crate) fn kernel_search(&self, root: &Path, brief: &str, api: &str) -> Result<PathBuf> {
        let host: Source =
            read_json(&root.join("library.json"))?.context("missing library.json")?;
        self.discover_tree(root, brief, api, host, false)
    }

    // A standalone goal needs only an input adapter, never a hand-written library.
    pub(crate) fn decompose(&self, root: &Path, text: &str) -> Result<PathBuf> {
        let normalized = text.replace("\r\n", "\n");
        let (brief, examples) = normalized
            .split_once("\n## Examples\n")
            .context("missing ## Examples")?;
        let tests = crate::arrays::number_examples::<serde_json::Number>(examples);
        let n = tests.first().context("missing examples")?.0.len();
        ensure!(
            (1..=8).contains(&n) && tests.iter().all(|(v, _)| v.len() == n),
            "use a fixed arity of 1 to 8 numeric inputs"
        );
        let params = (0..n)
            .map(|i| format!("float arg{i}"))
            .collect::<Vec<_>>()
            .join(", ");
        let args = (0..n)
            .map(|i| format!("input[{i}]"))
            .collect::<Vec<_>>()
            .join(",");
        let api = format!(
            "Implement float solve({params}) returning one numeric value. Arguments follow the input order exactly. Use at least one independently testable helper. No external API."
        );
        let host = Source {
            definitions: Documents::from([(
                "@entry".into(),
                format!("float run(){{return solve({args});}}"),
            )]),
            tests,
            data: vec![],
            workers: 1,
            shared: None,
        };
        let goal = format!("{brief}\n\nExamples in argument order:\n{examples}");
        self.discover_tree(root, &goal, &api, host, true)
    }

    fn discover_tree(
        &self,
        root: &Path,
        brief: &str,
        api: &str,
        host: Source,
        required: bool,
    ) -> Result<PathBuf> {
        host.validate(&host.definitions)?;
        let query = format!("{}\n\n{}", brief.trim(), api.trim());
        let fingerprint = hash(("compose-v2", SYSTEM, helpers::PLAN, REVIEW, &query, &host))?;
        let local = self.cache.join("hushc.lock");
        let lock = if self.bridge || local.exists() {
            local
        } else {
            self.lock_path(root)
        };
        let mut search = Search {
            fingerprint,
            plan: helpers::Plan::default(),
            bodies: Documents::new(),
            trace: vec![],
            answers: vec![],
            failures: vec![],
            reviews: BTreeMap::new(),
        };
        let mut replay = false;
        if !self.fresh
            && let Some(old) = read_json::<serde_json::Value>(&lock)?
            && old.get("fingerprint").and_then(|s| s.as_str()) == Some(&search.fingerprint)
        {
            search = serde_json::from_value(old)?;
            replay = true;
        }
        if !replay {
            ensure!(self.bridge, "use Hush to discover the missing function");
            self.event("Designing numerical algorithm");
            search.plan = helpers::plan(self, &query, api, &mut search.trace, required)?;
        }
        ensure!(
            !required || !search.plan.helpers.is_empty(),
            "missing helper tree"
        );
        let definitions = helpers::build(self, &mut search, api, replay)?;
        let interface = format!("{api}{}", helpers::interfaces(&search.plan.helpers));
        let query = format!(
            "{brief}\n{interface}\nStrategy: {}\nImplement the entry function only. Use the existing helpers without redefining them. Keep the original signature and use bounded local state.",
            search.plan.strategy
        );
        loop {
            if !replay {
                let mut prompt = query.clone();
                if let (Some(answer), Some(error)) = (search.answers.last(), search.failures.last())
                {
                    let n = search.answers.len();
                    if error.contains("missing complete function")
                        || error.contains("truncated code block")
                        || search.failures[..n - 1].contains(error)
                        || search.answers[..n - 1].contains(answer)
                    {
                        self.event("Reconsidering repeated kernel failure");
                        let review = self.request(
                            REVIEW,
                            format!(
                                "{query}\nFailed attempt:\n{}\n{error}",
                                answer.chars().take(3800).collect::<String>()
                            )
                            .into(),
                        )?;
                        ensure!(
                            !review.is_empty() && review.len() <= 8192,
                            "invalid kernel review"
                        );
                        prompt += &format!(
                            "\nDiscard previous approaches. Independent review:\n{review}\nAvoid these errors: {}",
                            search.failures.join("; ")
                        );
                        search.reviews.insert(n, review);
                    } else {
                        prompt += &format!(
                            "\nPrevious attempt:\n{answer}\nRejected: {error}\nReturn the entire corrected function using only the listed operations."
                        );
                    }
                }
                self.event(format!(
                    "Discovering kernel, attempt {}",
                    search.answers.len() + 1
                ));
                let answer = self.request(SYSTEM, prompt.into())?;
                ensure!(answer.len() <= 32768, "oversized kernel answer");
                search.answers.push(answer);
            }
            let result = (|| {
                let code = helpers::composition(
                    &search.plan.helpers,
                    search.answers.last().context("missing kernel answer")?,
                )?;
                let tokens = checked_tokens(&code)?;
                if let Some((signature, _)) = api
                    .strip_prefix("Implement ")
                    .and_then(|s| s.split_once(") returning"))
                {
                    let expected = lex(&format!("{signature})"))?;
                    ensure!(
                        helpers::matches_signature(&tokens, &expected),
                        "expected {signature})"
                    );
                }
                helpers::require_calls(&search.plan.helpers, &tokens)?;
                let mut program = Program {
                    name: "program".into(),
                    pointer: Some(host.clone()),
                    ..Default::default()
                };
                let source = program.pointer.as_mut().unwrap();
                for (name, body) in &definitions {
                    source
                        .definitions
                        .insert(format!("@helper_{name}"), body.clone());
                }
                ensure!(
                    source.definitions.insert("@kernel".into(), code).is_none(),
                    "reserved library key"
                );
                self.publish(root, program, Some(serde_json::to_vec_pretty(&search)?), "")
            })();
            match result {
                Ok(path) => return Ok(path),
                Err(e)
                    if !replay
                        && search.answers.len() < LIMIT
                        && e.downcast_ref::<std::io::Error>().is_none() =>
                {
                    let answer = search.answers.last().unwrap();
                    let mut error = diagnostic(answer, format!("{e:#}"));
                    if let Ok(tokens) = extract(answer).and_then(lex) {
                        let calls = unlisted_calls(&tokens, &interface);
                        if !calls.is_empty() {
                            error += &format!(
                                ". Expand these unlisted calls inline with arithmetic: {calls}"
                            );
                        }
                    }
                    self.event(format!("Rejected kernel: {error}"));
                    search.failures.push(error);
                }
                Err(e) => return Err(e),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn reports_unlisted_calls_once() {
        let tokens = lex("float f(float x){return max(g(x),mix(h(x),g(x)));}").unwrap();
        assert_eq!(
            unlisted_calls(&tokens, "float f(float x) calls float h(float x)"),
            "g, mix"
        );
    }

    #[test]
    fn failed_numeric_site_shows_only_the_failed_statement() {
        let body = "int test(){float x=1; float y=sqrt(-x); return 0;}";
        let end = lex("int test(){float x=1; float y=sqrt(-x)").unwrap().len();
        let message = diagnostic(
            body,
            format!("verification failed: non-finite floating-point result at kernel token {end}"),
        );
        assert!(message.contains("float y = sqrt ( - x )"));
        assert!(!message.contains("float x"));
    }
}
