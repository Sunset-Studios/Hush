//! The IR has a small fixed register file shared by all internal calls.
//! Keep a stable mapping through loops, recursion and error exits. Reserve
//! each allocated nonvolatile register's old spill slot for its ABI save.
use super::*;
use crate::{
    flow::{Flow, slots as members},
    optimize::{FLAGS, effects},
};

const PRESERVED: [&str; 5] = ["rbx", "r12", "r13", "r14", "r15"];
const VOLATILE: [&str; 4] = ["rdi", "rsi", "r8", "r9"];

#[derive(Default)]
pub(super) struct Allocation {
    pub regs: [Option<&'static str>; ZERO],
    pub save: String,
    pub restore: String,
}
impl Allocation {
    // Separately compiled functions must agree on the locations of live
    // slots. Only the public entry saves/restores the host registers.
    pub fn typed() -> Self {
        let mut plan = Self::default();
        for (s, reg) in [0, 9, 10, 1].into_iter().zip(VOLATILE) {
            plan.regs[s] = Some(reg);
        }
        for (s, reg) in [FRAME, FUEL, DEPTH, STATS, ARENA]
            .into_iter()
            .zip(PRESERVED)
        {
            plan.regs[s] = Some(reg);
            writeln!(plan.save, "mov {},{reg}", spill(s)).unwrap();
            writeln!(plan.restore, "mov {reg},{}", spill(s)).unwrap();
        }
        plan
    }
    pub fn plan(code: &[Inst]) -> Self {
        let mut plan = Self::default();
        // Leave ABI and runtime slots dedicated. Color scratch slots 9..15
        // using liveness across all blocks, including loop back edges.
        let mut conflicts = [0u32; ZERO];
        let flow = Flow::new(code);
        let mut counts = [0usize; ZERO];
        let mut private = matches!(code.first(), Some(Run(_)));
        for (i, op) in code.iter().enumerate() {
            // Do not put live state in a caller-saved register across an ABI call.
            if matches!(op, CallHelper { .. } | ForeignCall(_) | Resize(..)) {
                private = false;
            }
            let (read, write) = effects(op);
            let simultaneous = flow.after[i] | read | write;
            for s in members(simultaneous) {
                conflicts[s] |= simultaneous;
            }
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
            if (9..INPUT).contains(&s)
                && let Some(reg) = (9..INPUT).filter_map(|r| plan.regs[r]).find(|&reg| {
                    (9..INPUT).all(|other| {
                        plan.regs[other] != Some(reg) || conflicts[s] & (1 << other) == 0
                    })
                })
            {
                plan.regs[s] = Some(reg);
                continue;
            }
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
    let mut save: Vec<_> = Flow::new(code)
        .after
        .iter()
        .map(|m| m & FLAGS != 0)
        .collect();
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
        code.extend((0..12).map(Push));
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
    fn scratch_register_reuse_requires_disjoint_lifetimes() {
        let disjoint = [
            Run(100),
            Copy(9, Imm(2)),
            Push(9),
            Copy(10, Imm(3)),
            Push(10),
        ];
        let p = Allocation::plan(&disjoint);
        assert!(p.regs[9].is_some());
        assert_eq!(p.regs[9], p.regs[10]);
        let overlapping = [
            Run(100),
            Copy(9, Imm(2)),
            Label("L".into()),
            Push(9),
            Copy(10, Imm(3)),
            IfZero(10, "L".into()),
        ];
        let p = Allocation::plan(&overlapping);
        assert_ne!(p.regs[9], p.regs[10]);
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
