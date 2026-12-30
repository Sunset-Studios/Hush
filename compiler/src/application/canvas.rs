//! Lower validated callbacks to one typed numeric dispatch function. The Rust
//! runtime receives only descriptors, never expressions or executable text.
use super::*;
use std::collections::BTreeMap;

type Assignments = BTreeMap<String, Expr>;
const CONTEXT: [&str; 4] = ["i", "tick", "dt", "value"];

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
enum Expr {
    Text(String),
    Number(Number),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rect {
    x: Expr,
    y: Expr,
    w: Expr,
    h: Expr,
    color: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    width: usize,
    height: usize,
    count: usize,
    background: String,
    init: Assignments,
    update: Assignments,
    actions: BTreeMap<String, Assignments>,
    draw: Vec<Rect>,
}

fn color(s: &str) -> Result<[u8; 3]> {
    let s = s.strip_prefix('#').unwrap_or(s);
    ensure!(
        s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit()),
        "expected six RGB hex digits"
    );
    let [_, r, g, b] = u32::from_str_radix(s, 16)?.to_be_bytes();
    Ok([r, g, b])
}

fn identifier(s: &str) -> bool {
    s.len() <= 32
        && s.starts_with(|c: char| c.is_ascii_alphabetic())
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

#[derive(Default)]
struct Kernels {
    fields: Vec<String>,
    code: Vec<String>,
}

impl Kernels {
    fn compile(&mut self, expr: &Expr, initial: bool) -> Result<String> {
        let text = match expr {
            Expr::Text(s) => s.clone(),
            Expr::Number(n) => n.to_string(),
        };
        ensure!(
            text.len() <= 200 && !text.contains("//") && !text.contains('`'),
            "invalid callback"
        );
        if let Ok(n) = text.parse::<f64>() {
            ensure!(n.is_finite(), "nonfinite literal");
            return Ok(format!("Op::Literal({n:?})"));
        }
        let mut terms = vec![];
        for token in pointers::lex(&text)? {
            let slot = CONTEXT.iter().position(|s| *s == token).or_else(|| {
                self.fields
                    .iter()
                    .position(|s| s == &token)
                    .map(|n| n + CONTEXT.len())
            });
            if let Some(n) = slot {
                ensure!(!initial || n == 0, "initializers may only read i");
                terms.push(format!("input[{}]", n + 1));
            } else if let Ok(n) = token.parse::<f64>() {
                ensure!(n.is_finite(), "nonfinite literal");
                terms.push(format!("{n:?}"));
            } else {
                ensure!(
                    matches!(
                        token.as_str(),
                        "+" | "-" | "*" | "/" | "(" | ")" | "," | "min" | "max" | "sqrt"
                    ),
                    "unknown callback token {token}"
                );
                terms.push(token);
            }
        }
        ensure!(!terms.is_empty(), "empty callback");
        let code = terms.join(" ");
        let index = if let Some(slot) = self.code.iter().position(|s| s == &code) {
            slot + 1
        } else {
            ensure!(self.code.len() < 64, "too many distinct callbacks");
            self.code.push(code);
            self.code.len()
        };
        Ok(format!("Op::Call({index})"))
    }

    fn assignments(&mut self, map: &Assignments, initial: bool) -> Result<String> {
        ensure!(
            map.keys().all(|k| self.fields.contains(k)),
            "assignment to undeclared field"
        );
        let mut ops = vec![];
        for field in self.fields.clone() {
            ops.push(match map.get(&field) {
                Some(expr) => self.compile(expr, initial)?,
                None => "Op::Keep".into(),
            });
        }
        Ok(format!("[{}]", ops.join(",")))
    }
}

impl Plan {
    fn lower(&self) -> Result<(Kernels, String)> {
        ensure!(
            (32..=4096).contains(&self.width)
                && (32..=4096).contains(&self.height)
                && (1..=250000).contains(&self.count),
            "invalid dimensions or count"
        );
        ensure!(
            (1..=16).contains(&self.init.len())
                && self.actions.len() <= 16
                && (1..=16).contains(&self.draw.len()),
            "expected 1–16 fields, up to 16 actions and 1–16 shapes"
        );
        for name in self.init.keys() {
            ensure!(
                identifier(name)
                    && !CONTEXT.contains(&name.as_str())
                    && !matches!(name.as_str(), "min" | "max" | "sqrt"),
                "invalid field {name}"
            );
        }
        let mut k = Kernels {
            fields: self.init.keys().cloned().collect(),
            code: vec![],
        };
        let init = k.assignments(&self.init, true)?;
        let update = k.assignments(&self.update, false)?;
        let mut actions = vec![];
        for (name, assign) in &self.actions {
            ensure!(
                identifier(name) && !matches!(name.as_str(), "pause" | "quit" | "reset" | "reload"),
                "invalid or reserved command {name}"
            );
            actions.push(format!("({name:?},{})", k.assignments(assign, false)?));
        }
        let mut shapes = vec![];
        for rect in &self.draw {
            let geometry = [&rect.x, &rect.y, &rect.w, &rect.h]
                .into_iter()
                .map(|e| k.compile(e, false))
                .collect::<Result<Vec<_>>>()?;
            shapes.push(format!(
                "([{}],{:?})",
                geometry.join(","),
                color(&rect.color)?
            ));
        }
        let data = format!(
            "
            const F:usize={};
            const FIELDS:[&str;F]={:?};
            const BACKGROUND:[u8;3]={:?};
            const INIT:[Op;F]={init};
            const UPDATE:[Op;F]={update};
            const ACTIONS:&[(&str,[Op;F])]=&[{}];
            const SHAPES:&[([Op;4],[u8;3])]=&[{}];",
            k.fields.len(),
            k.fields,
            color(&self.background)?,
            actions.join(","),
            shapes.join(",")
        );
        Ok((k, data))
    }

    pub(super) fn source(&self) -> Result<pointers::Source> {
        let (kernels, _) = self.lower()?;
        let mut run = String::from("double run() {");
        for (n, code) in kernels.code.iter().enumerate() {
            run += &format!("if(input[0]=={}){{return {code};}}\n", n + 1);
        }
        run += "return 0.0;}";
        Ok(pointers::Source {
            definitions: Documents::from([("run".into(), run)]),
            workers: 1,
            shared: None,
            data: vec![],
            tests: vec![(vec![0.into()], vec![0.into()])],
        })
    }

    pub(super) fn runtime(&self) -> Result<String> {
        let (_, data) = self.lower()?;
        Ok(template(include_str!("canvas.rs.in"))
            .replace("/* descriptors */", &data)
            .replace(
                "/* canvas */",
                &format!("({}, {})", self.width, self.height),
            )
            .replace("/* population */", &self.count.to_string()))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn checked_callbacks_have_no_memory_or_source_access() {
        let mut kernels = Kernels {
            fields: vec!["level".into()],
            code: vec![],
        };
        for expr in [
            "input[0]",
            "return 0",
            "i; exit()",
            "alloc(Row)",
            "level // comment",
            "*ptr",
            "NaN",
            "1e900",
            "unknown",
        ] {
            assert!(
                kernels.compile(&Expr::Text(expr.into()), false).is_err(),
                "{expr}"
            );
        }
        assert!(kernels.compile(&Expr::Text("level".into()), true).is_err());
        let expr = Expr::Text("min(level + value, 2*i)".into());
        for _ in 0..2 {
            assert_eq!(kernels.compile(&expr, false).unwrap(), "Op::Call(1)");
        }
        assert_eq!(kernels.code.len(), 1);
    }

    #[test]
    fn rejects_bad_layouts_before_linking() {
        let original = json!({"width":100,"height":100,"count":2,"background":"123456","init":{"x":"i"},"update":{},"actions":{},"draw":[{"x":"x","y":2,"w":1,"h":1,"color":"ffffff"}]});
        for (key, value) in [
            ("count", json!(250001)),
            ("background", json!("abcdefg")),
            ("init", json!({"tick":1})),
            ("actions", json!({"quit":{}})),
            ("update", json!({"other":"x"})),
            ("draw", json!([])),
        ] {
            let mut v = original.clone();
            v[key] = value;
            assert!(
                serde_json::from_value::<Plan>(v).unwrap().source().is_err(),
                "{key}"
            );
        }
    }
}
