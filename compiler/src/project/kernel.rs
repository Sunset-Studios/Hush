//! Discover one numerical function against an existing program's public API.
//! Only the brief and interface are model-visible. The host stays local.
use super::*;
use crate::pointers::{Source, lex};
use std::path::PathBuf;
const SYSTEM: &str = include_str!("../../prompts/kernel_discover.md");
const LIMIT: usize = 5;

#[derive(Serialize, Deserialize)]
struct Search {
    fingerprint: String,
    answers: Vec<String>,
    failures: Vec<String>,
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

impl Compiler {
    pub(crate) fn kernel_search(&self, root: &Path, brief: &str, api: &str) -> Result<PathBuf> {
        let host: Source =
            read_json(&root.join("library.json"))?.context("missing library.json")?;
        host.validate(&host.definitions)?;
        let query = format!("{}\n\n{}", brief.trim(), api.trim());
        let fingerprint = hash((SYSTEM, &query, &host))?;
        let lock = if self.bridge { &self.cache } else { root }.join("hushc.lock");
        let mut search = Search {
            fingerprint,
            answers: vec![],
            failures: vec![],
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
                if let (Some(answer), Some(error)) = (search.answers.last(), search.failures.last())
                {
                    prompt += &format!(
                        "\nPrevious attempt:\n{answer}\nRejected: {error}\nReturn the entire corrected function using only the listed operations."
                    );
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
                    self.event(format!("Rejected kernel: {e:#}"));
                    search.failures.push(format!("{e:#}"));
                }
                Err(e) => return Err(e),
            }
        }
    }
}
