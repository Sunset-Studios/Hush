//! Closed, typed model output. No model text is passed to a host compiler.
//! Pointers originate only from zeroed arena slots, typed fields, or null.
//! The arena never moves or frees individual objects during one invocation.
mod local_array;
mod memory;
mod vector;
use crate::ir::{Inst::*, Offset::*, Value::*, *};
use crate::spec::Documents;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use serde_json::Number;
use std::collections::BTreeMap;

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub definitions: Documents,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub data: Vec<f64>,
    #[serde(default = "single_worker")]
    pub workers: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shared: Option<String>,
    pub tests: Vec<(Vec<Number>, Vec<Number>)>,
}

fn single_worker() -> usize {
    1
}

pub fn numeric(docs: &Documents) -> bool {
    docs.values().any(|doc| {
        let text = doc.to_ascii_lowercase();
        [
            "floating-point",
            "floating point",
            "double precision",
            "double function",
            "double field",
            "float64",
            "f64",
            "binary64",
        ]
        .iter()
        .any(|word| text.contains(word))
    })
}

pub const NUMERIC: &str = include_str!("../prompts/numeric.md");
pub const PROMPT: &str = include_str!("../prompts/pointers.md");

impl crate::Compiler {
    pub fn pointer_program(
        &self,
        docs: &Documents,
        prompt: &str,
        graph: Option<&crate::semantic::Graph>,
        previous: Option<&Source>,
    ) -> Result<crate::Program> {
        let mut definitions = Documents::new();
        let tests = docs
            .values()
            .flat_map(|s| crate::arrays::number_examples(s))
            .collect::<Vec<_>>();
        ensure!(
            !tests.is_empty(),
            "give input and expected result arrays on one line"
        );
        for (name, text) in docs {
            if !self.fresh
                && let Some(graph) = graph
                && graph.inputs.get(name) == Some(&self.inputs[name])
                && let Some(code) = previous.and_then(|p| p.definitions.get(name))
            {
                self.event(format!("Reusing definition from {name}"));
                definitions.insert(name.clone(), code.clone());
                continue;
            }
            self.event(format!("Generating definition from {name}"));
            let code = self.request(prompt, serde_json::Value::String(text.clone()))?;
            definitions.insert(name.clone(), code);
        }
        Ok(crate::Program {
            name: "program".into(),
            pointer: Some(Source {
                definitions,
                tests,
                data: vec![],
                workers: 1,
                shared: None,
            }),
            ..Default::default()
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ty {
    Int,
    Real,
    Vec3,
    Ptr(usize),
    Null,
}
use Ty::*;

struct Function {
    result: Ty,
    params: Vec<(String, Ty)>,
    start: usize,
    end: usize,
    counter: usize,
}

#[derive(Default)]
struct Layout {
    name: String,
    fields: Vec<(String, Ty)>,
}

#[derive(Default)]
struct Emitter {
    profile_loops: bool,
    counter: usize,
    memory: Option<BTreeMap<String, Code>>,
    imports: BTreeMap<String, Foreign>,
    tokens: Vec<String>,
    pos: usize,
    layouts: Vec<Layout>,
    real_input: bool,
    data_len: usize,
    writes: bool,
    shared: Option<String>,
    functions: BTreeMap<String, Function>,
    locals: Vec<(String, Ty, usize, Option<usize>)>,
    frame_bytes: usize,
    code: Code,
    label: usize,
    nesting: usize,
    loops: Vec<(usize, usize)>,
    kernel: std::ops::Range<usize>,
    sites: std::collections::BTreeSet<usize>,
}

pub(crate) fn lex(text: &str) -> Result<Vec<String>> {
    let mut tokens = vec![];
    for line in text.lines() {
        if line.trim().starts_with("```") {
            continue;
        }
        let mut s = line.split("//").next().unwrap().trim();
        while !s.is_empty() {
            let size = if s.as_bytes()[0].is_ascii_digit() {
                let mut i = s.bytes().take_while(u8::is_ascii_digit).count();
                if s[i..].starts_with('.') {
                    i += 1;
                    i += s[i..].bytes().take_while(u8::is_ascii_digit).count();
                }
                if s[i..].starts_with(['e', 'E']) {
                    i += 1;
                    if s[i..].starts_with(['-', '+']) {
                        i += 1
                    }
                    i += s[i..].bytes().take_while(u8::is_ascii_digit).count();
                }
                i
            } else if [
                "++", "--", "+=", "-=", "*=", "/=", "->", "==", "!=", "<=", ">=", "&&", "||",
            ]
            .iter()
            .any(|p| s.starts_with(p))
            {
                2
            } else if "{}[](),;+-*/%!<>=.?:".contains(s.as_bytes()[0] as char) {
                1
            } else {
                s.bytes()
                    .take_while(|c| c.is_ascii_alphanumeric() || *c == b'_')
                    .count()
            };
            ensure!(size > 0, "unsupported token near {:.24}", s);
            tokens.push(s[..size].to_owned());
            s = s[size..].trim_start();
        }
    }
    Ok(tokens)
}

pub(crate) fn precedence(op: &str) -> Option<u8> {
    Some(match op {
        "||" => 1,
        "&&" => 2,
        "==" | "!=" => 3,
        "<" | ">" | "<=" | ">=" => 4,
        "+" | "-" => 5,
        "*" | "/" | "%" => 6,
        _ => return None,
    })
}

impl Emitter {
    fn peek(&self) -> &str {
        self.tokens.get(self.pos).map_or("", String::as_str)
    }
    fn eat(&mut self, s: &str) -> bool {
        if self.peek() == s {
            self.pos += 1;
            true
        } else {
            false
        }
    }
    fn need(&mut self, s: &str) -> Result<()> {
        ensure!(self.eat(s), "expected {s}, found {}", self.peek());
        Ok(())
    }
    fn id(&mut self) -> Result<String> {
        let s = self.peek().to_string();
        ensure!(
            s.len() <= 48
                && s.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
            "invalid identifier {s}"
        );
        self.pos += 1;
        Ok(s)
    }
    fn type_id(&self, name: &str) -> Result<usize> {
        self.layouts
            .iter()
            .position(|l| l.name == name)
            .with_context(|| format!("unknown structure {name}"))
    }
    fn kind(&mut self) -> Result<Ty> {
        if self.eat("vec3") {
            return Ok(Vec3);
        }
        if self.eat("int") || self.eat("bool") {
            return Ok(Int);
        }
        if self.eat("double") || self.eat("float") {
            return Ok(Real);
        }
        self.eat("struct");
        let name = self.id()?;
        self.need("*")?;
        Ok(Ptr(self.type_id(&name)?))
    }
    fn layout(&mut self) -> Result<()> {
        self.eat("typedef");
        self.need("struct")?;
        let record = self.id()?;
        let idx = self.type_id(&record)?;
        self.need("{")?;
        let mut fields = vec![];
        while !self.eat("}") {
            let ty = self.kind()?;
            ensure!(ty != Vec3, "vector fields are unsupported");
            loop {
                let name = self.id()?;
                ensure!(
                    fields.len() < 32 && !fields.iter().any(|(n, _)| n == &name),
                    "duplicate field or too many fields"
                );
                fields.push((name, ty));
                if !self.eat(",") {
                    break;
                }
                if matches!(ty, Ptr(_)) {
                    self.need("*")?
                }
            }
            self.need(";")?;
        }
        ensure!(!fields.is_empty(), "empty structure");
        if self.peek() == record {
            self.pos += 1
        }
        self.need(";")?;
        self.layouts[idx].fields = fields;
        Ok(())
    }
    fn stride(&self) -> usize {
        self.layouts
            .iter()
            .map(|l| l.fields.len())
            .max()
            .unwrap_or(1)
    }
    fn signatures(&mut self) -> Result<()> {
        while !self.peek().is_empty() {
            let result = if self.tokens.get(self.pos + 1).is_some_and(|s| s == "(") {
                Int
            } else {
                self.kind()?
            };
            let name = self.id()?;
            ensure!(
                !matches!(
                    name.as_str(),
                    "pow"
                        | "vec3"
                        | "dot"
                        | "normalize"
                        | "alloc"
                        | "min"
                        | "max"
                        | "abs"
                        | "sqrt"
                        | "byte"
                        | "hc_word"
                        | "hc_integer"
                        | "input"
                        | "length"
                        | "NULL"
                ) && !self.functions.contains_key(&name)
                    && self.functions.len() < 64,
                "duplicate, reserved or excess function {name}"
            );
            self.need("(")?;
            let mut params: Vec<(String, Ty)> = vec![];
            self.eat("void");
            if !self.eat(")") {
                loop {
                    ensure!(params.len() < 8, "too many arguments");
                    // Allow grouped scalar parameters such as (double x, y).
                    // A pointer parameter always needs its own explicit type.
                    let grouped = self
                        .tokens
                        .get(self.pos + 1)
                        .is_some_and(|s| matches!(s.as_str(), "," | ")"));
                    let ty = if grouped {
                        params
                            .last()
                            .map(|p| p.1)
                            .filter(|t| matches!(t, Int | Real))
                            .with_context(|| {
                                format!("missing type for {} in {name}", self.peek())
                            })?
                    } else {
                        self.kind()
                            .with_context(|| format!("parameter {} of {name}", params.len() + 1))?
                    };
                    params.push((self.id()?, ty));
                    if !self.eat(",") {
                        break;
                    }
                }
                self.need(")")?;
            }
            ensure!(
                params.iter().map(|(_, ty)| ty.words()).sum::<usize>() <= 8,
                "arguments exceed eight words"
            );
            let start = self.pos;
            self.need("{")?;
            let mut depth = 1;
            while depth > 0 {
                ensure!(!self.peek().is_empty(), "unclosed function {name}");
                match self.peek() {
                    "{" => depth += 1,
                    "}" => depth -= 1,
                    _ => {}
                }
                self.pos += 1;
            }
            self.functions.insert(
                name,
                Function {
                    result,
                    params,
                    start,
                    end: self.pos,
                    counter: self.functions.len() + 1,
                },
            );
        }
        ensure!(
            self.functions
                .get("run")
                .is_some_and(|f| matches!(f.result, Int | Real) && f.params.is_empty()),
            "expected a numeric run()"
        );
        Ok(())
    }
    fn emit(&mut self, op: Inst) {
        self.code.push(op)
    }
    fn check_finite(&mut self, reg: Slot) {
        let target = if self.kernel.contains(&self.pos) {
            let offset = self.pos - self.kernel.start;
            self.sites.insert(offset);
            format!("Lfault{offset}")
        } else {
            "Lnonfinite".into()
        };
        self.emit(CheckFinite(reg, target));
    }
    fn next_label(&mut self) -> usize {
        self.label += 1;
        self.label
    }
    fn mark(&mut self, id: usize) {
        self.emit(Label(format!("Lbranch{id}")));
    }
    fn push(&mut self) {
        self.emit(Push(0));
    }
    fn pop(&mut self, r: usize) {
        self.emit(Pop(r));
    }
    fn declare(&mut self, name: String, ty: Ty) -> Result<usize> {
        ensure!(
            self.locals.iter().all(|(n, _, _, _)| n != &name),
            "duplicate local {name}"
        );
        // Allocate consecutive words and reuse storage after leaving a scope.
        let slot = self.locals.last().map_or(8, |(_, kind, base, count)| {
            base + 8 * kind.words() * count.unwrap_or(1)
        });
        let end = slot + 8 * (ty.words() - 1);
        ensure!(end <= 4080, "stack frame exceeds 4080 bytes");
        self.frame_bytes = self.frame_bytes.max(end);
        self.locals.push((name, ty, slot, None));
        Ok(slot)
    }
    fn local(&self, name: &str) -> Result<(usize, Ty)> {
        self.locals
            .iter()
            .find(|(n, _, _, _)| n == name)
            .filter(|(_, _, _, count)| count.is_none())
            .map(|(_, ty, slot, _)| (*slot, *ty))
            .with_context(|| format!("unknown variable {name}"))
    }
    fn field(&mut self, idx: usize) -> Result<(usize, Ty)> {
        let name = self.id()?;
        let fields = &self.layouts[idx].fields;
        let i = fields
            .iter()
            .position(|(n, _)| n == &name)
            .with_context(|| format!("unknown field {name}"))?;
        let ty = fields[i].1;
        self.emit(IfZero(0, "Lnull".into()));
        Ok((i * 8, ty))
    }
    fn function(&mut self, name: &str) -> Result<()> {
        let f = &self.functions[name];
        let (result, params, end, counter) = (f.result, f.params.clone(), f.end, f.counter * 8);
        self.counter = counter;
        self.pos = f.start;
        self.locals.clear();
        self.emit(Label(format!("Lfn_{name}")));
        // During setup the published root is null, so recursive calls still
        // execute the initializer. Afterwards even indirect calls reuse it.
        if self.shared.as_deref() == Some(name) {
            self.emit(Load(0, CONTEXT, Bytes(40)));
            self.emit(IfZero(0, "Lsetup".into()));
            self.emit(Resume);
            self.emit(Label("Lsetup".into()));
        }
        self.emit(Binary(IntOp::SubFlags, FUEL, FUEL, Imm(1)));
        self.emit(Branch(Cond::Below, "Llimit".into()));
        self.emit(Binary(IntOp::SubFlags, DEPTH, DEPTH, Imm(1)));
        self.emit(Branch(Cond::Below, "Llimit".into()));
        self.emit(Load(9, STATS, Bytes(counter)));
        self.emit(Binary(IntOp::Add, 9, 9, Imm(1)));
        self.emit(Store(9, STATS, Bytes(counter)));
        let prologue = self.code.len();
        self.emit(Enter(0));
        self.frame_bytes = 0;
        let mut i = 0;
        for (arg, ty) in params {
            let slot = self.declare(arg, ty)?;
            self.transfer(true, i, slot, ty);
            i += ty.words();
        }
        self.statement(result)?;
        ensure!(self.pos == end, "invalid body");
        self.code[prologue] = Enter(self.frame_bytes);
        self.emit(Jump("Lmissing".into()));
        Ok(())
    }
    fn statement(&mut self, result: Ty) -> Result<()> {
        self.nesting += 1;
        ensure!(self.nesting <= 48, "statement nesting limit");
        if self.eat("{") {
            let before = self.locals.len();
            while !self.eat("}") {
                self.statement(result)?
            }
            self.locals.truncate(before);
        } else if matches!(self.peek(), "while" | "for") {
            let counted = self.peek() == "for";
            self.pos += 1;
            self.need("(")?;
            let before = self.locals.len();
            if counted {
                self.simple(true)?;
                self.need(";")?;
            }
            let top = self.next_label();
            let end = self.next_label();
            self.mark(top);
            self.emit(Binary(IntOp::SubFlags, FUEL, FUEL, Imm(1)));
            self.emit(Branch(Cond::Below, "Llimit".into()));
            if self.profile_loops {
                self.emit(Load(9, STATS, Bytes(self.counter)));
                self.emit(Binary(IntOp::Add, 9, 9, Imm(1)));
                self.emit(Store(9, STATS, Bytes(self.counter)));
            }
            self.condition()?;
            // Parse the step in the initializer's scope, emit it after the body.
            let step = if counted {
                self.need(";")?;
                let start = self.code.len();
                self.simple(false)?;
                self.code.split_off(start)
            } else {
                Vec::new()
            };
            self.need(")")?;
            self.emit(IfZero(0, format!("Lbranch{end}")));
            let next = self.next_label();
            self.loops.push((next, end));
            self.statement(result)?;
            self.loops.pop();
            self.mark(next);
            self.code.extend(step);
            self.locals.truncate(before);
            self.emit(Jump(format!("Lbranch{top}")));
            self.mark(end);
        } else if self.eat("if") {
            self.need("(")?;
            self.condition()?;
            self.need(")")?;
            let skip = self.next_label();
            self.emit(IfZero(0, format!("Lbranch{skip}")));
            let before = self.locals.len();
            self.statement(result)?;
            self.locals.truncate(before);
            if self.eat("else") {
                let end = self.next_label();
                self.emit(Jump(format!("Lbranch{end}")));
                self.mark(skip);
                self.statement(result)?;
                self.locals.truncate(before);
                self.mark(end);
            } else {
                self.mark(skip)
            }
        } else if matches!(self.peek(), "break" | "continue") {
            let (next, end) = *self.loops.last().context("outside loop")?;
            let target = if self.eat("break") {
                end
            } else {
                self.need("continue")?;
                next
            };
            self.need(";")?;
            self.emit(Jump(format!("Lbranch{target}")));
        } else if self.eat("return") {
            self.value(result)?;
            self.need(";")?;
            self.emit(Binary(IntOp::Add, DEPTH, DEPTH, Imm(1)));
            self.emit(Leave);
        } else {
            self.simple(true)?;
            self.need(";")?;
        }
        self.nesting -= 1;
        Ok(())
    }
    fn simple(&mut self, allow_declaration: bool) -> Result<()> {
        if matches!(
            self.peek(),
            "struct" | "int" | "double" | "float" | "vec3" | "bool"
        ) || self.layouts.iter().any(|l| l.name == self.peek())
        {
            ensure!(allow_declaration, "unexpected declaration in loop step");
            let ty = self.kind()?;
            loop {
                let name = self.id()?;
                if self.eat("[") {
                    return self.array_declaration(name, ty);
                }
                if self.eat("=") {
                    self.value(ty)?
                } else {
                    self.emit(Copy(0, Imm(0)));
                    if ty == Vec3 {
                        self.emit(Copy(1, Imm(0)));
                        self.emit(Copy(2, Imm(0)));
                    }
                }
                let slot = self.declare(name, ty)?;
                self.transfer(true, 0, slot, ty);
                if !self.eat(",") {
                    break;
                }
                if matches!(ty, Ptr(_)) {
                    self.need("*")?
                }
            }
        } else if matches!(self.peek(), "++" | "--")
            || self
                .tokens
                .get(self.pos + 1)
                .is_some_and(|s| matches!(s.as_str(), "++" | "--" | "+=" | "-=" | "*=" | "/="))
        {
            // In a standalone statement or loop step the update value is discarded.
            let (name, op) = if matches!(self.peek(), "++" | "--") {
                let op = self.peek().to_owned();
                self.pos += 1;
                (self.id()?, op)
            } else {
                let name = self.id()?;
                let op = self.peek().to_owned();
                self.pos += 1;
                (name, op)
            };
            let (slot, ty) = self.local(&name)?;
            self.transfer(false, 0, slot, ty);
            self.push_value(ty);
            let rhs = if op.ends_with('=') {
                self.expr(0)?
            } else {
                self.emit(Copy(0, Imm(1)));
                Int
            };
            self.pop_left(ty);
            ensure!(self.binary(&op[..1], ty, rhs)? == ty, "invalid update");
            self.transfer(true, 0, slot, ty);
        } else {
            let start = self.pos;
            self.expr(0)?;
            if self.peek() == "="
                && matches!(self.tokens[start].as_str(), "data" | "input")
                && self.tokens[start + 1] == "["
            {
                anyhow::bail!("{} is read-only", self.tokens[start]);
            }
        }
        Ok(())
    }
    fn condition(&mut self) -> Result<()> {
        let ty = self.expr(0)?;
        self.truth(ty)?;
        Ok(())
    }
    fn truth(&mut self, ty: Ty) -> Result<()> {
        ensure!(ty != Vec3, "condition requires a scalar");
        if ty == Real {
            self.emit(FromBits(0, 0));
            self.emit(CompareFloat(0, None));
            self.emit(Bool(0, Cond::Ne));
        }
        Ok(())
    }
    fn value(&mut self, expected: Ty) -> Result<()> {
        let actual = self.expr(0)?;
        if actual == Int && expected == Real {
            self.emit(ToFloat(0, 0));
            self.emit(FloatBits(0, 0));
        } else {
            ensure!(
                actual == expected || (matches!(expected, Ptr(_)) && actual == Null),
                "expected {expected:?}, got {actual:?}{}",
                if self.kernel.contains(&self.pos) {
                    let start = self.kernel.start.max(self.pos.saturating_sub(12));
                    format!(" near {}", self.tokens[start..self.pos].join(" "))
                } else {
                    String::new()
                }
            );
        }
        Ok(())
    }
    fn call(&mut self, name: &str) -> Result<Ty> {
        if let Some(f) = self.imports.get(name).cloned() {
            for (i, width) in f.params.iter().enumerate() {
                if i > 0 {
                    self.need(",")?;
                }
                self.value(Real)?;
                if *width == Width::F32 {
                    // Strip the sign before comparing the ordered magnitudes.
                    self.emit(Binary(IntOp::Shl, 9, 0, Imm(1)));
                    self.emit(Copy(10, Imm(f64::from(f32::MAX).to_bits() << 1)));
                    self.emit(Compare(9, Reg(10)));
                    self.emit(Branch(Cond::Above, "Lnonfinite".into()));
                }
                self.push();
            }
            self.need(")")?;
            for i in (0..f.params.len()).rev() {
                self.pop(i);
            }
            self.emit(ForeignCall(f));
            self.check_finite(0);
            return Ok(Real);
        }
        if matches!(name, "vec3" | "normalize" | "dot") {
            return self.vector_call(name);
        }
        // Application functions use the existing bounded output ABI. Each
        // numeric word is an f64 and is written only after checking all 8 bytes.
        if name == "hc_word" || name == "hc_integer" {
            self.value(Real)?;
            self.need(")")?;
            if name == "hc_integer" {
                self.emit(FromBits(0, 0));
                self.emit(ToInt(0, 0));
                return Ok(Int);
            }
            self.writes = true;
            self.emit(Load(9, CONTEXT, Bytes(0)));
            self.emit(Load(10, CONTEXT, Bytes(8)));
            self.emit(Load(11, CONTEXT, Bytes(16)));
            self.emit(Binary(IntOp::Add, 9, 9, Reg(10)));
            self.emit(Binary(IntOp::Add, 10, 10, Imm(8)));
            self.emit(Compare(10, Reg(11)));
            self.emit(Branch(Cond::Above, "Lbyte".into()));
            self.emit(Store(0, 9, Bytes(0)));
            self.emit(Store(10, CONTEXT, Bytes(8)));
            self.emit(Copy(0, Imm(0)));
            return Ok(Int);
        }
        if name == "byte" {
            let ty = self.expr(0)?;
            self.need(")")?;
            ensure!(matches!(ty, Int | Real), "byte needs a number");
            if ty == Real {
                self.emit(FromBits(0, 0));
                self.emit(ToInt(0, 0));
            }
            self.writes = true;
            self.emit(Compare(0, Imm(255)));
            self.emit(Branch(Cond::Above, "Lbyte".into()));
            self.emit(Load(9, CONTEXT, Bytes(0)));
            self.emit(Load(10, CONTEXT, Bytes(8)));
            self.emit(Load(11, CONTEXT, Bytes(16)));
            self.emit(Compare(10, Reg(11)));
            self.emit(Branch(Cond::AtLeast, "Lbyte".into()));
            self.emit(StoreByte(0, 9, 10));
            self.emit(Binary(IntOp::Add, 10, 10, Imm(1)));
            self.emit(Store(10, CONTEXT, Bytes(8)));
            self.emit(Copy(0, Imm(0)));
            return Ok(Int);
        }
        if name == "alloc" {
            let id = if self.peek() == ")" {
                ensure!(self.layouts.len() == 1, "specify alloc(Type)");
                0
            } else {
                self.eat("struct");
                let ty = self.id()?;
                self.type_id(&ty)?
            };
            self.need(")")?;
            self.emit(Compare(ARENA, Reg(LIMIT)));
            self.emit(Branch(Cond::AtLeast, "Lfull".into()));
            self.emit(Copy(0, Reg(ARENA)));
            self.emit(Binary(
                IntOp::Add,
                ARENA,
                ARENA,
                Imm((self.stride() * 8) as u64),
            ));
            let offset = (1 + self.functions.len()) * 8;
            self.emit(Load(9, STATS, Bytes(0)));
            self.emit(Binary(IntOp::Add, 10, STATS, Imm((offset) as u64)));
            self.emit(Copy(11, Imm((id) as u64)));
            self.emit(Store(11, 10, Index(9)));
            self.emit(Binary(IntOp::Add, 9, 9, Imm(1)));
            self.emit(Store(9, STATS, Bytes(0)));
            return Ok(Ptr(id));
        }
        if name == "abs" {
            let arg = self.expr(0)?;
            if arg == Real {
                self.need(")")?;
                self.emit(Binary(IntOp::And, 0, 0, Imm(0x7fffffffffffffff)));
                return Ok(Real);
            }
            ensure!(arg == Int, "expected scalar");
            self.need(")")?;
            // Negating the minimum signed integer must fault even for abs.
            self.emit(Unary(UnaryOp::NegFlags, 9, 0));
            self.emit(Branch(Cond::Overflow, "Loverflow".into()));
            self.emit(Select(0, 9, 0, Cond::Gt));
            return Ok(Int);
        }
        if name == "pow" {
            self.value(Real)?;
            self.need(",")?;
            let power = self
                .peek()
                .parse::<f64>()
                .context("pow expects a small integer literal")?;
            ensure!(
                (1.0..=16.0).contains(&power) && power.fract() == 0.0,
                "pow exponent must be 1..16"
            );
            self.pos += 1;
            self.need(")")?;
            self.emit(FromBits(0, 0));
            self.emit(FromBits(1, 0));
            for _ in 1..power as usize {
                self.emit(Float(FloatOp::Mul, 0, 0, 1));
            }
            self.finite();
            return Ok(Real);
        }
        if name == "sqrt" {
            self.value(Real)?;
            self.need(")")?;
            self.emit(FromBits(0, 0));
            self.emit(Sqrt(0, 0));
            self.finite();
            return Ok(Real);
        }
        if matches!(name, "min" | "max") {
            let a = self.expr(0)?;
            self.push_value(a);
            self.need(",")?;
            let b = self.expr(0)?;
            self.pop_left(a);
            self.need(")")?;
            return self.binary(name, a, b);
        }
        let f = self
            .functions
            .get(name)
            .with_context(|| format!("unknown function {name}"))?;
        let (params, result) = (f.params.clone(), f.result);
        for (i, (_, ty)) in params.iter().enumerate() {
            ensure!(
                self.peek() != ")",
                "{name} declares {} parameters but caller supplies {i}. Match the required signature exactly",
                params.len()
            );
            if i > 0 {
                self.need(",")?
            }
            self.value(*ty)?;
            for j in 0..ty.words() {
                self.emit(Push(j));
            }
        }
        ensure!(
            self.peek() != ",",
            "{name} declares {} parameters but caller supplies more. Match the required signature exactly",
            params.len()
        );
        self.need(")")?;
        for i in (0..params.iter().map(|p| p.1.words()).sum::<usize>()).rev() {
            self.pop(i)
        }
        self.emit(Call(format!("Lfn_{name}")));
        Ok(result)
    }
    fn atom(&mut self, assign: bool) -> Result<Ty> {
        if self.eat("!") {
            let t = self.expr(7)?;
            self.truth(t)?;
            self.emit(Compare(0, Imm(0)));
            self.emit(Bool(0, Cond::Eq));
            return Ok(Int);
        }
        if self.eat("-") {
            let ty = self.expr(7)?;
            if ty == Vec3 {
                for i in 0..3 {
                    self.emit(Binary(IntOp::Xor, i, i, Imm(0x8000000000000000)));
                }
                return Ok(Vec3);
            }
            if ty == Real {
                self.emit(Binary(IntOp::Xor, 0, 0, Imm(0x8000000000000000)));
                return Ok(Real);
            }
            ensure!(ty == Int, "cannot negate pointer");
            self.emit(Unary(UnaryOp::NegFlags, 0, 0));
            self.emit(Branch(Cond::Overflow, "Loverflow".into()));
            return Ok(Int);
        }
        if self.memory.is_some()
            && self
                .peek()
                .starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        {
            return self.memory_atom();
        }
        if matches!(self.peek(), "true" | "false") {
            let v = usize::from(self.peek() == "true");
            self.pos += 1;
            self.emit(Copy(0, Imm((v) as u64)));
            return Ok(Int);
        }
        if self.eat("NULL") {
            self.emit(Copy(0, Imm(0)));
            return Ok(Null);
        }
        if self.eat("length") {
            self.emit(Copy(0, Reg(LENGTH)));
            return Ok(Int);
        }
        if matches!(self.peek(), "worker" | "lanes")
            && self.local(self.peek()).is_err()
            && self.tokens.get(self.pos + 1).is_none_or(|s| s != "(")
        {
            let offset = if self.peek() == "worker" { 24 } else { 32 };
            self.pos += 1;
            self.emit(Load(0, CONTEXT, Bytes(offset)));
            return Ok(Int);
        }
        if self.peek() == "count"
            && self.local("count").is_err()
            && self.tokens.get(self.pos + 1).is_none_or(|s| s != "(")
        {
            self.pos += 1;
            self.emit(Copy(0, Imm((self.data_len) as u64)));
            return Ok(Int);
        }
        if self.peek() == "data" && self.tokens.get(self.pos + 1).is_some_and(|s| s == "[") {
            self.pos += 2;
            ensure!(self.expr(0)? == Int, "integer data index required");
            self.need("]")?;
            self.emit(Copy(9, Imm((self.data_len) as u64)));
            self.emit(Compare(0, Reg(9)));
            self.emit(Branch(Cond::AtLeast, "Lbounds".into()));
            self.emit(Load(0, DATA, Index(0)));
            return Ok(Real);
        }
        if self.eat("input") {
            if self.eat(".") {
                self.need("length")?;
                self.emit(Copy(0, Reg(LENGTH)));
                return Ok(Int);
            }
            self.need("[")?;
            ensure!(self.expr(0)? == Int, "integer index required");
            self.need("]")?;
            self.emit(Compare(0, Reg(LENGTH)));
            self.emit(Branch(Cond::AtLeast, "Lbounds".into()));
            self.emit(Load(0, INPUT, Index(0)));
            return Ok(if self.real_input { Real } else { Int });
        }
        if self
            .peek()
            .as_bytes()
            .first()
            .is_some_and(u8::is_ascii_digit)
        {
            let (n, ty) = if self.peek().contains(['.', 'e', 'E']) {
                let v = self.peek().parse::<f64>()?;
                ensure!(v.is_finite(), "invalid literal");
                (v.to_bits() as i64, Real)
            } else {
                (self.peek().parse::<i64>()?, Int)
            };
            self.pos += 1;
            if ty == Real {
                self.eat("f");
            }
            self.emit(Copy(0, Imm(n as u64)));
            return Ok(ty);
        }
        let mut ty = if self.eat("(") {
            let t = self.expr(0)?;
            self.need(")")?;
            t
        } else {
            let name = self.id()?;
            if self.eat("(") {
                self.call(&name)?
            } else if let Some((_, ty, slot, Some(count))) =
                self.locals.iter().find(|(n, _, _, _)| n == &name)
            {
                self.array_access(*slot, *ty, *count, assign)?
            } else {
                let (slot, t) = self.local(&name)?;
                if assign && self.eat("=") {
                    self.value(t)?;
                    self.transfer(true, 0, slot, t);
                    return Ok(t);
                }
                self.transfer(false, 0, slot, t);
                t
            }
        };
        if ty == Vec3 && self.eat(".") {
            match self.id()?.as_str() {
                "x" | "r" => {}
                "y" | "g" => self.emit(Copy(0, Reg(1))),
                "z" | "b" => self.emit(Copy(0, Reg(2))),
                _ => anyhow::bail!("invalid lane"),
            };
            return Ok(Real);
        }
        while self.eat("->") {
            let Ptr(idx) = ty else {
                anyhow::bail!("dereferencing a non-pointer")
            };
            let (offset, t) = self.field(idx)?;
            ty = t;
            if assign && matches!(self.peek(), "=" | "+=" | "-=" | "*=" | "/=") {
                let op = self.peek().to_owned();
                self.pos += 1;
                // Preserve the receiver across RHS calls. Compound updates must
                // evaluate it just once and use the same protected store as '='.
                self.push();
                if op == "=" {
                    self.value(ty)?;
                } else {
                    self.emit(Load(0, 0, Bytes(offset)));
                    self.push();
                    let rhs = self.expr(0)?;
                    self.pop(9);
                    ensure!(
                        self.binary(&op[..1], ty, rhs)? == ty,
                        "invalid field update"
                    );
                }
                self.pop(9);
                if self.shared.is_some() {
                    // Only the current arena is writable, even through aliases.
                    self.emit(Load(10, CONTEXT, Bytes(48)));
                    self.emit(Compare(9, Reg(10)));
                    self.emit(Branch(Cond::Below, "Lreadonly".into()));
                    self.emit(Compare(9, Reg(ARENA)));
                    self.emit(Branch(Cond::AtLeast, "Lreadonly".into()));
                }
                self.emit(Store(0, 9, Bytes(offset)));
                return Ok(ty);
            }
            self.emit(Load(0, 0, Bytes(offset)));
        }
        Ok(ty)
    }

    fn expr(&mut self, level: u8) -> Result<Ty> {
        self.nesting += 1;
        ensure!(self.nesting <= 48, "expression nesting limit");
        let mut ty = self.atom(level == 0)?;
        loop {
            let op = self.peek().to_string();
            let Some(precedence) = precedence(&op) else {
                break;
            };
            if precedence < level {
                break;
            }
            self.pos += 1;
            if precedence <= 2 {
                self.truth(ty)?;
                let done = self.next_label();
                let branch = if op == "||" { IfNonzero } else { IfZero };
                self.emit(branch(0, format!("Lbranch{done}")));
                let right = self.expr(precedence + 1)?;
                self.truth(right)?;
                self.mark(done);
                self.emit(Compare(0, Imm(0)));
                self.emit(Bool(0, Cond::Ne));
            } else {
                self.push_value(ty);
                let rhs = self.expr(precedence + 1)?;
                self.pop_left(ty);
                ty = self.binary(&op, ty, rhs)?;
                continue;
            }
            ty = Int;
        }
        if level == 0 && self.eat("?") {
            self.truth(ty)?;
            let no = self.next_label();
            let end = self.next_label();
            self.emit(IfZero(0, format!("Lbranch{no}")));
            ty = self.expr(0)?;
            self.need(":")?;
            self.emit(Jump(format!("Lbranch{end}")));
            self.mark(no);
            self.value(ty)?;
            self.mark(end);
        }
        self.nesting -= 1;
        Ok(ty)
    }
}

impl Emitter {
    fn finite(&mut self) {
        self.emit(FloatBits(0, 0));
        self.check_finite(0);
    }
    fn binary(&mut self, op: &str, a: Ty, b: Ty) -> Result<Ty> {
        if a == Vec3 || b == Vec3 {
            return self.vector_op(op, a, b);
        }
        let numeric = matches!(a, Int | Real) && matches!(b, Int | Real);
        let equality = matches!(op, "==" | "!=")
            && (a == b || matches!((a, b), (Ptr(_), Null) | (Null, Ptr(_))));
        ensure!(numeric || equality, "incompatible operands for {op}");
        let real = a == Real || b == Real;
        if real {
            self.emit(if a == Real {
                FromBits(0, 9)
            } else {
                ToFloat(0, 9)
            });
            self.emit(if b == Real {
                FromBits(1, 0)
            } else {
                ToFloat(1, 0)
            });
        }
        if let Some(cond) = match op {
            "==" => Some(Cond::Eq),
            "!=" => Some(Cond::Ne),
            "<" => Some(Cond::Lt),
            ">" => Some(Cond::Gt),
            "<=" => Some(Cond::Le),
            ">=" => Some(Cond::Ge),
            _ => None,
        } {
            self.emit(if real {
                CompareFloat(0, Some(1))
            } else {
                Compare(9, Reg(0))
            });
            self.emit(Bool(0, cond));
            return Ok(Int);
        }
        if real {
            let inst = match op {
                "+" => FloatOp::Add,
                "-" => FloatOp::Sub,
                "*" => FloatOp::Mul,
                "/" => FloatOp::Div,
                "min" => FloatOp::Min,
                "max" => FloatOp::Max,
                _ => anyhow::bail!("unsupported floating operation {op}"),
            };
            if op == "/" {
                self.emit(CompareFloat(1, None));
                self.emit(Branch(Cond::Eq, "Ldiv".into()))
            }
            self.emit(Float(inst, 0, 0, 1));
            self.finite();
            return Ok(Real);
        }
        match op {
            "min" => {
                self.emit(Compare(9, Reg(0)));
                self.emit(Select(0, 9, 0, Cond::Lt))
            }
            "max" => {
                self.emit(Compare(9, Reg(0)));
                self.emit(Select(0, 9, 0, Cond::Gt))
            }
            "+" => {
                self.emit(Binary(IntOp::AddFlags, 0, 9, Reg(0)));
                self.emit(Branch(Cond::Overflow, "Loverflow".into()))
            }
            "-" => {
                self.emit(Binary(IntOp::SubFlags, 0, 9, Reg(0)));
                self.emit(Branch(Cond::Overflow, "Loverflow".into()))
            }
            "*" => {
                self.emit(Binary(IntOp::HighMul, 10, 9, Reg(0)));
                self.emit(Binary(IntOp::Mul, 0, 9, Reg(0)));
                self.emit(CheckProduct(10, 0))
            }
            "/" | "%" => {
                self.emit(IfZero(0, "Ldiv".into()));
                self.emit(Binary(IntOp::Div, 10, 9, Reg(0)));
                self.emit(CheckDivision(9, 0));
                self.emit(if op == "/" {
                    Copy(0, Reg(10))
                } else {
                    MulSub(0, 10, 0, 9)
                });
            }
            _ => anyhow::bail!("unknown operation {op}"),
        }
        Ok(Int)
    }
}

impl Source {
    pub fn validate(&self, docs: &Documents) -> Result<()> {
        ensure!(
            self.definitions.keys().eq(docs.keys()),
            "missing definitions"
        );
        Self::validate_tests(&self.tests)
    }

    pub fn validate_tests(tests: &[(Vec<Number>, Vec<Number>)]) -> Result<()> {
        ensure!(
            (1..=128).contains(&tests.len()),
            "supply 1–128 pointer tests"
        );
        let mut seen = BTreeMap::new();
        for (input, expected) in tests {
            ensure!(
                input.len() <= 16384
                    && expected.len() == 1
                    && seen
                        .insert(serde_json::to_string(input)?, expected)
                        .is_none_or(|old| old == expected),
                "invalid or conflicting pointer tests"
            );
        }
        Ok(())
    }
    pub fn compile(&self) -> Result<(Code, String)> {
        self.compile_with(BTreeMap::new())
    }
    pub fn compile_with(&self, imports: BTreeMap<String, Foreign>) -> Result<(Code, String)> {
        self.lower_source(imports, false)
    }
    pub fn profile(&self) -> Result<(Code, String)> {
        self.lower_source(BTreeMap::new(), true)
    }
    fn lower_source(
        &self,
        imports: BTreeMap<String, Foreign>,
        profile_loops: bool,
    ) -> Result<(Code, String)> {
        ensure!(
            self.data.len() <= 16384 && self.data.iter().all(|v| v.is_finite()),
            "invalid data buffer"
        );
        let mut e = Emitter {
            profile_loops,
            imports,
            data_len: self.data.len(),
            shared: self.shared.clone(),
            ..Emitter::default()
        };
        let mut bodies = vec![];
        let mut layouts = vec![];
        for (name, text) in &self.definitions {
            let tokens = lex(text).with_context(|| format!("in {name}"))?;
            ensure!(
                !tokens.is_empty() && tokens.len() <= 4096,
                "missing or excess code in {name}"
            );
            let interface = if name.starts_with("Compete ") {
                tokens.split(|token| token == "{").next().unwrap()
            } else {
                &tokens
            };
            e.real_input |= interface
                .iter()
                .any(|s| matches!(s.as_str(), "double" | "float"));
            let start = usize::from(tokens[0] == "typedef");
            if tokens.get(start).is_some_and(|t| t == "struct")
                && tokens.get(start + 2).is_some_and(|t| t == "{")
            {
                let record = tokens[start + 1].clone();
                ensure!(
                    e.layouts.len() < 32 && !e.layouts.iter().any(|l| l.name == record),
                    "duplicate or excess structure {record}"
                );
                e.layouts.push(Layout {
                    name: record,
                    fields: vec![],
                });
                layouts.push(tokens);
            } else {
                if name == "@kernel" {
                    e.kernel = bodies.len()..bodies.len() + tokens.len();
                }
                bodies.extend(tokens)
            }
        }
        for tokens in layouts {
            e.tokens = tokens;
            e.pos = 0;
            e.layout()?;
            ensure!(e.peek().is_empty(), "put functions in separate documents");
        }
        ensure!(bodies.len() <= 8192, "excess code");
        e.tokens = bodies;
        e.pos = 0;
        e.signatures()?;
        e.emit(Run(0));
        if let Some(name) = &self.shared {
            ensure!(
                e.functions
                    .get(name)
                    .is_some_and(|f| f.params.is_empty() && matches!(f.result, Ptr(_))),
                "Shared must name a zero-argument function returning a record pointer"
            );
            e.emit(Load(9, CONTEXT, Bytes(40)));
            e.emit(IfNonzero(9, "Lworker".into()));
            e.emit(Call(format!("Lfn_{name}")));
            e.emit(Jump("Lsuccess".into()));
            e.emit(Label("Lworker".into()));
        }
        e.emit(Call("Lfn_run".into()));
        for (label, status) in [
            ("success", 0),
            ("readonly", 10),
            ("byte", 9),
            ("null", 6),
            ("bounds", 4),
            ("full", 5),
            ("div", 1),
            ("limit", 3),
            ("overflow", 2),
            ("nonfinite", 8),
            ("missing", 7),
        ] {
            e.emit(Label(format!("L{label}")));
            e.emit(Copy(1, Imm(status)));
            e.emit(Jump("Lfinish".into()));
        }
        e.emit(Label("Lfinish".into()));
        e.emit(Finish);
        let mut names = vec![""; e.functions.len()];
        let ordered = e.functions.keys().cloned().collect::<Vec<_>>();
        for name in &ordered {
            names[e.functions[name].counter - 1] = name;
            e.function(name).with_context(|| format!("in {name}"))?;
        }
        for &index in &e.sites {
            e.code.extend([
                Label(format!("Lfault{index}")),
                Copy(0, Imm(index as u64)),
                Copy(1, Imm(11)),
                Jump("Lfinish".into()),
            ]);
        }
        let layouts = e
            .layouts
            .iter()
            .map(|layout| {
                let fields = layout
                    .fields
                    .iter()
                    .map(|(name, t)| {
                        let kind = match t {
                            Ptr(_) => 1,
                            Real => 2,
                            _ => 0,
                        };
                        format!("({name:?},{kind})")
                    })
                    .collect::<Vec<_>>()
                    .join(",");
                format!("({:?}, &[{fields}])", layout.name)
            })
            .collect::<Vec<_>>()
            .join(",");
        e.code[0] = Run(if e.writes && self.shared.is_some() {
            0x80000000
        } else if e.writes {
            0x4000000
        } else {
            65535
        });
        ensure!((1..=8).contains(&self.workers), "Workers must be 1 to 8");
        ensure!(
            self.workers == 1 || e.functions["run"].result == Int,
            "parallel run must return an integer"
        );
        let runtime = include_str!("pointer_runtime.rs.in")
            .replace("/* shared */", &self.shared.is_some().to_string())
            .replace("/* workers */", &self.workers.to_string())
            .replace("/* data */", &format!("{:?}", self.data))
            .replace("/* capacity */", if e.writes { "16777216" } else { "0" })
            .replace("/* layout */", &format!("[{layouts}]"))
            .replace("/* stride */", &e.stride().to_string())
            .replace("/* real_input */", &e.real_input.to_string())
            .replace(
                "/* real_output */",
                &(e.functions["run"].result == Real).to_string(),
            )
            .replace("/* functions */", &format!("{names:?}"));
        Ok((e.code, runtime))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn source(body: &str) -> Source {
        Source {
            definitions: Documents::from([
                (
                    "Layout.md".into(),
                    "struct Cell { int value; Cell *next; };".into(),
                ),
                ("List.md".into(), body.into()),
            ]),
            tests: vec![],
            data: vec![],
            workers: 1,
            shared: None,
        }
    }

    #[test]
    fn foreign_calls_are_typed_and_survive_optimization() -> Result<()> {
        use crate::target::Target;
        let imports = BTreeMap::from([(
            "hc_external_mix".into(),
            Foreign {
                name: "mix".into(),
                symbol: "blend".into(),
                params: vec![Width::F64, Width::F32],
                result: Width::F32,
            },
        )]);
        let compile = |expr: &str| {
            source(&format!("double run() {{return {expr};}}")).compile_with(imports.clone())
        };
        for bad in [
            "blend(1,2)",
            "hc_external_mix(1)",
            "hc_external_mix(1,2,3)",
            "hc_external_mix(NULL,2)",
        ] {
            assert!(compile(bad).is_err());
        }
        let (ir, _) = compile("2 * hc_external_mix(1.5,hc_external_mix(2,3))")?;
        let optimized = crate::optimize::optimize(&ir);
        for code in [&ir, &optimized] {
            assert_eq!(
                code.iter()
                    .filter(|op| matches!(op, ForeignCall(_)))
                    .count(),
                2
            );
            let arm = Target::Arm64.lower(code)?;
            assert!(arm.contains("fcvt s1, d1") && arm.contains("fcvt d0, s0"));
            let x86 = Target::X86_64.lower(code)?;
            assert!(x86.contains("cvtsd2ss xmm1") && x86.contains("cvtss2sd xmm0"));
        }
        Ok(())
    }

    const LIST: &str = r#"
        int run() {
            if (length == 0) return sum(NULL);
            Cell *p = alloc();
            Cell *alias = p;
            alias->value = input[0];
            if (length == 1) p->next = p;
            else {
                p->next = alloc();
                p->next->value = input[1];
            }
            if (length == 3) return p->next->next->value;
            if (length == 4) return input[length];
            return sum(p);
        }
        int sum(Cell *p) {
            if (!p) return 0;
            return p->value + sum(p->next);
        }
    "#;

    fn pair(code: &str) -> Source {
        Source {
            definitions: Documents::from([
                (
                    "A.md".into(),
                    "struct A { B *target; double weight; };".into(),
                ),
                ("B.md".into(), "struct B { A *owner; int count; };".into()),
                ("Main.md".into(), code.into()),
            ]),
            tests: vec![],
            data: vec![],
            workers: 1,
            shared: None,
        }
    }

    const PAIR: &str = r#"
        double run() {
            A *a = alloc(A);
            B *b = alloc(B);
            a->target = b;
            b->owner = a;
            b->count = 2;
            a->weight = input[0];
            if (length == 1) return sqrt(a->weight);
            return b->owner->weight * a->target->count / input[1] + 2.5e-1;
        }
    "#;

    #[test]
    fn nominal_layouts_and_numeric_types() {
        let (asm, _) = pair(PAIR).compile().unwrap();
        for op in ["scvtf", "fmul", "fsqrt", "fdiv", "fadd"] {
            assert!(
                crate::target::Target::Arm64
                    .lower(&asm)
                    .unwrap()
                    .contains(op)
            )
        }
        for body in [
            "A *a = alloc(B); return 1;",
            "B *b = alloc(); return 1;",
            "A *a = alloc(A); a->target = a; return 1;",
            "A *a = alloc(A); return a->count;",
            "return alloc(A)==alloc(B);",
            "return sqrt(alloc(A));",
            "int i = 1.5; return i;",
            "return input[0.5];",
            "return 1e999;",
            "return 2.0 % 1;",
        ] {
            assert!(
                pair(&format!("double run() {{ {body} }}"))
                    .compile()
                    .is_err(),
                "{body}"
            );
        }
    }

    #[cfg(all(
        any(target_os = "macos", target_os = "linux"),
        any(target_arch = "aarch64", target_arch = "x86_64")
    ))]
    #[test]
    fn native_float_records_and_faults() {
        use crate::native;
        use std::process::Command;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let (asm, runtime) = pair(PAIR).compile().unwrap();

        native::assemble(dir, "run", &asm).unwrap();
        native::link_program(dir, &[], &[], &runtime, true).unwrap();
        native::check(dir, "run [2.25] [1.5]\nrun [-1.25,5] [-0.25]\n").unwrap();
        for input in ["[NaN]", "[1e999]", "[-1]", "[1,-0.0]", "[1e308,2]"] {
            let out = Command::new(dir.join("candidate"))
                .args(["run", input])
                .output()
                .unwrap();
            assert_eq!(out.status.code(), Some(1), "{input}");
            assert!(out.stdout.is_empty());
        }
    }

    #[test]
    fn integer_absolute_value_is_checked() {
        let (asm, _) = source("int run() { return abs(input[0]); }")
            .compile()
            .unwrap();
        assert!(
            crate::target::Target::Arm64
                .lower(&asm)
                .unwrap()
                .contains("negs x9, x0\n    b.vs Loverflow")
        );
        assert!(source("int run() { return abs(NULL); }").compile().is_err());
    }

    #[test]
    fn input_length_is_an_alias_for_the_read_only_length() {
        let asm = |expr: &str| {
            source(&format!("int run() {{ return {expr}; }}"))
                .compile()
                .unwrap()
                .0
        };
        assert_eq!(asm("input.length"), asm("length"));
        for invalid in [
            "input.length = 0;",
            "return input.size;",
            "return input.length();",
        ] {
            assert!(
                source(&format!("int run() {{ {invalid} }}"))
                    .compile()
                    .is_err()
            );
        }
    }

    #[test]
    fn counted_loops_scope_the_counter_and_check_the_step() {
        source("int run() { int n = 0; for (int i = 0; i < 3; i++) { int j = 0; while (j < i) { n++; j++; } } int i = n; return i; }").compile().unwrap();
        for body in [
            "for (int i = 0; i < 3; i++) {} return i;",
            "for (int i = 0; i < 3; i += 0.5) {} return 0;",
            "for (int i = 0; i < 3; j++) { int j = 1; } return 0;",
        ] {
            assert!(
                source(&format!("int run() {{ {body} }}"))
                    .compile()
                    .is_err()
            );
        }
    }

    #[test]
    fn compound_updates_preserve_field_types() {
        for op in ["+=", "-=", "*=", "/="] {
            let program = format!(
                "double run() {{ A *a = alloc(A); a->weight = 4; a->weight {op} 2; return a->weight; }}"
            );
            pair(&program).compile().unwrap();
        }
        for body in ["p->next += 1;", "p->value *= 0.5;"] {
            assert!(
                source(&format!(
                    "int run() {{ Cell *p = alloc(Cell); {body} return 0; }}"
                ))
                .compile()
                .is_err()
            );
        }
    }

    #[test]
    fn mixed_locals_cross_the_short_offset_boundary() {
        let declarations = (0..40)
            .map(|i| format!("int x{i}={i};"))
            .collect::<String>();
        let (asm, _) = source(&format!(
            "float run(){{{declarations} vec3 v=vec3(1,2,3);return x39+v.z;}}"
        ))
        .compile()
        .unwrap();
        assert!(
            crate::target::Target::Arm64
                .lower(&asm)
                .unwrap()
                .contains("sub sp, sp, #352")
        );
        assert!(
            crate::target::Target::Arm64
                .lower(&asm)
                .unwrap()
                .contains("sub x15, x29, #344")
        );
        assert!(
            source("int run(){int a=0;int a=1;return a;}")
                .compile()
                .is_err()
        );
    }

    #[test]
    fn prefix_steps_match_postfix_steps() {
        let code = "int run(){int x=4; for(int i=0;i<3;++i){--x;} return x;}";
        let postfix = code.replace("++i", "i++").replace("--x", "x--");
        assert_eq!(
            source(code).compile().unwrap().0,
            source(&postfix).compile().unwrap().0
        );
        assert!(source("int run(){int x=0; return ++x;}").compile().is_err());
    }

    #[test]
    fn call_errors_identify_the_mismatched_signature() {
        for args in ["1", "1,2,3"] {
            let program = source(&format!(
                "int f(int x,int y){{return x+y;}} int run(){{return f({args});}}"
            ));
            let error = program.compile().unwrap_err();
            assert!(format!("{error:#}").contains("f declares 2 parameters"));
        }
    }

    #[test]
    fn shared_setup_requires_pointer_factory() {
        let mut example =
            source("Cell *make(int n) { return alloc(Cell); } int run() { return 0; }");
        for name in ["missing", "make", "run"] {
            example.shared = Some(name.into());
            assert!(
                example
                    .compile()
                    .unwrap_err()
                    .to_string()
                    .contains("Shared")
            );
        }
        let mut example = source(SHARED);
        example.shared = Some("prepare".into());
        let (asm, _) = example.compile().unwrap();
        assert!(
            crate::target::Target::Arm64
                .lower(&asm)
                .unwrap()
                .contains("bl Lfn_prepare")
        );
        assert!(
            crate::target::Target::Arm64
                .lower(&asm)
                .unwrap()
                .contains("b.lo Lreadonly")
        );
    }

    const SHARED: &str = r#"
        Cell *prepare() {
            if (length == 0) return NULL;
            Cell *p = alloc(Cell);
            p->next = alloc(Cell);
            p->next->value = input[0];
            return p;
        }
        int change(Cell *p) { p->value += 99; return 0; }
        int run() {
            Cell *p = alloc(Cell);
            p->value = worker;
            p->next = prepare()->next;
            if (length > 1 && worker == 1) return change(p->next);
            byte(p->next->value);
            return p->value + p->next->value;
        }
    "#;

    #[cfg(all(
        any(target_os = "macos", target_os = "linux"),
        any(target_arch = "aarch64", target_arch = "x86_64")
    ))]
    #[test]
    fn shared_arena_is_frozen_and_rebuilt_per_invocation() {
        use crate::native;
        use std::process::Command;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let mut example = source(SHARED);
        example.shared = Some("prepare".into());
        example.workers = 3;
        let (asm, runtime) = example.compile().unwrap();

        native::assemble(dir, "run", &asm).unwrap();
        native::link_program(dir, &[], &[], &runtime, true).unwrap();
        native::check(dir, "run [5] [18]\nrun [9] [30]\n").unwrap();
        for (input, reason) in [("[]", "returned null"), ("[1,2]", "write to shared record")] {
            let out = Command::new(dir.join("candidate"))
                .current_dir(dir)
                .args(["--out", "invalid", input])
                .output()
                .unwrap();
            assert!(!out.status.success());
            assert!(String::from_utf8_lossy(&out.stderr).contains(reason));
            assert!(!dir.join("invalid").exists());
        }
    }

    #[test]
    fn partition_contract() {
        let mut example = source("int run() { byte(worker); return lanes; }");
        for workers in [0, 9] {
            example.workers = workers;
            assert!(example.compile().is_err());
        }
        example.workers = 3;
        let (assembly, runtime) = example.compile().unwrap();
        assert!(
            crate::target::Target::Arm64
                .lower(&assembly)
                .unwrap()
                .contains("ldr x0, [x28, #24]")
        );
        assert!(
            crate::target::Target::Arm64
                .lower(&assembly)
                .unwrap()
                .contains("ldr x0, [x28, #32]")
        );
        assert!(runtime.contains("const WORKERS: usize = 3;"));
        let mut real = source("double run() { return 1.0; }");
        real.workers = 2;
        assert!(real.compile().is_err());
    }

    #[cfg(all(
        any(target_os = "macos", target_os = "linux"),
        any(target_arch = "aarch64", target_arch = "x86_64")
    ))]
    #[test]
    fn ordered_parallel_export_and_faults() {
        use crate::native;
        use std::{fs, process::Command};
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let mut example = source(
            "int run() {
            Cell *p = alloc(Cell);
            p->value = worker + 1;
            byte(p->value);
            if (length && worker == 1) return input[3];
            return lanes + worker;
        }",
        );
        example.workers = 3;
        let (asm, runtime) = example.compile().unwrap();

        native::assemble(dir, "run", &asm).unwrap();
        native::link_program(dir, &[], &[], &runtime, true).unwrap();
        native::check(dir, "run [] [12]\n").unwrap();
        let export = |name: &str, input: &str| {
            Command::new(dir.join("candidate"))
                .current_dir(dir)
                .args(["--out", name, input])
                .output()
                .unwrap()
        };
        assert!(export("ok", "[]").status.success());
        assert_eq!(fs::read(dir.join("ok")).unwrap(), [1, 2, 3]);
        assert!(!export("bad", "[1]").status.success());
        assert!(!dir.join("bad").exists());
    }

    #[test]
    fn grouped_scalar_parameters() {
        let code = "double f(double x, y, int a, b) { return x*y+a+b; } double run() { return f(1,2,3,4); }";
        let expanded = code.replace("x, y, int a, b", "x, double y, int a, int b");
        assert_eq!(
            pair(code).compile().unwrap(),
            pair(&expanded).compile().unwrap()
        );
        for params in ["x, y", "A *x, y"] {
            let bad = format!("int run({params}) {{ return 0; }}");
            assert!(
                pair(&bad)
                    .compile()
                    .unwrap_err()
                    .to_string()
                    .contains("missing type")
            );
        }
    }

    #[test]
    fn typed_links_and_recursive_calls() {
        let (asm, _) = source(LIST).compile().unwrap();
        assert!(
            crate::target::Target::Arm64
                .lower(&asm)
                .unwrap()
                .contains("bl Lfn_sum")
        );
        assert!(
            crate::target::Target::Arm64
                .lower(&asm)
                .unwrap()
                .contains("cbz x0, Lnull")
        );
        for body in [
            "Cell *p = input[0]; return 1;",
            "Cell *p = alloc(); p->next = 1; return 1;",
            "Cell *p = alloc(); return p->next;",
            "Cell *p = alloc(); return p + 1;",
            "Cell *p = alloc(); return p->absent;",
            "Cell *p = alloc(); return input[p];",
            "return external();",
            "int x = 1; return x->value;",
            "return run(1);",
            "return 1; } .globl _x {",
        ] {
            assert!(
                source(&format!("int run() {{ {body} }}"))
                    .compile()
                    .is_err(),
                "{body}"
            );
        }
    }

    #[cfg(all(
        any(target_os = "macos", target_os = "linux"),
        any(target_arch = "aarch64", target_arch = "x86_64")
    ))]
    #[test]
    fn native_list_aliases_cycles_and_faults() {
        use crate::native;
        use std::process::Command;
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let (asm, runtime) = source(LIST).compile().unwrap();

        native::assemble(dir, "run", &asm).unwrap();
        native::link_program(dir, &[], &[], &runtime, true).unwrap();
        native::check(dir, "run [] [0]\nrun [11,-4] [7]\n").unwrap();
        for (input, reason) in [
            ("[1]", "limit"),
            ("[0,1,2]", "null pointer"),
            ("[0,1,2,3]", "out of bounds"),
            ("[9223372036854775807,1]", "overflow"),
        ] {
            let out = Command::new(dir.join("candidate"))
                .args(["run", input])
                .output()
                .unwrap();
            assert_eq!(out.status.code(), Some(1));
            assert!(String::from_utf8_lossy(&out.stderr).contains(reason));
        }
    }
}
