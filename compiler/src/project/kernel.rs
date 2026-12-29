//! Discover one numerical function against an existing program's public API.
//! Only the brief and interface are model-visible. The host stays local.
use super::*;
use crate::pointers::{Source, lex};
use std::path::PathBuf;
const SYSTEM: &str = include_str!("../../prompts/kernel_discover.md");
const LIMIT: usize = 5;
const STRATEGY: &str = "Design a complete numerical algorithm to satisfy every behavior in the brief using only the given API. Use an iterative approach with local state. Keep the exact signature, with no additional parameters or helper functions. Describe the equations inline, including initialization, contributions to the returned result, edge cases and termination. Account for every property in the brief. Under 300 words, no code.";
const REVIEW: &str = "Independently design a different numerical algorithm from the specification. Audit the failed approach for missing behaviors and math errors. Give a concrete alternative for each behavior and numerical guard in under 200 words. No code.";

#[derive(Serialize, Deserialize)]
struct Search {
    fingerprint: String,
    answers: Vec<String>,
    failures: Vec<String>,
    #[serde(default)]
    reviews: BTreeMap<usize, String>,
}

fn extract(answer: &str) -> Result<&str> {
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

impl Compiler {
    pub(crate) fn kernel_search(&self, root: &Path, brief: &str, api: &str) -> Result<PathBuf> {
        let host: Source =
            read_json(&root.join("library.json"))?.context("missing library.json")?;
        host.validate(&host.definitions)?;
        let query = format!("{}\n\n{}", brief.trim(), api.trim());
        let fingerprint = hash((SYSTEM, STRATEGY, REVIEW, &query, &host))?;
        let lock = if self.bridge { &self.cache } else { root }.join("hushc.lock");
        let mut search = Search {
            fingerprint,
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
        loop {
            if !replay {
                ensure!(self.bridge, "use Hush to discover the missing function");
                let mut prompt = query.clone();
                if search.answers.is_empty() {
                    self.event("Designing numerical algorithm");
                    let plan = self.request(STRATEGY, query.clone().into())?;
                    ensure!(
                        !plan.is_empty() && plan.len() <= 8192,
                        "invalid algorithm design"
                    );
                    prompt += &format!(
                        "\nYour proposed algorithm:\n{plan}\nImplement all behaviors now. Keep the original signature from the interface. Use a bounded loop and local state. Inline all math with the listed builtins."
                    );
                    search.reviews.insert(0, plan);
                }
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
                let code = extract(search.answers.last().context("missing kernel answer")?)?;
                let tokens = lex(code)?;
                ensure!(
                    !tokens.iter().any(|t| matches!(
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
                    )),
                    "use only the public API, no global access or pointer dereferences"
                );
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
                let mut program = Program {
                    name: "program".into(),
                    pointer: Some(host.clone()),
                    ..Default::default()
                };
                let source = program.pointer.as_mut().unwrap();
                ensure!(
                    source
                        .definitions
                        .insert("@kernel".into(), code.into())
                        .is_none(),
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
                    let error = diagnostic(search.answers.last().unwrap(), format!("{e:#}"));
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
