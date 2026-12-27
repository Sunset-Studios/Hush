use anyhow::{Result, bail, ensure};
use std::collections::BTreeSet;

fn register(s: &str) -> bool {
    matches!(
        s,
        "x0" | "x1" | "x9" | "x10" | "x11" | "x12" | "x13" | "x14" | "x15" | "xzr"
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

fn condition(s: &str) -> bool {
    matches!(
        s,
        "eq" | "ne"
            | "vs"
            | "vc"
            | "lt"
            | "le"
            | "gt"
            | "ge"
            | "hi"
            | "ls"
            | "lo"
            | "hs"
            | "mi"
            | "pl"
    )
}

fn label(s: &str) -> bool {
    s.len() <= 32 && s.starts_with('L') && s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
}

/// Own the ABI on every exit, including paths where x1 still holds the right operand.
fn return_status(line: &str) -> Option<u8> {
    match line {
        "ret" => Some(0),
        "ret_zero_divisor" => Some(1),
        "ret_overflow" => Some(2),
        _ => None,
    }
}

/// Preserve kernel registers and restore the frame before propagating helper errors.
fn call_helper(helper: &str, array: bool) -> String {
    let target = if array { "hush" } else { "hc_nested" };
    format!(
        "    stp x29, x30, [sp, #-96]!\n    mov x29, sp\n    stp x2, x3, [sp, #16]\n    stp x8, x9, [sp, #32]\n    stp x10, x11, [sp, #48]\n    stp x12, x13, [sp, #64]\n    stp x14, x15, [sp, #80]\n    bl _{target}_{helper}\n    ldp x14, x15, [sp, #80]\n    ldp x12, x13, [sp, #64]\n    ldp x10, x11, [sp, #48]\n    ldp x8, x9, [sp, #32]\n    ldp x2, x3, [sp, #16]\n    ldp x29, x30, [sp], #96\n    cbnz x1, L_hush_error\n"
    )
}

fn array_instruction(op: &str, args: &[&str]) -> Result<String> {
    Ok(match (op, args) {
        ("len", [dst]) if register(dst) => format!("    mov {dst}, x3\n"),
        ("load" | "store", [reg, index]) if register(reg) && register(index) => {
            let inst = if op == "load" { "ldr" } else { "str" };
            format!(
                "    cmp {index}, x3\n    b.hs L_hush_bounds\n    {inst} {reg}, [x2, {index}, lsl #3]\n"
            )
        }

        _ => bail!("invalid array instruction or undeclared helper: {op} {args:?}"),
    })
}

#[cfg(test)]
pub fn emit(name: &str, lines: &[String]) -> Result<String> {
    function(name, lines, None)
}

#[cfg(test)]
pub fn function(name: &str, lines: &[String], helper: Option<&str>) -> Result<String> {
    generate(name, lines, helper.is_some(), helper.as_slice())
}

/// Parse a closed instruction grammar. x8 bounds control flow without changing NZCV.
pub fn generate(name: &str, lines: &[String], array: bool, allowed: &[&str]) -> Result<String> {
    ensure!(
        super::identifier(name) && (1..=256).contains(&lines.len()),
        "bad symbol or function size"
    );
    let mut labels = BTreeSet::new();
    let mut targets = BTreeSet::new();
    let mut text = format!(".text\n.globl _hush_{name}\n.p2align 2\n_hush_{name}:\n");
    if !array {
        text += &format!("    mov x4, #65535\n.globl _hc_nested_{name}\n_hc_nested_{name}:\n");
    }
    text += "    mov x8, #65535\n";
    for r in 9..=15 {
        text += &format!("    mov x{r}, #0\n");
    }
    text += "    cmp xzr, xzr\n";
    if array {
        text += "    mov x2, x0\n    mov x3, x1\n    mov x0, #0\n    mov x1, #0\n";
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
            text += &format!("{l}:\n");
            continue;
        }
        if let Some(status) = return_status(line) {
            if status != 0 {
                text += "    mov x0, #0\n";
            }
            text += &format!("    mov x1, #{status}\n    ret\n");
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
                text += "    sub x4, x4, #1\n    cbz x4, L_hush_limit\n";
            }
            text += &call_helper(args[0], array);
            continue;
        }
        if array && matches!(op, "len" | "load" | "store") {
            text += &array_instruction(op, &args)?;
            continue;
        }
        let valid = match (op, args.as_slice()) {
            ("mov" | "movz" | "movk" | "cmp" | "cmn" | "tst", [a, b]) => register(a) && operand(b),
            ("neg" | "mvn" | "clz" | "rbit", [a, b]) => register(a) && register(b),
            (
                "add" | "adds" | "sub" | "subs" | "mul" | "smulh" | "sdiv" | "udiv" | "and" | "orr"
                | "eor" | "lsl" | "lsr" | "asr",
                [a, b, c],
            ) => register(a) && register(b) && operand(c),
            ("msub" | "madd", [a, b, c, d]) => [a, b, c, d].iter().all(|r| register(r)),
            ("csel", [a, b, c, d]) => register(a) && register(b) && register(c) && condition(d),
            ("cset", [a, b]) => register(a) && condition(b),
            ("cbz" | "cbnz", [a, l]) if register(a) && label(l) => {
                targets.insert(*l);
                true
            }
            (branch, [l])
                if (branch == "b" || branch.strip_prefix("b.").is_some_and(condition))
                    && label(l) =>
            {
                targets.insert(*l);
                true
            }
            _ => false,
        };
        ensure!(valid, "unsupported instruction: {line}");
        if op.starts_with('b') || matches!(op, "cbz" | "cbnz") {
            text += "    sub x8, x8, #1\n    cbz x8, L_hush_limit\n";
        }
        text += &format!("    {op} {}\n", args.join(", "));
    }
    ensure!(
        targets.is_subset(&labels) && !labels.contains("L_hush_limit"),
        "unknown or reserved local label"
    );
    ensure!(
        return_status(lines.last().unwrap().trim()).is_some(),
        "function must end in a return"
    );
    text += "L_hush_limit:\n    mov x0, #0\n    mov x1, #3\n    ret\n";
    if array || !allowed.is_empty() {
        text += "L_hush_bounds:\n    mov x0, #0\n    mov x1, #4\nL_hush_error:\n    ret\n";
    }
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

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
