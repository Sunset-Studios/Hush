//! Shared scalar frontend for record kernels and event blocks. Names resolve
//! to typed operands before any text enters the native frontend.
use super::*;
use state::Kind::{self, *};

use std::fmt::{self, Display, Formatter};

pub(crate) struct Scalar {
    pub(super) kind: Kind,
    node: Node,
}

enum Node {
    Integer(i64),
    Number(f64),
    Local(String),
    Input(usize),
    Member(String),
    Unary(String, Box<Scalar>),
    Binary(String, Box<Scalar>, Box<Scalar>),
    Select(Box<Scalar>, Box<Scalar>, Box<Scalar>),
    Invoke(Callee, Vec<Scalar>),
}

enum Callee {
    Intrinsic(String),
    Foreign(String),
}

impl Scalar {
    fn new(kind: Kind, node: Node) -> Self {
        Self { kind, node }
    }
    pub(super) fn local(kind: Kind, name: &str) -> Self {
        Self::new(kind, Node::Local(name.into()))
    }
    pub(super) fn member(kind: Kind, path: &str) -> Self {
        Self::new(kind, Node::Member(path.into()))
    }
    pub(super) fn boolean(value: bool) -> Self {
        Self::new(Bool, Node::Integer(i64::from(value)))
    }
    pub(super) fn reads(&self, path: &str) -> bool {
        match &self.node {
            Node::Member(name) => path == name,
            Node::Binary(_, a, b) => a.reads(path) || b.reads(path),
            Node::Unary(_, v) => v.reads(path),
            Node::Select(test, yes, no) => test.reads(path) || yes.reads(path) || no.reads(path),
            Node::Invoke(_, args) => args.iter().any(|v| v.reads(path)),
            _ => false,
        }
    }
    pub(super) fn boolean_literal(&self) -> bool {
        matches!(self.node, Node::Integer(0 | 1))
    }
    pub(crate) fn input(index: usize) -> Self {
        Self::new(Real, Node::Input(index))
    }
}

// The only conversion to the existing checked frontend's syntax.
impl Display for Scalar {
    fn fmt(&self, f: &mut Formatter<'_>) -> fmt::Result {
        match &self.node {
            Node::Integer(n) => write!(f, "{n}"),
            Node::Number(n) => write!(f, "{n:?}"),
            Node::Local(name) => f.write_str(name),
            Node::Input(i) => write!(f, "input[{i}]"),
            Node::Member(path) => write!(f, "state->{}", path.replace('.', "->")),
            Node::Unary(op, v) => write!(f, "({op} {v})"),
            Node::Binary(op, a, b) => write!(f, "({a} {op} {b})"),
            Node::Select(test, yes, no) => {
                // The core frontend takes the type of the first branch.
                if self.kind == Real && yes.kind != Real {
                    write!(f, "({test} ? (0.0 + {yes}) : {no})")
                } else {
                    write!(f, "({test} ? {yes} : {no})")
                }
            }
            Node::Invoke(target, args) => {
                match target {
                    Callee::Intrinsic(name) => f.write_str(name)?,
                    Callee::Foreign(name) => write!(f, "hc_external_{name}")?,
                }
                f.write_str("(")?;
                for (i, arg) in args.iter().enumerate() {
                    if i != 0 {
                        f.write_str(",")?;
                    }
                    arg.fmt(f)?;
                }
                f.write_str(")")
            }
        }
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
                Ok(Scalar::new(ty, Node::Unary(token, Box::new(v))))
            }
            n if n.as_bytes()[0].is_ascii_digit() => {
                if self.real_literals || n.contains(['.', 'e', 'E']) {
                    let value = n.parse::<f64>()?;
                    ensure!(value.is_finite(), "nonfinite literal");
                    Ok(Scalar::new(Real, Node::Number(value)))
                } else {
                    Ok(Scalar::new(Int, Node::Integer(n.parse::<i64>()?)))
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
                    _ if self.imports.contains(name) => (Callee::Foreign(name.into()), Real),
                    "sqrt" if args.len() == 1 => (Callee::Intrinsic(name.into()), Real),
                    "min" | "max" if args.len() == 2 => (
                        Callee::Intrinsic(name.into()),
                        common(args[0].kind, args[1].kind),
                    ),
                    _ => anyhow::bail!("unknown function or incorrect arguments for {name}"),
                };
                Ok(Scalar::new(ty, Node::Invoke(target, args)))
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
            lhs = Scalar::new(ty, Node::Binary(op, Box::new(lhs), Box::new(rhs)));
        }
        if level == 0 && self.eat("?") {
            let yes = self.parse(0)?;
            ensure!(self.eat(":"), "missing alternative");
            let no = self.parse(0)?;
            let kind = common(yes.kind, no.kind);
            return Ok(Scalar::new(
                kind,
                Node::Select(Box::new(lhs), Box::new(yes), Box::new(no)),
            ));
        }
        Ok(lhs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_and_type_check_before_emission() {
        let names = BTreeSet::from(["scale".to_string()]);
        let parse = |s: &str| {
            expression(s, false, &names, |n| {
                ensure!(n == "x", "unknown operand");
                Ok(Scalar::input(5))
            })
        };
        let value = parse("x < 2 ? 1 : scale(3 + 4 * x)").unwrap();
        assert_eq!(value.kind, Real);
        assert_eq!(
            value.to_string(),
            "((input[5] < 2) ? (0.0 + 1) : hc_external_scale((3 + (4 * input[5]))))"
        );
        for s in [
            "scale(,x)",
            "x, 1",
            "x % 2",
            "scale(x) x",
            "x ? 0",
            "alloc(x)",
            "hc_external_scale(x)",
        ] {
            assert!(parse(s).is_err(), "{s}");
        }
    }
}
