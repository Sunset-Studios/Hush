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

/// Parse a closed instruction grammar. x8 bounds control flow without changing NZCV.
pub fn emit(name: &str, lines: &[String]) -> Result<String> {
    ensure!(
        super::identifier(name) && (1..=256).contains(&lines.len()),
        "bad symbol or function size"
    );
    let mut labels = BTreeSet::new();
    let mut targets = BTreeSet::new();
    let mut text =
        format!(".text\n.globl _hush_{name}\n.p2align 2\n_hush_{name}:\n    mov x8, #65535\n");
    for r in 9..=15 {
        text += &format!("    mov x{r}, #0\n");
    }
    text += "    cmp xzr, xzr\n";
    for raw in lines {
        let line = raw.trim();
        ensure!(
            line.len() <= 128 && line.bytes().all(|b| b.is_ascii_graphic() || b == b' '),
            "invalid instruction characters"
        );
        if let Some(l) = line.strip_suffix(':') {
            ensure!(
                label(l) && labels.insert(l),
                "invalid or repeated label {l}"
            );
            text += &format!("{l}:\n");
            continue;
        }
        if line == "ret" {
            text += "    ret\n";
            continue;
        }
        let Some((op, rest)) = line.split_once(' ') else {
            bail!("invalid instruction: {line}")
        };
        let args = rest.split(',').map(str::trim).collect::<Vec<_>>();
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
        lines.last().unwrap().trim() == "ret",
        "function must end in ret"
    );
    text += "L_hush_limit:\n    mov x0, #0\n    mov x1, #3\n    ret\n";
    Ok(text)
}

#[cfg(test)]
mod tests {
    use super::*;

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
                emit("test", &[line.into(), "ret".into()]).is_err(),
                "{line}"
            );
        }
        assert!(emit("bad\nname", &["ret".into()]).is_err());
        assert!(
            emit("test", &["Lloop:".into(), "b Lloop".into(), "ret".into()])
                .unwrap()
                .contains("cbz x8, L_hush_limit")
        );
    }
}
