//! Lower validated callbacks to typed numeric functions. The Rust
//! runtime receives only descriptors, never expressions or executable text.
use super::*;
use std::collections::BTreeMap;

pub(super) type Assignments = BTreeMap<String, Expr>;
const CONTEXT: [&str; 4] = ["i", "tick", "dt", "value"];

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum Expr {
    Uniform([f64; 2]),
    Text(String),
    Number(Number),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Rect {
    x: Expr,
    y: Expr,
    w: Expr,
    h: Expr,
    color: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Circle {
    pub(super) x: String,
    pub(super) y: String,
    pub(super) radius: f64,
    pub(super) color: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    #[serde(skip)]
    pub(super) imports: std::collections::BTreeSet<String>,
    pub(super) width: usize,
    pub(super) height: usize,
    pub(super) count: usize,
    pub(super) background: String,
    pub(super) init: Assignments,
    pub(super) update: Assignments,
    pub(super) actions: BTreeMap<String, Assignments>,
    pub(super) draw: Vec<Rect>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) circles: Vec<Circle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) space: Option<spatial::Space>,
}

pub(super) fn color(s: &str) -> Result<[u8; 3]> {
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
pub(super) struct Kernels {
    imports: std::collections::BTreeSet<String>,
    fields: Vec<String>,
    code: Vec<String>,
}

impl Kernels {
    fn compile(&mut self, expr: &Expr, initial: bool) -> Result<String> {
        let text = match expr {
            Expr::Uniform([lo, hi]) => {
                ensure!(
                    initial && lo <= hi && (hi - lo).is_finite(),
                    "invalid uniform initializer"
                );
                return Ok(format!("Op::Uniform({lo:?},{hi:?})"));
            }
            Expr::Text(s) => s.clone(),
            Expr::Number(n) => n.to_string(),
        };
        ensure!(
            text.len() <= 200 && !text.contains("//") && !text.contains('`'),
            "invalid callback"
        );
        // Accept a single scalar wrapped as a one-element list. Subscripts and
        // nested lists are still rejected by the expression allowlist.
        let text = text.trim();
        let text = text
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(text);
        if let Ok(n) = text.parse::<f64>() {
            ensure!(n.is_finite(), "nonfinite literal");
            return Ok(format!("Op::Literal({n:?})"));
        }
        let mut terms = vec![];
        let mut depth = 0usize;
        let mut tokens = pointers::lex(text)?.into_iter().peekable();
        while let Some(token) = tokens.next() {
            match token.as_str() {
                "(" => depth += 1,
                ")" => depth = depth.saturating_sub(1),
                "," if depth == 0 => anyhow::bail!(
                    "expected one scalar formula per item, got a list: {text}. Use the variable i for the zero-based index"
                ),
                _ => (),
            }
            if self.imports.contains(&token) && tokens.peek().is_some_and(|t| t == "(") {
                terms.push(format!("hc_external_{token}"));
                continue;
            }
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
        Ok(format!("Op::Call({})", self.intern(code)?))
    }

    pub(super) fn slot(&self, name: &str) -> Result<usize> {
        self.fields
            .iter()
            .position(|s| s == name)
            .with_context(|| format!("unknown field {name}"))
    }

    pub(super) fn intern(&mut self, code: String) -> Result<usize> {
        let index = if let Some(slot) = self.code.iter().position(|s| s == &code) {
            slot + 1
        } else {
            ensure!(self.code.len() < 64, "too many distinct callbacks");
            self.code.push(code);
            self.code.len()
        };
        Ok(index)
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
                && (1..=16).contains(&(self.draw.len() + self.circles.len())),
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
            imports: self.imports.clone(),
            fields: self.init.keys().cloned().collect(),
            code: vec![],
        };
        let space = spatial::layout(self.space.as_ref(), &mut k)?;
        let mut circles = vec![];
        for c in &self.circles {
            ensure!((0.5..=64.).contains(&c.radius), "invalid circle radius");
            circles.push(format!(
                "({},{},{},{:?})",
                k.slot(&c.x)?,
                k.slot(&c.y)?,
                c.radius as usize,
                color(&c.color)?
            ));
        }
        let init = k.assignments(&self.init, true)?;
        let update = k.assignments(&self.update, false)?;
        let indexed = self.update.values().any(|e| match e {
            Expr::Text(text) => text
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|v| v == "i"),
            _ => false,
        });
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
            {space}
            const INDEXED_MAP:bool={indexed};
            const CIRCLES:&[(usize,usize,usize,[u8;3])]=&[{}];
            const F:usize={};
            const FIELDS:[&str;F]={:?};
            const BACKGROUND:[u8;3]={:?};
            const INIT:[Op;F]={init};
            const UPDATE:[Op;F]={update};
            const ACTIONS:&[(&str,[Op;F])]=&[{}];
            const SHAPES:&[([Op;4],[u8;3])]=&[{}];",
            circles.join(","),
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
        let mut definitions = Documents::new();
        let mut run = String::from("double run() {");
        for (n, code) in kernels.code.iter().enumerate() {
            let call;
            let code = if kernels.imports.is_empty() {
                code
            } else {
                let name = format!("callback_{n}");
                definitions.insert(name.clone(), format!("double {name}() {{return {code};}}"));
                call = format!("{name}()");
                &call
            };
            run += &format!("if(input[0]=={}){{return {code};}}\n", n + 1);
        }
        run += "return 0.0;}";
        definitions.insert("run".into(), run);
        Ok(pointers::Source {
            definitions,
            workers: 1,
            shared: None,
            data: vec![],
            tests: vec![(vec![0.into()], vec![0.into()])],
        })
    }

    pub fn runtime(&self) -> Result<String> {
        let (k, data) = self.lower()?;
        let counters = if k.imports.is_empty() {
            2
        } else {
            k.code.len() + 2
        };
        Ok(template(include_str!("canvas.rs.in"))
            .replace("/* counters */", &counters.to_string())
            .replace("/* grid */", include_str!("spatial.rs.in"))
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
            imports: Default::default(),
            fields: vec!["level".into()],
            code: vec![],
        };
        for expr in [
            "[0, 0, 0, 0]",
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
