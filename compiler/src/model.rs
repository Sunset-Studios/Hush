//! Direct OpenAI-compatible CLI transport. Keep credentials and prompts off argv.
use anyhow::{Context, Result, ensure};
use serde_json::{Value, json};
use std::{
    env,
    io::Write,
    process::{Command, Stdio},
};
pub fn complete(model: &str, system: &str, input: Value, json_plan: Value) -> Result<String> {
    let base = env::var("HUSHC_BASE_URL").unwrap_or_else(|_| "http://127.0.0.1:11434/v1".into());
    let mut body = tempfile::NamedTempFile::new()?;
    let user = input
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| input.to_string());
    let mut payload = json!({
        "model":model, "stream":false,
        "messages":[{"role":"system","content":system},{"role":"user","content":user}]
    });
    if json_plan.is_object() {
        payload["response_format"] =
            json!({"type":"json_schema","json_schema":{"name":"plan","schema":json_plan}});
    } else if json_plan == true {
        payload["response_format"] = json!({"type":"json_object"});
    }
    serde_json::to_writer(&mut body, &payload)?;
    let mut child = Command::new("curl")
        .args([
            "-q",
            "-fsS",
            "--proto",
            "=http,https",
            "--max-time",
            "900",
            "-H",
            "Content-Type: application/json",
            "-H",
            "@-",
            "--data-binary",
            &format!("@{}", body.path().display()),
            "--url",
            &format!("{}/chat/completions", base.trim_end_matches('/')),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .context("start curl")?;
    let mut headers = child.stdin.take().unwrap();
    if let Ok(key) = env::var("HUSHC_API_KEY") {
        ensure!(!key.contains(['\r', '\n']), "invalid key");
        writeln!(headers, "Authorization: Bearer {key}")?;
    }
    drop(headers);
    let result = child.wait_with_output()?;
    ensure!(result.status.success(), "model request failed");
    let reply: Value = serde_json::from_slice(&result.stdout)?;
    let text = reply["choices"][0]["message"]["content"]
        .as_str()
        .context("missing model reply")?
        .trim();
    ensure!(!text.is_empty(), "empty model reply");
    Ok(text
        .strip_prefix("```json")
        .and_then(|s| s.strip_suffix("```"))
        .unwrap_or(text)
        .trim()
        .into())
}
