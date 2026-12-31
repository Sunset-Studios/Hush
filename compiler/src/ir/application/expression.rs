//! Shared scalar frontend for record kernels and event blocks. Names resolve
//! to typed operands before any text enters the native frontend.
use super::*;
use state::Kind::{self, *};

pub(crate) struct Scalar {
    pub(super) kind: Kind,
    pub(crate) code: String,
}
impl Scalar {
    pub(super) fn new(kind: Kind, code: impl Into<String>) -> Self {
        Self {
            kind,
            code: code.into(),
        }
    }
    pub(crate) fn input(index: usize) -> Self {
        Self::new(Real, format!("input[{index}]"))
    }
}

pub(crate) fn expression(
    text: &str,
    real_literals: bool,
    imports: &BTreeSet<String>,
    resolve: impl Fn(&str) -> Result<Scalar>,
) -> Result<Scalar> {
    ensure!(
        text.len() <= 200 && !text.contains("//") && !text.contains('`'),
        "invalid expression"
    );
    let tokens = pointers::lex(text)?;
    let mut parser = Parser {
        tokens: &tokens,
        real_literals,
        imports,
        resolve,
    };
    let value = parser.parse(0)?;
    ensure!(
        parser.tokens.is_empty(),
        "expected one scalar formula, unexpected {}",
        parser.peek()
    );
    Ok(value)
}

struct Parser<'a, F> {
    tokens: &'a [String],
    real_literals: bool,
    imports: &'a BTreeSet<String>,
    resolve: F,
}
fn common(a: Kind, b: Kind) -> Kind {
    if a == Real || b == Real {
        Real
    } else if a == Bool && b == Bool {
        Bool
    } else {
        Int
    }
}

impl<F: Fn(&str) -> Result<Scalar>> Parser<'_, F> {
    fn peek(&self) -> &str {
        self.tokens.first().map_or("", String::as_str)
    }
    fn take(&mut self) -> Result<String> {
        let (first, rest) = self.tokens.split_first().context("incomplete expression")?;
        self.tokens = rest;
        Ok(first.clone())
    }
    fn eat(&mut self, s: &str) -> bool {
        if self.peek() != s {
            return false;
        }
        self.tokens = &self.tokens[1..];
        true
    }
    fn atom(&mut self) -> Result<Scalar> {
        let token = self.take()?;
        match token.as_str() {
            "(" => {
                let v = self.parse(0)?;
                ensure!(self.eat(")"), "missing )");
                Ok(v)
            }
            "-" | "!" => {
                let v = self.atom()?;
                let ty = if token == "!" {
                    Bool
                } else {
                    common(v.kind, Int)
                };
                Ok(Scalar::new(ty, format!("({token} {})", v.code)))
            }
            n if n.as_bytes()[0].is_ascii_digit() => {
                if self.real_literals || n.contains(['.', 'e', 'E']) {
                    let value = n.parse::<f64>()?;
                    ensure!(value.is_finite(), "nonfinite literal");
                    Ok(Scalar::new(Real, format!("{value:?}")))
                } else {
                    Ok(Scalar::new(Int, n.parse::<i64>()?.to_string()))
                }
            }
            name if self.eat("(") => {
                let mut args = vec![];
                if !self.eat(")") {
                    loop {
                        args.push(self.parse(0)?);
                        if self.eat(")") {
                            break;
                        }
                        ensure!(self.eat(","), "missing argument separator");
                    }
                }
                let (target, ty) = match name {
                    _ if self.imports.contains(name) => (format!("hc_external_{name}"), Real),
                    "sqrt" if args.len() == 1 => (name.to_string(), Real),
                    "min" | "max" if args.len() == 2 => {
                        (name.to_string(), common(args[0].kind, args[1].kind))
                    }
                    _ => anyhow::bail!("unknown function or incorrect arguments for {name}"),
                };
                let values = args
                    .into_iter()
                    .map(|v| v.code)
                    .collect::<Vec<_>>()
                    .join(",");
                Ok(Scalar::new(ty, format!("{target}({values})")))
            }
            name if self.eat(".") => {
                let field = self.take()?;
                (self.resolve)(&format!("{name}.{field}"))
            }
            name => (self.resolve)(name),
        }
    }
    fn parse(&mut self, level: u8) -> Result<Scalar> {
        let mut lhs = self.atom()?;
        while let Some(p) = pointers::precedence(self.peek()) {
            if p < level {
                break;
            }
            let op = self.take()?;
            let rhs = self.parse(p + 1)?;
            let ty = if p <= 4 {
                Bool
            } else if lhs.kind == Real || rhs.kind == Real {
                Real
            } else {
                Int
            };
            ensure!(op != "%" || ty == Int, "remainder requires integers");
            lhs = Scalar::new(ty, format!("({} {op} {})", lhs.code, rhs.code));
        }
        if level == 0 && self.eat("?") {
            let yes = self.parse(0)?;
            ensure!(self.eat(":"), "missing alternative");
            let no = self.parse(0)?;
            let kind = common(yes.kind, no.kind);
            // The core frontend takes the type of the first branch.
            let first = if kind == Real && yes.kind != Real {
                format!("(0.0 + {})", yes.code)
            } else {
                yes.code
            };
            return Ok(Scalar::new(
                kind,
                format!("({} ? {first} : {})", lhs.code, no.code),
            ));
        }
        Ok(lhs)
    }
}
