//! Accept common model wrappers without inventing missing fields, changing
//! strings, or picking between competing plans. Schema checking stays typed.
use anyhow::{Context, Result, ensure};
use serde::de::DeserializeOwned;
pub fn decode<T: DeserializeOwned>(reply: &str) -> Result<T> {
    let text = reply
        .trim_start()
        .strip_prefix("<think>")
        .and_then(|s| s.split_once("</think>"))
        .map_or(reply, |(_, s)| s)
        .trim();
    let start = text
        .find(['{', '['])
        .context("expected JSON object or array")?;
    let mut output = String::new();
    let (mut depth, mut quoted, mut escape) = (0usize, false, false);
    let mut comma = None;
    for (i, ch) in text[start..].char_indices() {
        if quoted {
            if escape {
                escape = false
            } else if ch == '\\' {
                escape = true
            } else if ch == '"' {
                quoted = false
            }
        } else {
            if matches!(ch, ']' | '}') {
                if let Some(index) = comma.take() {
                    output.truncate(index);
                }
                depth = depth
                    .checked_sub(1)
                    .context("unexpected closing delimiter")?;
            } else if matches!(ch, '[' | '{') {
                depth += 1;
            }
            if !ch.is_whitespace() {
                comma = (ch == ',').then_some(output.len());
            }
            quoted = ch == '"';
        }
        output.push(ch);
        if depth == 0 {
            ensure!(
                !text[start + i + 1..].contains(['{', '[']),
                "return exactly one JSON plan"
            );
            return Ok(serde_json::from_str(&output)?);
        }
    }
    anyhow::bail!("incomplete JSON plan")
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn handles_model_wrappers() {
        let x: serde_json::Value = decode(
            r#"<think>{}</think> Here is the plan:
~~~json
{"a":"b,}","nested":[1,2,],}
~~~"#,
        )
        .unwrap();
        assert_eq!(x["a"], "b,}");
        assert_eq!(x["nested"][1], 2);
        for bad in ["{} {}", "{", "[1,2", "{bad}"] {
            assert!(decode::<serde_json::Value>(bad).is_err());
        }
    }
}
