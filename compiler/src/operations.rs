//! Compatibility frontend for saved scalar and array model responses.
//! The grammar is closed. No instruction text is forwarded to a backend.
use crate::ir::{Inst::*, Offset::*, Value::*, *};
use anyhow::{Result, bail, ensure};
use std::collections::BTreeSet;

// Keep x-prefixed Phase 1 answers readable. These are virtual slots, never
// physical registers or arbitrary backend operands.
fn register(s: &str) -> bool {
    matches!(
        s.strip_prefix(['r', 'x']),
        Some("0" | "1" | "9" | "10" | "11" | "12" | "13" | "14" | "15" | "zr")
    )
}

fn operand(s: &str) -> bool {
    register(s)
        || s.strip_prefix('#').is_some_and(|v| {
            v.parse::<i64>().is_ok()
                || v.strip_prefix("0x")
                    .is_some_and(|hex| u64::from_str_radix(hex, 16).is_ok())
        })
}

fn reg(s: &str) -> Slot {
    if matches!(s, "xzr" | "rzr") {
        ZERO
    } else {
        s[1..].parse().expect("validated slot")
    }
}
fn value(s: &str) -> Value {
    if let Some(v) = s.strip_prefix("#0x") {
        Imm(u64::from_str_radix(v, 16).unwrap())
    } else if let Some(v) = s.strip_prefix('#') {
        Imm(v.parse::<i64>().unwrap() as u64)
    } else {
        Reg(reg(s))
    }
}
fn condition(s: &str) -> Option<Cond> {
    Some(match s {
        "eq" => Cond::Eq,
        "ne" => Cond::Ne,
        "lt" => Cond::Lt,
        "le" => Cond::Le,
        "gt" => Cond::Gt,
        "ge" => Cond::Ge,
        "lo" => Cond::Below,
        "hi" => Cond::Above,
        "hs" => Cond::AtLeast,
        "ls" => Cond::AtMost,
        "vs" => Cond::Overflow,
        "vc" => Cond::NoOverflow,
        "mi" => Cond::Negative,
        "pl" => Cond::NonNegative,
        _ => return None,
    })
}

fn label(s: &str) -> bool {
    s.len() <= 32 && s.starts_with('L') && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Own the ABI on every exit, including paths where r1 still holds the right operand.
fn return_status(line: &str) -> Option<u8> {
    match line {
        "ret" => Some(0),
        "ret_zero_divisor" => Some(1),
        "ret_overflow" => Some(2),
        _ => None,
    }
}

fn access(code: &mut Code, op: &str, args: &[&str], fields: &[String]) -> Result<()> {
    match (op, args) {
        ("len", [dst]) if register(dst) && reg(dst) != ZERO => code.push(Copy(reg(dst), Reg(3))),
        ("resize", [count]) if !fields.is_empty() && register(count) => {
            code.push(Resize(reg(count), fields.len()))
        }
        ("load" | "store", [r, i]) if register(r) && register(i) => {
            ensure!(op != "load" || reg(r) != ZERO, "cannot write to zero slot");
            let action = if op == "load" { Load } else { Store };
            code.extend([
                Compare(reg(i), Reg(3)),
                Branch(Cond::AtLeast, "L_hush_bounds".into()),
                action(reg(r), 2, Index(reg(i))),
            ]);
        }
        ("get" | "put", [r, i, field]) if register(r) && register(i) && !fields.is_empty() => {
            let offset = fields
                .iter()
                .position(|f| f == field)
                .ok_or_else(|| anyhow::anyhow!("unknown record field {field}"))?
                * 8;
            ensure!(op != "get" || reg(r) != ZERO, "cannot write to zero slot");
            let action = if op == "get" { Load } else { Store };
            code.extend([
                Compare(reg(i), Reg(7)),
                Branch(Cond::AtLeast, "L_hush_bounds".into()),
                Copy(4, Imm((fields.len() * 8) as u64)),
                MulAdd(4, reg(i), 4, 6),
                action(reg(r), 4, Bytes(offset)),
            ]);
        }
        _ => bail!("invalid array instruction or undeclared helper: {op} {args:?}"),
    }
    Ok(())
}

#[cfg(test)]
pub fn emit(name: &str, lines: &[String]) -> Result<String> {
    crate::target::Target::Arm64.lower(&function(name, lines, None)?)
}

#[cfg(test)]
pub fn function(name: &str, lines: &[String], helper: Option<&str>) -> Result<Code> {
    generate(name, lines, helper.is_some(), helper.as_slice(), &[])
}

/// Parse a closed instruction grammar. Slot 8 bounds control flow without changing comparison state.
pub fn generate(
    name: &str,
    lines: &[String],
    array: bool,
    allowed: &[&str],
    fields: &[String],
) -> Result<Code> {
    ensure!(
        super::identifier(name) && (1..=256).contains(&lines.len()),
        "bad symbol or function size"
    );
    let mut labels = BTreeSet::new();
    let mut targets = BTreeSet::new();
    let mut code = vec![
        if array {
            Array(name.into())
        } else {
            Scalar(name.into())
        },
        Copy(8, Imm(65535)),
    ];
    for r in 9..=15 {
        code.push(Copy(r, Imm(0)));
    }
    code.push(Compare(ZERO, Reg(ZERO)));
    if array {
        if !fields.is_empty() {
            code.extend([Copy(5, Reg(2)), Copy(6, Imm(0)), Copy(7, Imm(0))]);
        }
        code.extend([
            Copy(2, Reg(0)),
            Copy(3, Reg(1)),
            Copy(0, Imm(0)),
            Copy(1, Imm(0)),
        ]);
    }
    for raw in lines {
        let line = raw.trim();
        ensure!(
            line.len() <= 128 && line.bytes().all(|b| b.is_ascii_graphic() || b == b' '),
            "invalid instruction characters"
        );
        if let Some(l) = line.strip_suffix(':') {
            ensure!(
                label(l) && !l.starts_with("L_hush_") && labels.insert(l),
                "invalid or repeated label {l}"
            );
            code.push(Label(l.into()));
            continue;
        }
        if let Some(status) = return_status(line) {
            if status != 0 {
                code.push(Copy(0, Imm(0)));
            }
            code.extend([Copy(1, Imm(status.into())), Return]);
            continue;
        }
        let Some((op, rest)) = line.split_once(' ') else {
            bail!("invalid instruction: {line}")
        };
        let args = rest.split(',').map(str::trim).collect::<Vec<_>>();
        if op == "call" {
            ensure!(
                args.len() == 1 && super::identifier(args[0]) && allowed.contains(&args[0]),
                "undeclared helper {line}"
            );
            if !array {
                code.extend([
                    Binary(IntOp::Sub, 4, 4, Imm(1)),
                    IfZero(4, "L_hush_limit".into()),
                ]);
            }
            code.extend([
                CallHelper {
                    name: args[0].into(),
                    nested: !array,
                },
                IfNonzero(1, "L_hush_error".into()),
            ]);
            continue;
        }
        if array && matches!(op, "resize" | "get" | "put" | "len" | "load" | "store") {
            access(&mut code, op, &args, fields)?;
            continue;
        }
        let inst = match (op, args.as_slice()) {
            ("mov", [a, b]) if register(a) && operand(b) => Copy(reg(a), value(b)),
            ("movz" | "movk", [a, b]) if register(a) && operand(b) => {
                let Imm(n) = value(b) else {
                    bail!("expected constant")
                };
                ensure!(n <= 65535, "expected 16-bit constant");
                if op == "movz" {
                    Copy(reg(a), Imm(n))
                } else {
                    ReplaceLow16(reg(a), n as u16)
                }
            }
            ("cmp" | "cmn" | "tst", [a, b]) if register(a) && operand(b) => {
                let test = match op {
                    "cmp" => Compare,
                    "cmn" => CompareSum,
                    _ => Test,
                };
                test(reg(a), value(b))
            }
            ("neg" | "mvn" | "clz" | "rbit", [a, b]) if register(a) && register(b) => Unary(
                match op {
                    "neg" => UnaryOp::Neg,
                    "mvn" => UnaryOp::Not,
                    "clz" => UnaryOp::LeadingZeros,
                    _ => UnaryOp::ReverseBits,
                },
                reg(a),
                reg(b),
            ),
            ("madd" | "msub", [a, b, c, d]) if args.iter().all(|r| register(r)) => {
                let f = if op == "madd" { MulAdd } else { MulSub };
                f(reg(a), reg(b), reg(c), reg(d))
            }
            ("csel", [a, b, c, d]) if register(a) && register(b) && register(c) => Select(
                reg(a),
                reg(b),
                reg(c),
                condition(d).ok_or_else(|| anyhow::anyhow!("invalid condition"))?,
            ),
            ("cset", [a, b]) if register(a) => Bool(
                reg(a),
                condition(b).ok_or_else(|| anyhow::anyhow!("invalid condition"))?,
            ),
            ("cbz" | "cbnz", [a, l]) if register(a) && label(l) => {
                targets.insert(*l);
                if op == "cbz" {
                    IfZero(reg(a), l.to_string())
                } else {
                    IfNonzero(reg(a), l.to_string())
                }
            }
            (branch, [l]) if label(l) => {
                targets.insert(*l);
                if branch == "b" {
                    Jump(l.to_string())
                } else {
                    Branch(
                        branch
                            .strip_prefix("b.")
                            .and_then(condition)
                            .ok_or_else(|| anyhow::anyhow!("unsupported instruction: {line}"))?,
                        l.to_string(),
                    )
                }
            }
            (_, [a, b, c]) if register(a) && register(b) && operand(c) => Binary(
                match op {
                    "add" => IntOp::Add,
                    "sub" => IntOp::Sub,
                    "adds" => IntOp::AddFlags,
                    "subs" => IntOp::SubFlags,
                    "mul" => IntOp::Mul,
                    "smulh" => IntOp::HighMul,
                    "sdiv" => IntOp::Div,
                    "udiv" => IntOp::UnsignedDiv,
                    "and" => IntOp::And,
                    "orr" => IntOp::Or,
                    "eor" => IntOp::Xor,
                    "lsl" => IntOp::Shl,
                    "lsr" => IntOp::Shr,
                    "asr" => IntOp::SignedShr,
                    _ => bail!("unsupported instruction: {line}"),
                },
                reg(a),
                reg(b),
                value(c),
            ),
            _ => bail!("unsupported instruction: {line}"),
        };
        ensure!(
            !matches!(
                inst,
                Copy(ZERO, _)
                    | ReplaceLow16(ZERO, _)
                    | Unary(_, ZERO, _)
                    | Binary(_, ZERO, ..)
                    | MulAdd(ZERO, ..)
                    | MulSub(ZERO, ..)
                    | Select(ZERO, ..)
                    | Bool(ZERO, _)
            ),
            "cannot write to zero slot"
        );
        if matches!(inst, Jump(_) | Branch(..) | IfZero(..) | IfNonzero(..)) {
            code.extend([
                Binary(IntOp::Sub, 8, 8, Imm(1)),
                IfZero(8, "L_hush_limit".into()),
            ]);
        }
        code.push(inst);
    }
    ensure!(
        targets.is_subset(&labels) && !labels.contains("L_hush_limit"),
        "unknown or reserved local label"
    );
    ensure!(
        return_status(lines.last().unwrap().trim()).is_some(),
        "function must end in a return"
    );
    for (label, status) in [("limit", 3), ("allocation", 5), ("bounds", 4)] {
        code.extend([
            Label(format!("L_hush_{label}")),
            Copy(0, Imm(0)),
            Copy(1, Imm(status)),
            Return,
        ]);
    }
    code.extend([Label("L_hush_error".into()), Return]);
    Ok(code)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn phase_one_slots_and_virtual_slots_produce_identical_ir() {
        let compile = |line: &str| generate("times", &[line.into(), "ret".into()], false, &[], &[]);
        let ir = compile("mul r0, r1, #0x123456789abcdef0").unwrap();
        assert_eq!(ir, compile("mul x0, x1, #0x123456789abcdef0").unwrap());
        assert!(ir.contains(&Binary(IntOp::Mul, 0, 1, Imm(0x123456789abcdef0))));
        assert!(compile("mov rzr, #1").is_err());
        assert!(compile("mov r16, r0").is_err());
        use crate::target::Target;
        assert!(
            Target::Arm64
                .lower(&ir)
                .unwrap()
                .contains("mul x0, x1, x16")
        );
        assert!(Target::X86_64.lower(&ir).unwrap().contains("imul rax,rcx"));
    }
    #[test]
    fn every_return_sets_status() {
        let lines = [
            "cmp x0, x1",
            "b.lt Ldone",
            "mov x0, x1",
            "Ldone:",
            "ret",
            "ret_zero_divisor",
            "ret_overflow",
        ]
        .map(String::from);
        let text = emit("test", &lines).unwrap();
        assert!(text.contains("Ldone:\n    mov x1, #0\n    ret"));
        for status in [1, 2] {
            assert!(text.contains(&format!("mov x0, #0\n    mov x1, #{status}\n    ret")));
        }
    }

    #[test]
    fn closed_grammar() {
        for line in [
            "ret x0",
            "blr x9",
            "svc #0",
            "mov x8, #1",
            "mov x2, #1",
            "mov x18, #1",
            "mov x0, sp",
            "b Lunknown",
            "b _other",
            "mov x0, #1; ret",
            "mov x0, #0\n.include",
            "ldr x9, [x0]",
            ".word 0",
            "L_hush_limit:",
            "x:",
        ] {
            assert!(
                emit("test", &[line.into(), "mov x1, #0".into(), "ret".into()]).is_err(),
                "{line}"
            );
        }
        assert!(emit("bad\nname", &["ret".into()]).is_err());
        assert!(
            emit(
                "test",
                &[
                    "Lloop:".into(),
                    "b Lloop".into(),
                    "mov x1, #0".into(),
                    "ret".into()
                ]
            )
            .unwrap()
            .contains("cbz x8, L_hush_limit")
        );
    }
}

#[cfg(all(
    test,
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
#[test]
fn heap_bounds_on_hardware() {
    use std::process::Command;
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path();
    let cases = [
        ("shrink", "mov x9, #1", "out of bounds"),
        ("release", "mov x9, #0", "out of bounds"),
        ("oversize", "mov x9, #16385", "allocation failed"),
        ("negative", "mov x9, #-1", "allocation failed"),
    ];
    let names = cases.map(|case| case.0);
    for (name, size, _) in cases {
        let instructions = [
            "mov x9, #2",
            "resize x9",
            size,
            "resize x9",
            "mov x10, #1",
            "put x0, x10, key",
            "ret",
        ]
        .map(String::from);
        let body = generate(name, &instructions, true, &[], &["key".to_string()]).unwrap();

        crate::native::assemble(path, name, &body).unwrap();
    }
    crate::native::link(path, &[], &names).unwrap();
    for (name, _, error) in cases {
        let out = Command::new(path.join("candidate"))
            .args([name, "[]"])
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(1));
        assert!(String::from_utf8_lossy(&out.stderr).contains(error));
    }
}
