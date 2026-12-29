//! The IR has a small fixed register file shared by all internal calls.
//! Keep a stable mapping through loops, recursion and error exits. Reserve
//! each allocated nonvolatile register's old spill slot for its ABI save.
use super::*;
use crate::optimize::{FLAGS, effects};

const PRESERVED: [&str; 5] = ["rbx", "r12", "r13", "r14", "r15"];
const VOLATILE: [&str; 4] = ["rdi", "rsi", "r8", "r9"];

#[derive(Default)]
pub(super) struct Allocation {
    pub regs: [Option<&'static str>; ZERO],
    pub save: String,
    pub restore: String,
}
impl Allocation {
    pub fn plan(code: &[Inst]) -> Self {
        let mut plan = Self::default();
        let mut counts = [0usize; ZERO];
        let mut private = matches!(code.first(), Some(Run(_)));
        for op in code {
            // Do not put live state in a caller-saved register across an ABI call.
            if matches!(op, CallHelper { .. } | Resize(..)) {
                private = false;
            }
            let (read, write) = effects(op);
            for mut mask in [read, write] {
                mask &= (1 << ZERO) - 1;
                while mask != 0 {
                    counts[mask.trailing_zeros() as usize] += 1;
                    mask &= mask - 1;
                }
            }
        }
        let mut slots: Vec<_> = (0..ZERO).filter(|&s| counts[s] != 0).collect();
        slots.sort_by_key(|&s| std::cmp::Reverse(counts[s]));
        let mut preserved = PRESERVED.into_iter();
        let mut volatile = VOLATILE.into_iter();
        for s in slots {
            // Incoming pointer arguments occupy the volatile registers until
            // Run initializes the runtime slots. Only temporaries may use them.
            if private
                && s < INPUT
                && let Some(reg) = volatile.next()
            {
                plan.regs[s] = Some(reg);
            } else if counts[s] > 2
                && let Some(reg) = preserved.next()
            {
                plan.regs[s] = Some(reg);
                writeln!(plan.save, "mov {},{reg}", spill(s)).unwrap();
                writeln!(plan.restore, "mov {reg},{}", spill(s)).unwrap();
            }
        }
        plan
    }
}

// Backwards dataflow for the condition value. A jump can carry a comparison
// into another block even if the next instruction replaces it.
pub(super) fn flag_saves(code: &[Inst]) -> Vec<bool> {
    use std::collections::HashMap;
    let labels: HashMap<_, _> = code
        .iter()
        .enumerate()
        .filter_map(|(i, op)| {
            if let Label(l) = op {
                Some((l, i))
            } else {
                None
            }
        })
        .collect();
    let mut live = vec![false; code.len() + 1];
    let mut save = vec![false; code.len()];
    loop {
        let mut changed = false;
        for (i, op) in code.iter().enumerate().rev() {
            let next = live[i + 1];
            let after = match op {
                Jump(l) => live[labels[l]],
                IfZero(_, l) | IfNonzero(_, l) | Branch(_, l) | CheckFinite(_, l) => {
                    next || live[labels[l]]
                }
                Return | Leave | Resume | Finish => false,
                _ => next,
            };
            let (uses, defs) = effects(op);
            let before = uses & FLAGS != 0 || (after && defs & FLAGS == 0);
            changed |= live[i] != before;
            live[i] = before;
            save[i] = after;
        }
        if !changed {
            break;
        }
    }
    for i in 0..code.len().saturating_sub(1) {
        if effects(&code[i + 1]).0 & FLAGS != 0 && !save[i + 1] {
            save[i] = false;
        }
    }
    save
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hot_slots_win_and_external_calls_reserve_volatile_registers() {
        let mut code = vec![Run(100)];
        for _ in 0..3 {
            for i in 0..12 {
                code.push(Copy(i, Imm(1)));
            }
        }
        code.push(Push(11));
        let private = Allocation::plan(&code);
        assert_eq!(private.regs.iter().flatten().count(), 9);
        assert!(private.regs[11].is_some());
        assert!(private.regs[10].is_none());
        code.push(Resize(1, 2));
        let external = Allocation::plan(&code);
        assert_eq!(external.regs.iter().flatten().count(), 5);
        assert!(
            external
                .regs
                .iter()
                .flatten()
                .all(|r| PRESERVED.contains(r))
        );
        assert_eq!(external.save.lines().count(), 5);
        assert_eq!(external.restore.lines().count(), 5);
    }

    #[test]
    fn flags_flow_through_branches_and_back_edges() {
        let code = [
            Label("Lloop".into()),
            Bool(1, Cond::Lt),
            Compare(0, Imm(7)),
            Branch(Cond::Eq, "Lexit".into()),
            Jump("Lloop".into()),
            Label("Lexit".into()),
            Return,
        ];
        assert!(flag_saves(&code)[2]);
        let simple = [Compare(0, Imm(7)), Bool(0, Cond::Eq), Return];
        assert!(!flag_saves(&simple)[0]);
    }
}
