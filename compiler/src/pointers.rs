//! Closed, typed model output. No model text is passed to a host compiler.
//! Pointers originate only from zeroed arena slots, typed fields, or null.
//! The arena never moves or frees individual objects during one invocation.
use crate::spec::Documents;
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Source {
    pub definitions: Documents,
    pub tests: Vec<(Vec<i64>, Vec<i64>)>,
}

pub const PROMPT: &str = include_str!("../prompts/pointers.md");

impl crate::Compiler {
    pub fn pointer_program(&self, docs: &Documents) -> Result<crate::Program> {
        let mut definitions = Documents::new();
        let tests = docs
            .values()
            .flat_map(|s| crate::arrays::examples(s))
            .collect::<Vec<_>>();
        ensure!(
            !tests.is_empty(),
            "give input and expected result arrays on one line"
        );
        for (name, text) in docs {
            self.event(format!("Generating definition from {name}"));
            let code = self.request(PROMPT, serde_json::Value::String(text.clone()))?;
            definitions.insert(name.clone(), code);
        }
        Ok(crate::Program {
            name: "program".into(),
            pointer: Some(Source { definitions, tests }),
            ..Default::default()
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ty {
    Int,
    Ptr,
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
struct Emitter {
    tokens: Vec<String>,
    pos: usize,
    record: String,
    fields: Vec<(String, Ty)>,
    functions: BTreeMap<String, Function>,
    locals: Vec<(String, Ty)>,
    code: String,
    label: usize,
    nesting: usize,
}

fn lex(text: &str) -> Result<Vec<String>> {
    let mut tokens = vec![];
    for line in text.lines() {
        if line.trim().starts_with("```") {
            continue;
        }
        let mut s = line.split("//").next().unwrap().trim();
        while !s.is_empty() {
            let size = if ["->", "==", "!=", "<=", ">=", "&&", "||"]
                .iter()
                .any(|p| s.starts_with(p))
            {
                2
            } else if "{}[](),;+-*/%!<>=.".contains(s.as_bytes()[0] as char) {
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
    fn kind(&mut self) -> Result<Ty> {
        if self.eat("int") {
            return Ok(Int);
        }
        self.eat("struct");
        ensure!(
            self.id()? == self.record,
            "expected {} pointer",
            self.record
        );
        self.need("*")?;
        Ok(Ptr)
    }
    fn layout(&mut self) -> Result<()> {
        self.eat("typedef");
        self.need("struct")?;
        self.record = self.id()?;
        self.need("{")?;
        while !self.eat("}") {
            let ty = self.kind()?;
            loop {
                let name = self.id()?;
                ensure!(
                    self.fields.len() < 32 && !self.fields.iter().any(|(n, _)| n == &name),
                    "duplicate field or too many fields"
                );
                self.fields.push((name, ty));
                if !self.eat(",") {
                    break;
                }
                if ty == Ptr {
                    self.need("*")?
                }
            }
            self.need(";")?;
        }
        ensure!(!self.fields.is_empty(), "empty structure");
        if self.peek() == self.record {
            self.pos += 1
        }
        self.need(";")
    }
    fn signatures(&mut self) -> Result<()> {
        while !self.peek().is_empty() {
            let result = self.kind()?;
            let name = self.id()?;
            ensure!(
                !matches!(
                    name.as_str(),
                    "alloc" | "min" | "max" | "input" | "length" | "NULL"
                ) && !self.functions.contains_key(&name)
                    && self.functions.len() < 32,
                "duplicate, reserved or excess function {name}"
            );
            self.need("(")?;
            let mut params = vec![];
            self.eat("void");
            if !self.eat(")") {
                loop {
                    ensure!(params.len() < 8, "too many arguments");
                    let ty = self.kind()?;
                    params.push((self.id()?, ty));
                    if !self.eat(",") {
                        break;
                    }
                }
                self.need(")")?;
            }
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
                .is_some_and(|f| f.result == Int && f.params.is_empty()),
            "expected int run()"
        );
        Ok(())
    }
    fn emit(&mut self, s: &str) {
        self.code += "    ";
        self.code += s;
        self.code += "\n";
    }
    fn next_label(&mut self) -> usize {
        self.label += 1;
        self.label
    }
    fn mark(&mut self, id: usize) {
        self.code += &format!("Lbranch{id}:\n");
    }
    fn push(&mut self) {
        self.emit("str x0, [sp, #-16]!");
    }
    fn pop(&mut self, r: usize) {
        self.emit(&format!("ldr x{r}, [sp], #16"));
    }
    fn declare(&mut self, name: String, ty: Ty) -> Result<usize> {
        ensure!(
            self.locals.len() < 32 && !self.locals.iter().any(|(n, _)| n == &name),
            "duplicate or excess local {name}"
        );
        self.locals.push((name, ty));
        Ok(self.locals.len() * 8)
    }
    fn local(&self, name: &str) -> Result<(usize, Ty)> {
        let i = self
            .locals
            .iter()
            .position(|(n, _)| n == name)
            .with_context(|| format!("unknown variable {name}"))?;
        Ok(((i + 1) * 8, self.locals[i].1))
    }
    fn field(&mut self) -> Result<(usize, Ty)> {
        let name = self.id()?;
        let i = self
            .fields
            .iter()
            .position(|(n, _)| n == &name)
            .with_context(|| format!("unknown field {name}"))?;
        self.emit("cbz x0, Lnull");
        Ok((i * 8, self.fields[i].1))
    }
    fn function(&mut self, name: &str) -> Result<()> {
        let f = &self.functions[name];
        let (result, params, end, counter) = (f.result, f.params.clone(), f.end, f.counter * 8);
        self.pos = f.start;
        self.locals.clear();
        self.code += &format!("Lfn_{name}:\n");
        self.emit("subs x23, x23, #1\n    b.lo Llimit\n    subs x24, x24, #1\n    b.lo Llimit");
        self.emit(&format!(
            "ldr x9, [x26, #{counter}]\n    add x9, x9, #1\n    str x9, [x26, #{counter}]"
        ));
        self.emit("stp x29, x30, [sp, #-16]!\n    mov x29, sp\n    sub sp, sp, #256");
        for (i, (arg, ty)) in params.into_iter().enumerate() {
            let slot = self.declare(arg, ty)?;
            self.emit(&format!("stur x{i}, [x29, #-{slot}]"));
        }
        self.statement(result)?;
        ensure!(self.pos == end, "invalid body");
        self.emit("b Lmissing");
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
        } else if self.eat("if") {
            self.need("(")?;
            self.expr(0)?;
            self.need(")")?;
            let skip = self.next_label();
            self.emit(&format!("cbz x0, Lbranch{skip}"));
            let before = self.locals.len();
            self.statement(result)?;
            self.locals.truncate(before);
            if self.eat("else") {
                let end = self.next_label();
                self.emit(&format!("b Lbranch{end}"));
                self.mark(skip);
                self.statement(result)?;
                self.locals.truncate(before);
                self.mark(end);
            } else {
                self.mark(skip)
            }
        } else if self.eat("return") {
            ensure!(self.expr(0)? == result, "wrong return type");
            self.need(";")?;
            self.emit("mov sp, x29\n    ldp x29, x30, [sp], #16\n    add x24, x24, #1\n    ret");
        } else if matches!(self.peek(), "struct" | "int") || self.peek() == self.record {
            let ty = self.kind()?;
            loop {
                let name = self.id()?;
                if self.eat("=") {
                    ensure!(self.expr(0)? == ty, "bad initializer for {name}")
                } else {
                    self.emit("mov x0, #0")
                }
                let slot = self.declare(name, ty)?;
                self.emit(&format!("stur x0, [x29, #-{slot}]"));
                if !self.eat(",") {
                    break;
                }
                if ty == Ptr {
                    self.need("*")?
                }
            }
            self.need(";")?;
        } else {
            self.expr(0)?;
            self.need(";")?;
        }
        self.nesting -= 1;
        Ok(())
    }
    fn call(&mut self, name: &str) -> Result<Ty> {
        if name == "alloc" {
            self.need(")")?;
            self.emit("cmp x21, x22\n    b.hs Lfull\n    mov x0, x21");
            self.emit(&format!("add x21, x21, #{}", self.fields.len() * 8));
            self.emit("ldr x9, [x26]\n    add x9, x9, #1\n    str x9, [x26]");
            return Ok(Ptr);
        }
        let (types, result) = if matches!(name, "min" | "max") {
            (vec![Int, Int], Int)
        } else {
            let f = self
                .functions
                .get(name)
                .with_context(|| format!("unknown function {name}"))?;
            (f.params.iter().map(|(_, t)| *t).collect(), f.result)
        };
        for (i, ty) in types.iter().enumerate() {
            if i > 0 {
                self.need(",")?;
            }
            ensure!(self.expr(0)? == *ty, "argument type mismatch in {name}");
            self.push();
        }
        self.need(")")?;
        for i in (0..types.len()).rev() {
            self.pop(i)
        }
        match name {
            "min" => self.emit("cmp x0, x1\n    csel x0, x0, x1, lt"),
            "max" => self.emit("cmp x0, x1\n    csel x0, x0, x1, gt"),
            _ => self.emit(&format!("bl Lfn_{name}")),
        }
        Ok(result)
    }
    fn atom(&mut self, assign: bool) -> Result<Ty> {
        if self.eat("!") {
            self.expr(7)?;
            self.emit("cmp x0, #0\n    cset x0, eq");
            return Ok(Int);
        }
        if self.eat("-") {
            ensure!(self.expr(7)? == Int, "cannot negate pointer");
            self.emit("negs x0, x0\n    b.vs Loverflow");
            return Ok(Int);
        }
        if self.eat("NULL") {
            self.emit("mov x0, #0");
            return Ok(Ptr);
        }
        if self.eat("length") {
            self.emit("mov x0, x20");
            return Ok(Int);
        }
        if self.eat("input") {
            self.need("[")?;
            ensure!(self.expr(0)? == Int, "integer index required");
            self.need("]")?;
            self.emit("cmp x0, x20\n    b.hs Lbounds\n    ldr x0, [x19, x0, lsl #3]");
            return Ok(Int);
        }
        if let Ok(n) = self.peek().parse::<i64>() {
            self.pos += 1;
            self.emit(&format!("mov x0, #{}", n & 65535));
            for shift in [16, 32, 48] {
                let part = (n >> shift) & 65535;
                if part != 0 {
                    self.emit(&format!("movk x0, #{part}, lsl #{shift}"))
                }
            }
            return Ok(Int);
        }
        let mut ty = if self.eat("(") {
            let t = self.expr(0)?;
            self.need(")")?;
            t
        } else {
            let name = self.id()?;
            if self.eat("(") {
                self.call(&name)?
            } else {
                let (slot, t) = self.local(&name)?;
                if assign && self.eat("=") {
                    ensure!(self.expr(0)? == t, "assignment type mismatch");
                    self.emit(&format!("stur x0, [x29, #-{slot}]"));
                    return Ok(t);
                }
                self.emit(&format!("ldur x0, [x29, #-{slot}]"));
                t
            }
        };
        while self.eat("->") {
            ensure!(ty == Ptr, "dereferencing an integer");
            let (offset, t) = self.field()?;
            ty = t;
            if assign && self.eat("=") {
                self.push();
                ensure!(self.expr(0)? == ty, "field type mismatch");
                self.pop(9);
                self.emit(&format!("str x0, [x9, #{offset}]"));
                return Ok(ty);
            }
            self.emit(&format!("ldr x0, [x0, #{offset}]"));
        }
        Ok(ty)
    }

    fn expr(&mut self, level: u8) -> Result<Ty> {
        self.nesting += 1;
        ensure!(self.nesting <= 48, "expression nesting limit");
        let mut ty = self.atom(level == 0)?;
        loop {
            let op = self.peek().to_string();
            let precedence = match op.as_str() {
                "||" => 1,
                "&&" => 2,
                "==" | "!=" => 3,
                "<" | ">" | "<=" | ">=" => 4,
                "+" | "-" => 5,
                "*" | "/" | "%" => 6,
                _ => break,
            };
            if precedence < level {
                break;
            }
            self.pos += 1;
            if precedence <= 2 {
                let done = self.next_label();
                let branch = if op == "||" { "cbnz" } else { "cbz" };
                self.emit(&format!("{branch} x0, Lbranch{done}"));
                self.expr(precedence + 1)?;
                self.mark(done);
                self.emit("cmp x0, #0\n    cset x0, ne");
            } else {
                self.push();
                let rhs = self.expr(precedence + 1)?;
                ensure!(
                    ty == rhs && (ty == Int || precedence == 3),
                    "incompatible operands for {op}"
                );
                self.pop(9);
                match op.as_str() {
                    "+"=>self.emit("adds x0, x9, x0\n    b.vs Loverflow"),
                    "-"=>self.emit("subs x0, x9, x0\n    b.vs Loverflow"),
                    "*"=>self.emit("smulh x10, x9, x0\n    mul x0, x9, x0\n    cmp x10, x0, asr #63\n    b.ne Loverflow"),
                    "/"|"%"=> {
                        self.emit("cbz x0, Ldiv\n    sdiv x10, x9, x0");
                        self.emit("cmn x0, #1\n    ccmp x9, #1, #0, eq\n    b.vs Loverflow");
                        self.emit(if op=="/"{"mov x0, x10"}else{"msub x0, x10, x0, x9"});
                    }
                    _=>{
                        let cond=match op.as_str(){"=="=>"eq","!="=>"ne","<"=>"lt",">"=>"gt","<="=>"le",">="=>"ge",_=>unreachable!()};
                        self.emit(&format!("cmp x9, x0\n    cset x0, {cond}"));
                    }
                }
            }
            ty = Int;
        }
        self.nesting -= 1;
        Ok(ty)
    }
}

impl Source {
    pub fn validate(&self, docs: &Documents) -> Result<()> {
        ensure!(
            self.definitions.keys().eq(docs.keys()),
            "missing definitions"
        );
        ensure!(
            (1..=128).contains(&self.tests.len()),
            "supply 1–128 pointer tests"
        );
        let mut seen = BTreeMap::new();
        for (input, expected) in &self.tests {
            ensure!(
                input.len() <= 16384
                    && expected.len() == 1
                    && seen
                        .insert(input, expected)
                        .is_none_or(|old| old == expected),
                "invalid or conflicting pointer tests"
            );
        }
        Ok(())
    }
    pub fn compile(&self) -> Result<(String, String)> {
        let mut e = Emitter::default();
        let mut bodies = vec![];
        for (name, text) in &self.definitions {
            let tokens = lex(text).with_context(|| format!("in {name}"))?;
            ensure!(tokens.len() <= 4096, "definition too long");
            if tokens.first().is_some_and(|t| t == "typedef")
                || (tokens.first().is_some_and(|t| t == "struct")
                    && tokens.get(2).is_some_and(|t| t == "{"))
            {
                ensure!(e.record.is_empty(), "expected one record layout");
                e.tokens = tokens;
                e.layout()?;
                ensure!(e.peek().is_empty(), "put functions in separate documents");
            } else {
                bodies.extend(tokens);
            }
        }
        ensure!(
            !e.record.is_empty() && bodies.len() <= 8192,
            "missing layout or excess code"
        );
        e.tokens = bodies;
        e.pos = 0;
        e.signatures()?;
        e.code = include_str!("pointer_entry.s").into();
        let mut names = vec![""; e.functions.len()];
        let ordered = e.functions.keys().cloned().collect::<Vec<_>>();
        for name in &ordered {
            names[e.functions[name].counter - 1] = name;
            e.function(name).with_context(|| format!("in {name}"))?;
        }
        let layout = e.fields.iter().map(|(_, t)| *t == Ptr).collect::<Vec<_>>();
        let runtime = include_str!("pointer_runtime.rs.in")
            .replace("/* layout */", &format!("{layout:?}"))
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
        }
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

    #[test]
    fn typed_links_and_recursive_calls() {
        let (asm, _) = source(LIST).compile().unwrap();
        assert!(asm.contains("bl Lfn_sum"));
        assert!(asm.contains("cbz x0, Lnull"));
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

    #[cfg(all(target_os = "macos", target_arch = "aarch64"))]
    #[test]
    fn native_list_aliases_cycles_and_faults() {
        use crate::native;
        use std::{fs, process::Command};
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path();
        let (asm, runtime) = source(LIST).compile().unwrap();
        fs::write(dir.join("run.s"), asm).unwrap();
        native::assemble(dir, "run").unwrap();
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
