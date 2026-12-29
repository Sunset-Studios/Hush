//! Lower the compiler's closed A64 instruction stream to System V AMD64.
//! Virtual registers live in a per-invocation frame. Internal functions share
//! it and use the hardware call stack for return addresses and typed locals.
use anyhow::{Result, bail, ensure};
use std::fmt::Write;

fn operand(s: &str) -> String {
    match s {
        "xzr" | "0.0" => "0".into(),
        "sp" => "rsp".into(),
        _ if s.starts_with('x') => format!(
            "QWORD PTR [rbp-{}]",
            8 * (1 + s[1..].parse::<usize>().unwrap())
        ),
        _ if s.starts_with('d') => format!("xmm{}", &s[1..]),
        _ => s.into(),
    }
}
fn cc(s: &str) -> Result<&'static str> {
    Ok(match s {
        "eq" => "e",
        "ne" => "ne",
        "lo" => "b",
        "hs" => "ae",
        "hi" => "a",
        "ls" => "be",
        "lt" => "l",
        "le" => "le",
        "gt" => "g",
        "ge" => "ge",
        "vs" => "o",
        "vc" => "no",
        "mi" => "s",
        "pl" => "ns",
        _ => bail!("unsupported condition {s}"),
    })
}
const SAVE: &str = "pushfq\npop QWORD PTR [rbp-256]";
const RESTORE: &str = "push QWORD PTR [rbp-256]\npopfq";
fn entry(out: &mut String, nested: bool, pointer: bool) {
    out.push_str("push rbp\nmov rbp,rsp\nsub rsp,256\n");
    for (i, r) in ["rdi", "rsi", "rdx", "rcx", "r8", "r9"].iter().enumerate() {
        writeln!(out, "mov {},{r}", operand(&format!("x{i}"))).unwrap();
    }
    if pointer {
        out.push_str("mov rax,[rbp+16]\nmov [rbp-56],rax\n");
    }
    if !nested && !pointer {
        out.push_str("mov QWORD PTR [rbp-40],65535\n");
    }
}
fn memory(out: &mut String, op: &str, a: &[&str], line: &str) {
    let pair = matches!(op, "stp" | "ldp");
    let base = if pair { 3 } else { 2 };
    let pre = line.ends_with('!');
    let post = line.contains("],");
    let offset = a.get(base + 1).copied().unwrap_or("0");
    if pre {
        writeln!(out, "lea rsp,[rsp{offset}]").unwrap();
    }
    writeln!(out, "mov r10,{}", operand(a[base])).unwrap();
    if !pre && !post {
        if offset.starts_with('x') {
            let scale = if line.contains("lsl") { 8 } else { 1 };
            writeln!(
                out,
                "mov r11,{}\nlea r10,[r10+r11*{scale}]",
                operand(offset)
            )
            .unwrap();
        } else {
            writeln!(out, "lea r10,[r10+{offset}]").unwrap();
        }
    }
    if op == "strb" {
        out.push_str("mov rax,[rbp-8]\nmov [r10],al\n");
        return;
    }
    for (i, r) in a[1..base].iter().enumerate() {
        let addr = format!("QWORD PTR [r10+{}]", 8 * i);
        let reg = operand(r);
        let (src, dst) = if op.starts_with('l') {
            (addr, reg)
        } else {
            (reg, addr)
        };
        writeln!(out, "mov rax,{src}\nmov {dst},rax").unwrap();
    }
    if post {
        writeln!(out, "lea rsp,[rsp+{offset}]").unwrap();
    }
}
pub(super) fn lower(text: &str, macho: bool) -> Result<String> {
    let mut out = String::from(".intel_syntax noprefix\n.text\n");
    let pointer = text.contains("\nLfn_run:");
    let mut internal = false;
    let symbol = |s: &str| {
        if macho {
            s.to_owned()
        } else {
            s.trim_start_matches('_').to_owned()
        }
    };
    for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
        macro_rules! emit{($($arg:tt)*)=>{writeln!(out,$($arg)*).unwrap()}}
        if let Some(s) = line.strip_prefix(".globl ") {
            emit!(".globl {}", symbol(s));
            continue;
        }
        if line.starts_with('.') {
            continue;
        }
        if let Some(label) = line.strip_suffix(':') {
            if label.starts_with('_') {
                if label.starts_with("_hc_nested_") {
                    emit!("jmp .Lbody\n{}:", symbol(label));
                    entry(&mut out, true, false);
                    emit!(".Lbody:");
                } else {
                    emit!("{}:", symbol(label));
                    entry(&mut out, false, pointer);
                }
            } else {
                internal |= pointer && label.starts_with("Lfn_");
                emit!("{label}:");
            }
            continue;
        }
        let t = line
            .split([' ', ',', '#', '[', ']', '!'])
            .filter(|s| !s.is_empty())
            .collect::<Vec<_>>();
        let op = t[0];
        let r = |i: usize| operand(t[i]);
        let (d, b, c) = (
            t.get(1).map(|s| operand(s)).unwrap_or_default(),
            t.get(2).map(|s| operand(s)).unwrap_or_default(),
            t.get(3).map(|s| operand(s)).unwrap_or_default(),
        );
        match op {
            "ret" if internal => emit!("ret"),
            "ret" => emit!("mov rax,[rbp-8]\nmov rdx,[rbp-16]\nmov r8,[rbp-40]\nleave\nret"),
            "b" => emit!("jmp {}", t[1]),
            "bl" if t[1].starts_with('L') => emit!("call {}", t[1]),
            "bl" => emit!(
                "mov rdi,[rbp-8]\nmov rsi,[rbp-16]\nmov rdx,[rbp-24]\nmov r8,[rbp-40]\ncall {}\nmov [rbp-8],rax\nmov [rbp-16],rdx\nmov [rbp-40],r8",
                symbol(t[1])
            ),
            "cbz" | "cbnz" => emit!(
                "mov rax,{d}\ntest rax,rax\nj{} {}",
                if op == "cbz" { "z" } else { "nz" },
                t[2]
            ),
            _ if op.starts_with("b.") => emit!("{RESTORE}\nj{} {}", cc(&op[2..])?, t[1]),
            "stp" | "ldp" | "ldr" | "str" | "stur" | "ldur" | "strb" => {
                memory(&mut out, op, &t, line)
            }
            "mov" | "movz" => emit!("mov rax,{b}\nmov {d},rax"),
            "movk" => emit!(
                "mov rax,{b}\nmov WORD PTR [rbp-{}],ax",
                8 * (1 + t[1][1..].parse::<usize>()?)
                    - t.get(4).unwrap_or(&"0").parse::<usize>()? / 8
            ),
            "cmp" | "tst" | "cmn" => {
                emit!("mov rax,{d}\nmov rcx,{b}");
                if t.len() > 3 {
                    ensure!(line.ends_with("asr #63"), "unsupported compare");
                    emit!("sar rcx,63");
                }
                emit!(
                    "{} rax,rcx",
                    match op {
                        "cmp" => "cmp",
                        "cmn" => "add",
                        "tst" => "test",
                        _ => unreachable!(),
                    }
                );
                if op != "cmp" {
                    emit!("cmc");
                }
                emit!("{SAVE}");
            }
            "ccmp" => {
                ensure!(line == "ccmp x9, #1, #0, eq", "unsupported ccmp");
                emit!("{RESTORE}\njne 1f\ncmp {d},1\njmp 2f\n1: xor eax,eax\n2: {SAVE}");
            }
            "cset" => emit!("mov eax,0\n{RESTORE}\nset{} al\nmov {d},rax", cc(t[2])?),
            "csel" => emit!(
                "mov rax,{c}\nmov rcx,{b}\n{RESTORE}\ncmov{} rax,rcx\nmov {d},rax",
                cc(t[4])?
            ),
            "neg" | "negs" | "mvn" => {
                emit!(
                    "mov rax,{b}\n{} rax\nmov {d},rax",
                    if op == "mvn" { "not" } else { "neg" }
                );
                if op == "negs" {
                    emit!("{SAVE}");
                }
            }
            "clz" => emit!(
                "mov rax,{b}\nbsr rcx,rax\nmov rax,-1\ncmovz rcx,rax\nmov rax,63\nsub rax,rcx\nmov {d},rax"
            ),
            "rbit" => emit!(
                "mov rax,{b}\nmov ecx,64\nxor edx,edx\n1: shr rax,1\nrcl rdx,1\nloop 1b\nmov {d},rdx"
            ),
            "ubfx" => emit!("mov rax,{b}\nshr rax,{c}\nand rax,2047\nmov {d},rax"),
            "add" | "adds" | "sub" | "subs" | "and" | "orr" | "eor" | "lsl" | "lsr" | "asr"
            | "mul" | "smulh" | "madd" | "msub" => {
                let inst = match op {
                    "adds" => "add",
                    "subs" => "sub",
                    "orr" => "or",
                    "eor" => "xor",
                    "lsl" => "shl",
                    "lsr" => "shr",
                    "asr" => "sar",
                    "mul" | "madd" | "msub" => "imul",
                    _ => op,
                };
                emit!("mov rax,{b}\nmov rcx,{c}");
                match op {
                    "smulh" => emit!("imul rcx\nmov rax,rdx"),
                    "lsl" | "lsr" | "asr" => emit!("{inst} rax,cl"),
                    "madd" | "msub" => emit!(
                        "imul rax,rcx\nmov rcx,{}\n{} rcx,rax\nmov rax,rcx",
                        r(4),
                        if op == "madd" { "add" } else { "sub" }
                    ),
                    _ => emit!("{inst} rax,rcx"),
                }
                if op == "adds" {
                    emit!("cmc");
                }
                if matches!(op, "adds" | "subs") {
                    emit!("{SAVE}");
                }
                emit!("mov {d},rax");
            }
            "sdiv" | "udiv" => {
                emit!("mov rax,{b}\nmov rcx,{c}\ntest rcx,rcx\njnz 1f\nxor eax,eax\njmp 2f\n1:");
                if op == "sdiv" {
                    emit!("cmp rcx,-1\njne 3f\nneg rax\njmp 2f\n3: cqo\nidiv rcx");
                } else {
                    emit!("xor edx,edx\ndiv rcx");
                }
                emit!("2: mov {d},rax");
            }
            "fmov" => emit!("movq {d},{b}"),
            "scvtf" => emit!("cvtsi2sd {d},{b}"),
            "fcvtzs" => emit!("cvttsd2si rax,{b}\nmov {d},rax"),
            "fcmp" => {
                let rhs = if b == "0" {
                    emit!("pxor xmm15,xmm15");
                    "xmm15"
                } else {
                    &b
                };
                emit!("ucomisd {d},{rhs}\nseta al\nsetb cl\ncmp al,cl\n{SAVE}");
            }
            "fsqrt" => emit!("sqrtsd {d},{b}"),
            "fadd" | "fsub" | "fmul" | "fdiv" | "fmin" | "fmax" => emit!(
                "movapd xmm15,{b}\n{}sd xmm15,{c}\nmovapd {d},xmm15",
                &op[1..]
            ),
            _ => bail!("unsupported x86-64 lowering: {line}"),
        }
    }
    if !macho {
        out.push_str(".section .note.GNU-stack,\"\",@progbits\n");
    }
    // Keep the saved flags for later consumers and branch targets.
    Ok(out.replace(&format!("{SAVE}\n{RESTORE}\n"), &format!("{SAVE}\n")))
}

#[cfg(all(
    test,
    target_arch = "x86_64",
    any(target_os = "linux", target_os = "macos")
))]
mod tests {
    use crate::{arm64, native, target::Target};
    #[test]
    fn flags_survive_multiple_consumers() {
        let dir = tempfile::tempdir().unwrap();
        let body = [
            "cmp x0, x1",
            "b.eq Lequal",
            "cset x0, lt",
            "ret",
            "Lequal:",
            "mov x0, #2",
            "ret",
        ]
        .map(String::from);
        let code = arm64::generate("compare", &body, false, &[], &[]).unwrap();
        let target = Target::X86_64;
        std::fs::write(dir.path().join("compare.s"), target.lower(&code).unwrap()).unwrap();
        target.assemble(dir.path(), "compare").unwrap();
        native::link(dir.path(), &["compare"], &[]).unwrap();
        native::check(
            dir.path(),
            "compare 1 3 1 0\ncompare 2 2 2 0\ncompare 3 1 0 0\n",
        )
        .unwrap();
    }
}
