//! Conservative integer optimizations. Treat every branch, label and call as
//! a boundary for value propagation. Traps, fuel and memory effects stay ordered.
use crate::ir::{Inst::*, Offset::*, Value::*, *};

pub type Mask = u32;
pub const FLAGS: Mask = 1 << 31;
fn bit(s: Slot) -> Mask {
    1 << s
}
fn value(v: Value) -> Mask {
    match v {
        Reg(s) => bit(s),
        Imm(_) => 0,
    }
}
fn offset(o: Offset) -> Mask {
    match o {
        Bytes(_) => 0,
        Index(i) => bit(i),
    }
}

// Integer and condition-state reads and definitions. Floating registers have
// their own register file and are never candidates for integer dead writes.
pub fn effects(inst: &Inst) -> (Mask, Mask) {
    match *inst {
        Copy(d, v) => (value(v), bit(d)),
        ReplaceLow16(d, _) => (bit(d), bit(d)),
        Unary(u, d, a) => (
            bit(a),
            bit(d) | if u == UnaryOp::NegFlags { FLAGS } else { 0 },
        ),
        Binary(i, d, a, b) => (
            bit(a) | value(b),
            bit(d)
                | if matches!(i, IntOp::AddFlags | IntOp::SubFlags) {
                    FLAGS
                } else {
                    0
                },
        ),
        MulAdd(d, a, b, c) | MulSub(d, a, b, c) => (bit(a) | bit(b) | bit(c), bit(d)),
        Compare(a, b) | CompareSum(a, b) | Test(a, b) => (bit(a) | value(b), FLAGS),
        CompareFloat(..) => (0, FLAGS),
        Select(d, a, b, _) => (bit(a) | bit(b) | FLAGS, bit(d)),
        Bool(d, _) => (FLAGS, bit(d)),
        Branch(..) => (FLAGS, 0),
        IfZero(a, _)
        | IfNonzero(a, _)
        | Push(a)
        | FromBits(_, a)
        | ToFloat(_, a)
        | CheckFinite(a, _) => (bit(a), 0),
        CheckDivision(a, b) | CheckProduct(a, b) => (bit(a) | bit(b), 0),
        Pop(d) | FloatBits(d, _) | ToInt(d, _) => (0, bit(d)),
        LocalLoad(d, _) => (bit(FRAME), bit(d)),
        LocalStore(a, _) => (bit(FRAME) | bit(a), 0),
        Load(d, b, o) => (bit(b) | offset(o), bit(d)),
        Store(a, b, o) => (bit(a) | bit(b) | offset(o), 0),
        StoreByte(a, b, i) => (bit(a) | bit(b) | bit(i), 0),
        Resize(n, _) => (bit(n) | bit(5), bit(6) | bit(7)),
        ForeignCall(ref f) => ((1 << f.params.len()) - 1, ((1 << INPUT) - 1) | FLAGS),
        CallHelper { .. } => (bit(0) | bit(1) | bit(4), bit(0) | bit(1) | bit(4)),
        Enter(_) | Leave => (bit(FRAME), bit(FRAME)),
        Return => (bit(0) | bit(1) | bit(4), 0),
        MemoryEntry(_) => (0, bit(INPUT) | bit(LENGTH)),
        ForeignLoad(_) => (bit(9), bit(0)),
        ForeignStore(_) => (bit(9) | bit(0), 0),
        Finish => (bit(0) | bit(1), 0),
        Call(_) | Resume | Scalar(_) | Run(_) | Array(_) | Label(_) | Jump(_) | Float(..)
        | Sqrt(..) => (0, 0),
    }
}

fn local(i: &Inst) -> bool {
    matches!(
        i,
        Copy(..)
            | ReplaceLow16(..)
            | Unary(..)
            | Binary(..)
            | MulAdd(..)
            | MulSub(..)
            | Compare(..)
            | CompareSum(..)
            | Test(..)
            | CompareFloat(..)
            | Select(..)
            | Bool(..)
            | FromBits(..)
            | FloatBits(..)
            | ToFloat(..)
            | ToInt(..)
            | Float(..)
            | Sqrt(..)
            | Load(..)
            | Store(..)
            | StoreByte(..)
            | LocalLoad(..)
            | LocalStore(..)
            | Push(_)
            | Pop(_)
    )
}

pub(crate) fn fold(op: IntOp, x: u64, y: u64) -> Option<u64> {
    use IntOp::*;
    Some(match op {
        Add => x.wrapping_add(y),
        Sub => x.wrapping_sub(y),
        Mul => x.wrapping_mul(y),
        And => x & y,
        Or => x | y,
        Xor => x ^ y,
        Shl => x.wrapping_shl(y as u32),
        Shr => x.wrapping_shr(y as u32),
        SignedShr => (x as i64).wrapping_shr(y as u32) as u64,
        // Preserve condition codes, overflow probes and division errors.
        _ => return None,
    })
}

pub fn optimize(code: &[Inst]) -> Code {
    let mut out = Code::with_capacity(code.len());
    let mut known = [None; ZERO + 1];
    for mut inst in code.iter().cloned() {
        if !local(&inst) {
            known.fill(None);
        }
        known[ZERO] = Some(0);
        let resolve = |v| match v {
            Reg(r) => known[r],
            Imm(n) => Some(n),
        };
        match inst {
            Copy(d, Reg(s)) if d == s => continue,
            Copy(d, v) => {
                if let Some(n) = resolve(v) {
                    inst = Copy(d, Imm(n));
                }
            }
            Binary(op, d, a, b) => {
                if let (Some(x), Some(y)) = (known[a], resolve(b))
                    && let Some(n) = fold(op, x, y)
                {
                    inst = Copy(d, Imm(n));
                } else if matches!(
                    (op, resolve(b)),
                    (IntOp::Add | IntOp::Sub | IntOp::Or | IntOp::Xor, Some(0))
                        | (IntOp::Mul, Some(1))
                ) {
                    if d == a {
                        continue;
                    }
                    inst = Copy(d, Reg(a));
                }
            }
            LocalLoad(d, n) if matches!(out.last(), Some(LocalStore(s, m)) if *s == d && *m == n) =>
            {
                continue;
            }
            Label(ref name) if matches!(out.last(), Some(Jump(to)) if to == name) => {
                out.pop();
            }
            _ => {}
        }
        let (_, writes) = effects(&inst);
        let defs = writes & !FLAGS;
        if defs != 0 {
            known[defs.trailing_zeros() as usize] = None;
        }
        if let Copy(d, Imm(n)) = inst {
            known[d] = Some(n);
        }
        out.push(inst);
    }
    // Replace short expression stack round trips with copies when the
    // destination is untouched throughout the intervening instructions.
    let mut stack = Vec::new();
    for i in 0..out.len() {
        match out[i] {
            Push(s) => stack.push((i, s)),
            Pop(d) => {
                if let Some((start, s)) = stack.pop()
                    && i - start <= 16
                    && out[start + 1..i].iter().all(|op| {
                        let (uses, defs) = effects(op);
                        (uses | defs) & bit(d) == 0
                    })
                {
                    out[start] = Copy(d, Reg(s));
                    out[i] = Copy(d, Reg(d));
                }
            }
            ref op if !local(op) => stack.clear(),
            _ => {}
        }
    }
    let mut live = Mask::MAX;
    out.reverse();
    out.retain(|op| {
        if !local(op) {
            live = Mask::MAX;
            return true;
        }
        if matches!(op, Copy(d, Reg(s)) if d == s) {
            return false;
        }
        let (uses, defs) = effects(op);
        if matches!(
            op,
            Copy(..) | Binary(..) | Unary(..) | MulAdd(..) | MulSub(..) | Bool(..) | Select(..)
        ) && defs & live == 0
            && defs & FLAGS == 0
        {
            return false;
        }
        live = (live & !defs) | uses;
        true
    });
    out.reverse();
    crate::ssa::propagate(&mut out);
    fuse_products(&mut out);
    out
}

/// Combine adjacent wrapping integer operations only when the consumer
/// overwrites the product and its other operand still holds its old value.
/// Checked math, flags, memory effects and floating-point rounding stay intact.
fn fuse_products(code: &mut Code) {
    let mut write = 0;
    for read in 0..code.len() {
        if write > 0
            && let Binary(IntOp::Mul, tmp, a, Reg(b)) = code[write - 1]
            && let Binary(op, dst, lhs, Reg(rhs)) = code[read]
            && dst == tmp
            && tmp != ZERO
            && lhs != rhs
        {
            let fused = match op {
                IntOp::Add if lhs == tmp => Some(MulAdd(dst, a, b, rhs)),
                IntOp::Add if rhs == tmp => Some(MulAdd(dst, a, b, lhs)),
                IntOp::Sub if rhs == tmp => Some(MulSub(dst, a, b, lhs)),
                _ => None,
            };
            if let Some(inst) = fused {
                code[write - 1] = inst;
                continue;
            }
        }
        code.swap(write, read);
        write += 1;
    }
    code.truncate(write);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fused_products_preserve_registers_and_wrapping_arithmetic() {
        use crate::target::Target;
        let product = Binary(IntOp::Mul, 0, 1, Reg(2));
        for (op, l, r, expected) in [
            (IntOp::Add, 0, 3, MulAdd(0, 1, 2, 3)),
            (IntOp::Add, 3, 0, MulAdd(0, 1, 2, 3)),
            (IntOp::Sub, 3, 0, MulSub(0, 1, 2, 3)),
        ] {
            let code = optimize(&[product.clone(), Binary(op, 0, l, Reg(r))]);
            assert_eq!(code, [expected]);
            let name = if op == IntOp::Add { "madd" } else { "msub" };
            assert!(Target::Arm64.lower(&code).unwrap().contains(name));
            assert!(Target::X86_64.lower(&code).unwrap().contains("imul"));
        }
        for next in [
            Binary(IntOp::Add, 0, 0, Reg(0)),
            Binary(IntOp::Add, 1, 0, Reg(3)),
            Binary(IntOp::Sub, 0, 0, Reg(3)),
            Binary(IntOp::AddFlags, 0, 0, Reg(3)),
            Binary(IntOp::SubFlags, 0, 3, Reg(0)),
        ] {
            let code = [product.clone(), next];
            assert_eq!(optimize(&code), code);
        }
    }

    #[test]
    fn differential_product_aliases() {
        fn run(code: &[Inst], mut s: [u64; 3]) -> [u64; 3] {
            for inst in code {
                match *inst {
                    Binary(op, d, a, Reg(b)) => s[d] = fold(op, s[a], s[b]).unwrap(),
                    MulAdd(d, a, b, c) => s[d] = s[c].wrapping_add(s[a].wrapping_mul(s[b])),
                    MulSub(d, a, b, c) => s[d] = s[c].wrapping_sub(s[a].wrapping_mul(s[b])),
                    _ => panic!("unexpected operation"),
                }
            }
            s
        }
        let inputs = [
            [0, 1, u64::MAX],
            [u64::MAX, 2, 17],
            [1 << 63, 1 << 32, 3],
            [42, 99, 701],
        ];
        for n in 0..3usize.pow(6) {
            let [d, a, b, t, l, r] = std::array::from_fn(|i| n / 3usize.pow(i as u32) % 3);
            for op in [IntOp::Add, IntOp::Sub] {
                let code = [Binary(IntOp::Mul, d, a, Reg(b)), Binary(op, t, l, Reg(r))];
                let mut fused = code.to_vec();
                fuse_products(&mut fused);
                for s in inputs {
                    assert_eq!(run(&code, s), run(&fused, s), "{code:?} {s:?}");
                }
            }
        }
    }

    #[test]
    fn folds_wrapping_math_but_preserves_checked_operations() {
        let code = [
            Copy(0, Imm(7)),
            Copy(0, Imm(u64::MAX)),
            Binary(IntOp::Add, 0, 0, Imm(2)),
            Binary(IntOp::Mul, 0, 0, Imm(1)),
            Binary(IntOp::AddFlags, 1, 0, Imm(i64::MAX as u64)),
            Branch(Cond::Overflow, "Loverflow".into()),
        ];
        assert_eq!(
            optimize(&code),
            [Copy(0, Imm(1)), code[4].clone(), code[5].clone()]
        );
    }

    #[test]
    fn single_predecessor_propagates_but_calls_and_loads_kill_values() {
        let single = [
            Copy(0, Imm(1)),
            Label("Lnext".into()),
            Binary(IntOp::Add, 0, 0, Imm(2)),
        ];
        assert_eq!(optimize(&single).last(), Some(&Copy(0, Imm(3))));
        for boundary in [Call("Lother".into()), Load(0, 1, Bytes(8)), Pop(0)] {
            let code = [Copy(0, Imm(1)), boundary, Binary(IntOp::Add, 0, 0, Imm(2))];
            assert_eq!(optimize(&code).last(), code.last());
        }
    }

    #[test]
    fn stack_forwarding_respects_intervening_reads_and_writes() {
        let seq = [Push(0), Copy(0, Imm(1)), Pop(9)];
        assert_eq!(optimize(&seq), [Copy(9, Reg(0)), Copy(0, Imm(1))]);
        for barrier in [
            LocalStore(9, 8),
            LocalLoad(9, 8),
            Call("Lf".into()),
            Label("L".into()),
        ] {
            let code = [Push(0), barrier, Pop(9)];
            assert_eq!(optimize(&code), code);
        }
    }
}
