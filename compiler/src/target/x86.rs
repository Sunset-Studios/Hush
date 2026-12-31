//! System V AMD64. Each public invocation owns its virtual slots. Internal
//! calls use the hardware return stack and a separate frame for typed locals.
use crate::ir::{Inst::*, Offset::*, Value::*, *};
use anyhow::Result;
use std::fmt::Write;

mod allocation;
use allocation::Allocation;
fn spill(r: Slot) -> String {
    if r == ZERO {
        "0".into()
    } else {
        format!("QWORD PTR [rbp-{}]", 8 * (r + 1))
    }
}
fn cc(c: Cond) -> &'static str {
    match c {
        Cond::Eq => "e",
        Cond::Ne => "ne",
        Cond::Lt => "l",
        Cond::Le => "le",
        Cond::Gt => "g",
        Cond::Ge => "ge",
        Cond::Below => "b",
        Cond::Above => "a",
        Cond::AtLeast => "ae",
        Cond::AtMost => "be",
        Cond::Overflow => "o",
        Cond::NoOverflow => "no",
        Cond::Negative => "s",
        Cond::NonNegative => "ns",
    }
}
// Arithmetic and fuel accounting may intervene between a comparison and
// its consumers. Preserve the condition state in a dedicated frame slot.
const SAVE: &str = "pushfq\npop QWORD PTR [rbp-224]";
const RESTORE: &str = "push QWORD PTR [rbp-224]\npopfq";
const ENTRY: &str = "push rbp\nmov rbp,rsp\nsub rsp,224";

pub(super) fn lower(code: &[Inst], macho: bool, optimize: bool) -> Result<String> {
    emit_code(code, macho, optimize, None)
}

pub(super) fn emit_code(
    code: &[Inst],
    macho: bool,
    optimize: bool,
    unit: Option<&str>,
) -> Result<String> {
    let overflow = unit.map_or_else(|| "Loverflow".into(), |u| format!("Ltrap_{u}_Loverflow"));
    let mut out = String::from(".intel_syntax noprefix\n.text\n");
    let prefix = if macho { "_" } else { "" };
    macro_rules! emit { ($($arg:tt)*) => {writeln!(out,$($arg)*)?} }
    let plan = if optimize && unit.is_some() {
        Allocation::typed()
    } else if optimize {
        Allocation::plan(code)
    } else {
        Allocation::default()
    };
    let reg = |s: Slot| {
        plan.regs
            .get(s)
            .copied()
            .flatten()
            .map_or_else(|| spill(s), String::from)
    };
    let arg = |v: Value| match v {
        Reg(s) => reg(s),
        Imm(n) => (n as i64).to_string(),
    };
    let saves = if optimize {
        allocation::flag_saves(code)
    } else {
        vec![true; code.len()]
    };
    let prologue = format!("{ENTRY}\n{}", plan.save);
    let epilogue = format!("{}leave\nret", plan.restore);
    for (i, op) in code.iter().enumerate() {
        let save = if saves[i] { SAVE } else { "" };
        let restore = if optimize
            && i > 0
            && crate::optimize::effects(&code[i - 1]).1 & crate::optimize::FLAGS != 0
        {
            ""
        } else {
            RESTORE
        };
        match *op {
            Scalar(ref name) | Array(ref name) => {
                emit!(".globl {prefix}hush_{name}\n{prefix}hush_{name}:");
                if matches!(op, Scalar(_)) {
                    emit!(
                        "mov r8,65535\n.globl {prefix}hc_nested_{name}\n{prefix}hc_nested_{name}:"
                    );
                }
                emit!(
                    "{prologue}mov {},rdi\nmov {},rsi\nmov {},rdx\nmov {},r8",
                    reg(0),
                    reg(1),
                    reg(2),
                    reg(4)
                );
            }

            MemoryEntry(ref name) => {
                emit!(
                    ".globl {prefix}hc_kernel_{name}\n{prefix}hc_kernel_{name}:\n{prologue}mov {},rdi\nmov {},rsi",
                    reg(INPUT),
                    reg(LENGTH)
                );
            }
            ForeignLoad(s) => {
                use foreign::Scalar::*;
                emit!(
                    "mov rax,{}\n{}\nmov {},rax",
                    reg(9),
                    match s {
                        U8 => "movzx eax,BYTE PTR [rax]",
                        I32 => "movsxd rax,DWORD PTR [rax]",
                        U32 => "mov eax,DWORD PTR [rax]",
                        F32 => "cvtss2sd xmm0,DWORD PTR [rax]\nmovq rax,xmm0",
                        Size | F64 => "mov rax,[rax]",
                    },
                    reg(0)
                );
            }
            ForeignStore(s) => {
                use foreign::Scalar::*;
                emit!(
                    "mov rcx,{}\nmov rax,{}\n{}",
                    reg(9),
                    reg(0),
                    match s {
                        U8 => "mov [rcx],al",
                        I32 | U32 => "mov [rcx],eax",
                        F32 => "movq xmm0,rax\ncvtsd2ss xmm0,xmm0\nmovss [rcx],xmm0",
                        Size | F64 => "mov [rcx],rax",
                    }
                );
            }
            Run(fuel) => {
                emit!(".globl {prefix}hush_run\n{prefix}hush_run:\n{prologue}");
                for (slot, src) in [
                    (INPUT, "rdi"),
                    (LENGTH, "rsi"),
                    (ARENA, "rdx"),
                    (LIMIT, "rcx"),
                    (STATS, "r8"),
                    (DATA, "r9"),
                ] {
                    emit!("mov {},{src}", reg(slot));
                }
                emit!(
                    "mov rax,[rbp+16]\nmov {},rax\nmov eax,{fuel}\nmov {},rax\nmov {},128\nmov {},rsp",
                    reg(CONTEXT),
                    reg(FUEL),
                    reg(DEPTH),
                    reg(FRAME)
                );
            }
            Finish => emit!("mov rax,{}\nmov rdx,{}\n{epilogue}", reg(0), reg(1)),
            Return => emit!(
                "mov rax,{}\nmov rdx,{}\nmov r8,{}\n{epilogue}",
                reg(0),
                reg(1),
                reg(4)
            ),
            CallHelper { ref name, nested } => {
                let kind = if nested { "hc_nested" } else { "hush" };
                emit!(
                    "mov rdi,{}\nmov rsi,{}\nmov r8,{}\ncall {prefix}{kind}_{name}\nmov {},rax\nmov {},rdx\nmov {},r8",
                    reg(0),
                    reg(1),
                    reg(4),
                    reg(0),
                    reg(1),
                    reg(4)
                );
            }
            Resize(n, width) => emit!(
                "mov rdi,{}\nmov rsi,{}\nmov rdx,{width}\ncall {prefix}hc_resize\nmov {},rax\nmov {},rdx\ntest rax,rax\njz L_hush_allocation",
                reg(5),
                reg(n),
                reg(6),
                reg(7)
            ),
            Label(ref l) => emit!("{l}:"),
            Jump(ref l) => emit!("jmp {l}"),
            Branch(c, ref l) => emit!("{restore}\nj{} {l}", cc(c)),
            IfZero(a, ref l) | IfNonzero(a, ref l) => {
                let j = if matches!(op, IfZero(..)) {
                    "jz"
                } else {
                    "jnz"
                };
                emit!("mov rax,{}\ntest rax,rax\n{j} {l}", reg(a));
            }
            ForeignCall(ref f) => {
                for (i, width) in f.params.iter().enumerate() {
                    emit!("movq xmm{i},{}", reg(i));
                    if *width == Width::F32 {
                        emit!("cvtsd2ss xmm{i},xmm{i}");
                    }
                }
                // Internal calls and expression pushes can leave either alignment.
                emit!(
                    "mov r11,rsp\nand rsp,-16\nsub rsp,16\nmov [rsp],r11\ncall {prefix}{}\nmov rsp,[rsp]",
                    f.symbol
                );
                if f.result == Width::F32 {
                    emit!("cvtss2sd xmm0,xmm0");
                }
                emit!("movq {},xmm0", reg(0));
            }
            Call(ref l) => emit!("call {l}"),
            Enter(n) => {
                let n = n.next_multiple_of(16);
                emit!("push {}\nmov {},rsp", reg(FRAME), reg(FRAME));
                if n > 0 {
                    emit!("sub rsp,{n}");
                }
            }
            Leave => emit!("mov rsp,{}\npop {}\nret", reg(FRAME), reg(FRAME)),
            Resume => emit!("ret"),
            Push(a) => emit!("push {}", reg(a)),
            Pop(a) => emit!("pop {}", reg(a)),
            LocalLoad(a, n) | LocalStore(a, n) => {
                emit!("mov r10,{}", reg(FRAME));
                if matches!(op, LocalLoad(..)) {
                    emit!("mov rax,[r10-{n}]\nmov {},rax", reg(a));
                } else {
                    emit!("mov rax,{}\nmov [r10-{n}],rax", reg(a));
                }
            }
            Load(a, b, o) | Store(a, b, o) => {
                emit!("mov r10,{}", reg(b));
                let addr = match o {
                    Bytes(n) => format!("[r10+{n}]"),
                    Index(i) => {
                        emit!("mov r11,{}", reg(i));
                        "[r10+r11*8]".into()
                    }
                };
                if matches!(op, Load(..)) {
                    emit!("mov rax,{addr}\nmov {},rax", reg(a));
                } else {
                    emit!("mov rax,{}\nmov {addr},rax", reg(a));
                }
            }
            StoreByte(a, b, i) => emit!(
                "mov rax,{}\nmov r10,{}\nmov r11,{}\nmov [r10+r11],al",
                reg(a),
                reg(b),
                reg(i)
            ),
            Copy(a, v)
                if plan.regs[a].is_some()
                    || matches!(v,Reg(s) if s<ZERO && plan.regs[s].is_some()) =>
            {
                emit!("mov {},{}", reg(a), arg(v))
            }
            Copy(a, v) => emit!("mov rax,{}\nmov {},rax", arg(v), reg(a)),
            ReplaceLow16(a, n) => emit!("mov rax,{}\nmov ax,{n}\nmov {},rax", reg(a), reg(a)),
            Unary(u, a, b) => {
                emit!("mov rax,{}", reg(b));
                match u {
                    UnaryOp::Neg => emit!("neg rax"),
                    UnaryOp::NegFlags => emit!("neg rax\n{save}"),
                    UnaryOp::Not => emit!("not rax"),
                    UnaryOp::LeadingZeros => {
                        emit!("bsr rcx,rax\nmov rax,-1\ncmovz rcx,rax\nmov rax,63\nsub rax,rcx")
                    }
                    UnaryOp::ReverseBits => emit!(
                        "mov ecx,64\nxor edx,edx\n1: shr rax,1\nrcl rdx,1\nloop 1b\nmov rax,rdx"
                    ),
                }
                emit!("mov {},rax", reg(a));
            }
            Binary(i, a, b, v) => {
                use IntOp::*;
                emit!("mov rax,{}\nmov rcx,{}", reg(b), arg(v));
                match i {
                    Add => emit!("add rax,rcx"),
                    Sub => emit!("sub rax,rcx"),
                    AddFlags => emit!("add rax,rcx\ncmc\n{save}"),
                    SubFlags => emit!("sub rax,rcx\n{save}"),
                    And => emit!("and rax,rcx"),
                    Or => emit!("or rax,rcx"),
                    Xor => emit!("xor rax,rcx"),
                    Shl => emit!("shl rax,cl"),
                    Shr => emit!("shr rax,cl"),
                    SignedShr => emit!("sar rax,cl"),
                    Mul => emit!("imul rax,rcx"),
                    HighMul => emit!("imul rcx\nmov rax,rdx"),
                    Div | UnsignedDiv => {
                        emit!("test rcx,rcx\njnz 1f\nxor eax,eax\njmp 2f\n1:");
                        if i == Div {
                            emit!("cmp rcx,-1\njne 3f\nneg rax\njmp 2f\n3: cqo\nidiv rcx");
                        } else {
                            emit!("xor edx,edx\ndiv rcx");
                        }
                        emit!("2:");
                    }
                }
                emit!("mov {},rax", reg(a));
            }
            MulAdd(a, b, c, d) | MulSub(a, b, c, d) => {
                let inst = if matches!(op, MulAdd(..)) {
                    "add"
                } else {
                    "sub"
                };
                emit!(
                    "mov rax,{}\nimul rax,{}\nmov rcx,{}\n{inst} rcx,rax\nmov {},rcx",
                    reg(b),
                    reg(c),
                    reg(d),
                    reg(a)
                );
            }
            Compare(a, v) | CompareSum(a, v) | Test(a, v) => {
                emit!("mov rax,{}\nmov rcx,{}", reg(a), arg(v));
                match op {
                    Compare(..) => emit!("cmp rax,rcx"),
                    CompareSum(..) => emit!("add rax,rcx\ncmc"),
                    _ => emit!("test rax,rcx\ncmc"),
                }
                emit!("{save}");
            }
            CheckProduct(hi, lo) => emit!(
                "mov rax,{}\nsar rax,63\ncmp rax,{}\njne {overflow}",
                reg(lo),
                reg(hi)
            ),
            CheckDivision(a, b) => emit!(
                "cmp {},-1\njne 1f\nmov rax,{}\nneg rax\njo {overflow}\n1:",
                reg(b),
                reg(a)
            ),
            Select(a, b, c, k) => emit!(
                "mov rax,{}\nmov rcx,{}\n{restore}\ncmov{} rax,rcx\nmov {},rax",
                reg(c),
                reg(b),
                cc(k),
                reg(a)
            ),
            Bool(a, k) => emit!("mov eax,0\n{restore}\nset{} al\nmov {},rax", cc(k), reg(a)),
            ToFloat(a, b) => emit!("cvtsi2sd xmm{a},{}", reg(b)),
            ToInt(a, b) => emit!("cvttsd2si rax,xmm{b}\nmov {},rax", reg(a)),
            FromBits(a, b) => emit!("movq xmm{a},{}", reg(b)),
            FloatBits(a, b) => emit!("movq {},xmm{b}", reg(a)),
            Float(i, a, b, c) => {
                let inst = match i {
                    FloatOp::Add => "addsd",
                    FloatOp::Sub => "subsd",
                    FloatOp::Mul => "mulsd",
                    FloatOp::Div => "divsd",
                    FloatOp::Min => "minsd",
                    FloatOp::Max => "maxsd",
                };
                if optimize && a == b {
                    emit!("{inst} xmm{a},xmm{c}");
                } else {
                    emit!("movapd xmm15,xmm{b}\n{inst} xmm15,xmm{c}\nmovapd xmm{a},xmm15");
                }
            }
            Sqrt(a, b) => emit!("sqrtsd xmm{a},xmm{b}"),
            CompareFloat(a, v) => {
                let b = if let Some(b) = v {
                    b
                } else {
                    emit!("pxor xmm15,xmm15");
                    15
                };
                emit!("ucomisd xmm{a},xmm{b}\nseta al\nsetb cl\ncmp al,cl\n{save}");
            }
            CheckFinite(r, ref l) => emit!(
                "mov rax,{}\nshr rax,52\nand eax,2047\ncmp eax,2047\nje {l}",
                reg(r)
            ),
        }
    }
    if !macho {
        emit!(".section .note.GNU-stack,\"\",@progbits");
    }
    Ok(out)
}
#[cfg(all(
    test,
    target_arch = "x86_64",
    any(target_os = "linux", target_os = "macos")
))]
mod tests {
    use super::*;
    use crate::{native, target::Target};
    #[test]
    fn flags_survive_multiple_consumers() {
        let dir = tempfile::tempdir().unwrap();
        // Direct IR test. No model response parser or other target involved.
        let code = [
            Scalar("compare".into()),
            Compare(0, Reg(1)),
            Branch(Cond::Eq, "Lequal".into()),
            Bool(0, Cond::Lt),
            Copy(1, Imm(0)),
            Return,
            Label("Lequal".into()),
            Copy(0, Imm(2)),
            Copy(1, Imm(0)),
            Return,
        ];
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
