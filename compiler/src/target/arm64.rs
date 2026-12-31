//! AArch64 register mapping and native calling convention.
use crate::ir::{Inst::*, Offset::*, Value::*, *};
use anyhow::Result;
use std::fmt::Write;

fn reg(r: Slot) -> String {
    match r {
        ZERO => "xzr".into(),
        FRAME => "x29".into(),
        INPUT..=DEPTH => format!("x{}", r + 3),
        STATS..=CONTEXT => format!("x{}", r + 4),
        _ => format!("x{r}"),
    }
}
// Use an ABI scratch register when an IR constant does not fit an
// immediate encoding. The frontend never has to split a 64-bit literal.
fn constant(out: &mut String, dst: &str, n: u64) -> Result<()> {
    writeln!(out, "    mov {dst}, #{}", n & 65535)?;
    for shift in [16, 32, 48] {
        let part = (n >> shift) & 65535;
        if part != 0 {
            writeln!(out, "    movk {dst}, #{part}, lsl #{shift}")?;
        }
    }
    Ok(())
}
fn operand(out: &mut String, v: Value, small_immediate: bool) -> Result<String> {
    match v {
        Reg(r) => Ok(reg(r)),
        Imm(n) if small_immediate && n < 4096 => Ok(format!("#{n}")),
        Imm(n) => {
            constant(out, "x16", n)?;
            Ok("x16".into())
        }
    }
}
fn cc(c: Cond) -> &'static str {
    match c {
        Cond::Eq => "eq",
        Cond::Ne => "ne",
        Cond::Lt => "lt",
        Cond::Le => "le",
        Cond::Gt => "gt",
        Cond::Ge => "ge",
        Cond::Below => "lo",
        Cond::Above => "hi",
        Cond::AtLeast => "hs",
        Cond::AtMost => "ls",
        Cond::Overflow => "vs",
        Cond::NoOverflow => "vc",
        Cond::Negative => "mi",
        Cond::NonNegative => "pl",
    }
}
pub(super) fn lower(code: &[Inst], macho: bool) -> Result<String> {
    emit_code(code, macho, None)
}
pub(super) fn emit_code(code: &[Inst], macho: bool, unit: Option<&str>) -> Result<String> {
    let overflow = unit.map_or_else(|| "Loverflow".into(), |u| format!("Ltrap_{u}_Loverflow"));
    let prefix = if macho { "_" } else { "" };
    let mut out = String::from(".text\n.p2align 2\n");
    macro_rules! emit { ($($arg:tt)*) => {{out.push_str("    ");writeln!(out,$($arg)*)?;}} }
    for op in code {
        match *op {
            Scalar(ref name) | Array(ref name) => {
                writeln!(
                    out,
                    ".globl {prefix}hush_{name}\n.p2align 2\n{prefix}hush_{name}:"
                )?;
                if matches!(op, Scalar(_)) {
                    writeln!(
                        out,
                        "    mov x4, #65535\n.globl {prefix}hc_nested_{name}\n{prefix}hc_nested_{name}:"
                    )?;
                }
            }

            ForeignLoad(s) => {
                use foreign::Scalar::*;
                emit!(
                    "{}",
                    match s {
                        U8 => "ldrb w0, [x9]",
                        I32 => "ldrsw x0, [x9]",
                        U32 => "ldr w0, [x9]",
                        F32 => "ldr s0, [x9]\nfcvt d0, s0\nfmov x0, d0",
                        Size | F64 => "ldr x0, [x9]",
                    }
                );
            }
            ForeignStore(s) => {
                use foreign::Scalar::*;
                emit!(
                    "{}",
                    match s {
                        U8 => "strb w0, [x9]",
                        I32 | U32 => "str w0, [x9]",
                        F32 => "fmov d0, x0\nfcvt s0, d0\nstr s0, [x9]",
                        Size | F64 => "str x0, [x9]",
                    }
                );
            }
            Run(_) | MemoryEntry(_) => {
                let symbol = match op {
                    MemoryEntry(name) => format!("hc_kernel_{name}"),
                    _ => "hush_run".into(),
                };
                writeln!(
                    out,
                    ".globl {prefix}{symbol}\n.p2align 2\n{prefix}{symbol}:"
                )?;
                out.push_str(
                    "    stp x29, x30, [sp, #-96]!
    mov x29, sp
    stp x19, x20, [sp, #16]
    stp x21, x22, [sp, #32]
    stp x23, x24, [sp, #48]
    stp x25, x26, [sp, #64]
    stp x27, x28, [sp, #80]
    mov x19, x0
    mov x20, x1
    mov x25, sp
",
                );
                if let Run(fuel) = op {
                    emit!(
                        "mov x27, x5\n    mov x28, x6\n    mov x21, x2\n    mov x22, x3\n    mov x23, #{fuel}\n    mov x24, #128\n    mov x26, x4"
                    );
                }
            }
            Finish => out.push_str(
                "    mov sp, x25
    ldp x19, x20, [sp, #16]
    ldp x21, x22, [sp, #32]
    ldp x23, x24, [sp, #48]
    ldp x25, x26, [sp, #64]
    ldp x27, x28, [sp, #80]
    ldp x29, x30, [sp], #96
    ret
",
            ),
            CallHelper { ref name, nested } => {
                let kind = if nested { "hc_nested" } else { "hush" };
                write!(
                    out,
                    "    stp x29, x30, [sp, #-96]!
    mov x29, sp
    stp x2, x3, [sp, #16]
    stp x8, x9, [sp, #32]
    stp x10, x11, [sp, #48]
    stp x12, x13, [sp, #64]
    stp x14, x15, [sp, #80]
    bl {prefix}{kind}_{name}
    ldp x14, x15, [sp, #80]
    ldp x12, x13, [sp, #64]
    ldp x10, x11, [sp, #48]
    ldp x8, x9, [sp, #32]
    ldp x2, x3, [sp, #16]
    ldp x29, x30, [sp], #96
"
                )?;
            }
            Resize(n, width) => {
                let count = reg(n);
                write!(
                    out,
                    "    stp x29, x30, [sp, #-128]!
    mov x29, sp
    stp x0, x1, [sp, #16]
    stp x2, x3, [sp, #32]
    stp x5, x8, [sp, #48]
    stp x9, x10, [sp, #64]
    stp x11, x12, [sp, #80]
    stp x13, x14, [sp, #96]
    str x15, [sp, #112]
    mov x1, {count}
    mov x0, x5
    mov x2, #{width}
    bl {prefix}hc_resize
    mov x6, x0
    mov x7, x1
    ldr x15, [sp, #112]
    ldp x13, x14, [sp, #96]
    ldp x11, x12, [sp, #80]
    ldp x9, x10, [sp, #64]
    ldp x5, x8, [sp, #48]
    ldp x2, x3, [sp, #32]
    ldp x0, x1, [sp, #16]
    ldp x29, x30, [sp], #128
"
                )?;
                emit!("cbz x6, L_hush_allocation");
            }
            Label(ref l) => writeln!(out, "{l}:")?,
            Jump(ref l) => emit!("b {l}"),
            Branch(c, ref l) => emit!("b.{} {l}", cc(c)),
            IfZero(a, ref l) => emit!("cbz {}, {l}", reg(a)),
            IfNonzero(a, ref l) => emit!("cbnz {}, {l}", reg(a)),
            ForeignCall(ref f) => {
                for (i, width) in f.params.iter().enumerate() {
                    emit!("fmov d{i}, x{i}");
                    if *width == Width::F32 {
                        emit!("fcvt s{i}, d{i}");
                    }
                }
                emit!("bl {prefix}{}", f.symbol);
                if f.result == Width::F32 {
                    emit!("fcvt d0, s0");
                }
                emit!("fmov x0, d0");
            }
            Call(ref l) => emit!("bl {l}"),
            Enter(n) => {
                let n = n.next_multiple_of(16);
                emit!("stp x29, x30, [sp, #-16]!");
                emit!("mov x29, sp");
                if n > 0 {
                    emit!("sub sp, sp, #{n}");
                }
            }
            Leave => {
                emit!("mov sp, x29");
                emit!("ldp x29, x30, [sp], #16");
                emit!("ret");
            }
            Resume | Return => emit!("ret"),
            Push(a) => emit!("str {}, [sp, #-16]!", reg(a)),
            Pop(a) => emit!("ldr {}, [sp], #16", reg(a)),
            LocalLoad(a, n) | LocalStore(a, n) => {
                let inst = if matches!(op, LocalLoad(..)) {
                    "ldur"
                } else {
                    "stur"
                };
                if n <= 256 {
                    emit!("{inst} {}, [x29, #-{n}]", reg(a));
                } else {
                    emit!("sub x15, x29, #{n}");
                    emit!("{inst} {}, [x15]", reg(a));
                }
            }
            Load(a, b, o) | Store(a, b, o) => {
                let inst = if matches!(op, Load(..)) { "ldr" } else { "str" };
                let offset = match o {
                    Bytes(n) => format!("#{n}"),
                    Index(i) => format!("{}, lsl #3", reg(i)),
                };
                emit!("{inst} {}, [{}, {offset}]", reg(a), reg(b));
            }
            StoreByte(a, b, i) => emit!("strb w{a}, [{}, {}]", reg(b), reg(i)),
            Copy(a, Imm(n)) => constant(&mut out, &reg(a), n)?,
            Copy(a, Reg(b)) => emit!("mov {}, {}", reg(a), reg(b)),
            ReplaceLow16(a, n) => emit!("movk {}, #{n}", reg(a)),
            Unary(u, a, b) => {
                let inst = match u {
                    UnaryOp::Neg => "neg",
                    UnaryOp::NegFlags => "negs",
                    UnaryOp::Not => "mvn",
                    UnaryOp::LeadingZeros => "clz",
                    UnaryOp::ReverseBits => "rbit",
                };
                emit!("{inst} {}, {}", reg(a), reg(b));
            }
            Binary(i, a, b, v) => {
                let inst = match i {
                    IntOp::Add => "add",
                    IntOp::Sub => "sub",
                    IntOp::AddFlags => "adds",
                    IntOp::SubFlags => "subs",
                    IntOp::Mul => "mul",
                    IntOp::HighMul => "smulh",
                    IntOp::Div => "sdiv",
                    IntOp::UnsignedDiv => "udiv",
                    IntOp::And => "and",
                    IntOp::Or => "orr",
                    IntOp::Xor => "eor",
                    IntOp::Shl => "lsl",
                    IntOp::Shr => "lsr",
                    IntOp::SignedShr => "asr",
                };
                let rhs = operand(
                    &mut out,
                    v,
                    b != ZERO
                        && matches!(
                            i,
                            IntOp::Add | IntOp::Sub | IntOp::AddFlags | IntOp::SubFlags
                        ),
                )?;
                emit!("{inst} {}, {}, {rhs}", reg(a), reg(b));
            }
            MulAdd(a, b, c, d) | MulSub(a, b, c, d) => {
                let inst = if matches!(op, MulAdd(..)) {
                    "madd"
                } else {
                    "msub"
                };
                emit!("{inst} {}, {}, {}, {}", reg(a), reg(b), reg(c), reg(d));
            }
            Compare(a, v) | CompareSum(a, v) | Test(a, v) => {
                let inst = match op {
                    Compare(..) => "cmp",
                    CompareSum(..) => "cmn",
                    _ => "tst",
                };
                let rhs = operand(&mut out, v, a != ZERO && !matches!(op, Test(..)))?;
                emit!("{inst} {}, {rhs}", reg(a));
            }
            CheckProduct(hi, lo) => {
                emit!("cmp {}, {}, asr #63", reg(hi), reg(lo));
                emit!("b.ne {overflow}");
            }
            CheckDivision(a, b) => {
                emit!("cmn {}, #1", reg(b));
                emit!("ccmp {}, #1, #0, eq", reg(a));
                emit!("b.vs {overflow}");
            }
            Select(a, b, c, k) => emit!("csel {}, {}, {}, {}", reg(a), reg(b), reg(c), cc(k)),
            Bool(a, k) => emit!("cset {}, {}", reg(a), cc(k)),
            ToFloat(a, b) => emit!("scvtf d{a}, {}", reg(b)),
            ToInt(a, b) => emit!("fcvtzs {}, d{b}", reg(a)),
            FromBits(a, b) => emit!("fmov d{a}, {}", reg(b)),
            FloatBits(a, b) => emit!("fmov {}, d{b}", reg(a)),
            Float(i, a, b, c) => {
                let inst = match i {
                    FloatOp::Add => "fadd",
                    FloatOp::Sub => "fsub",
                    FloatOp::Mul => "fmul",
                    FloatOp::Div => "fdiv",
                    FloatOp::Min => "fmin",
                    FloatOp::Max => "fmax",
                };
                emit!("{inst} d{a}, d{b}, d{c}");
            }
            Sqrt(a, b) => emit!("fsqrt d{a}, d{b}"),
            CompareFloat(a, Some(b)) => emit!("fcmp d{a}, d{b}"),
            CompareFloat(a, None) => emit!("fcmp d{a}, #0.0"),
            CheckFinite(r, ref l) => {
                emit!("ubfx x10, {}, #52, #11", reg(r));
                emit!("cmp x10, #2047");
                emit!("b.eq {l}");
            }
        }
    }
    Ok(out)
}
