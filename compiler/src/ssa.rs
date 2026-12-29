//! Pruned integer SSA overlay. A live block argument is a phi with one
//! incoming version per predecessor. The original slots remain the lowering
//! locations, so folding constants never requires parallel edge copies.
use crate::{
    flow::{Flow, slots, transfer},
    ir::{Inst::*, Value::*, *},
    optimize::fold,
};
use std::collections::VecDeque;
type Id = usize;
#[derive(Clone, Copy, PartialEq, Debug)]
enum Fact {
    Pending,
    Constant(u64),
    Unknown,
}
impl Fact {
    fn join(self, other: Self) -> Self {
        match (self, other) {
            (Self::Pending, x) | (x, Self::Pending) => x,
            (a, b) if a == b => a,
            _ => Self::Unknown,
        }
    }
}
enum Def {
    Opaque,
    Literal(u64),
    Phi(Vec<Id>),
    CopyOf(Id),
    BinaryOp(IntOp, Id, Id),
}
impl Def {
    fn inputs(&self) -> Vec<Id> {
        match self {
            Self::Phi(v) => v.clone(),
            Self::CopyOf(a) => vec![*a],
            Self::BinaryOp(_, a, b) => vec![*a, *b],
            _ => vec![],
        }
    }
    fn eval(&self, f: &[Fact]) -> Fact {
        use Fact::*;
        match self {
            Self::Opaque => Unknown,
            Self::Literal(n) => Constant(*n),
            Self::Phi(v) => v.iter().fold(Pending, |x, &id| x.join(f[id])),
            Self::CopyOf(a) => f[*a],
            Self::BinaryOp(op, a, b) => match (f[*a], f[*b]) {
                (Unknown, _) | (_, Unknown) => Unknown,
                (Constant(x), Constant(y)) => fold(*op, x, y).map_or(Unknown, Constant),
                _ => Pending,
            },
        }
    }
}
fn add(defs: &mut Vec<Def>, def: Def) -> Id {
    defs.push(def);
    defs.len() - 1
}
pub fn propagate(code: &mut [Inst]) {
    let flow = Flow::new(code);
    let entries: std::collections::HashSet<_> = code
        .iter()
        .filter_map(|i| {
            if let Call(label) = i {
                Some(label.as_str())
            } else {
                None
            }
        })
        .collect();
    let mut defs = vec![Def::Opaque, Def::Literal(0)];
    let mut phis = vec![];
    let mut exits = vec![];
    let mut results = vec![];
    for (b, block) in flow.blocks.iter().enumerate() {
        let mut current = [0; ZERO + 1];
        current[ZERO] = 1;
        let entry =
            matches!(&code[block.range.start],Label(label) if entries.contains(label.as_str()));
        if b != 0 && !entry && !block.preds.is_empty() {
            for slot in slots(block.input) {
                let id = add(&mut defs, Def::Phi(vec![]));
                phis.push((id, b, slot));
                current[slot] = id;
            }
        }
        for i in block.range.clone() {
            let op = &code[i];
            let operand = move |v, defs: &mut Vec<Def>| match v {
                Reg(s) => current[s],
                Imm(n) => add(defs, Def::Literal(n)),
            };
            for dst in slots(transfer(op).1) {
                let def = match *op {
                    Copy(_, v) => Def::CopyOf(operand(v, &mut defs)),
                    Binary(k, _, a, v) if !matches!(k, IntOp::AddFlags | IntOp::SubFlags) => {
                        Def::BinaryOp(k, current[a], operand(v, &mut defs))
                    }
                    _ => Def::Opaque,
                };
                let id = add(&mut defs, def);
                current[dst] = id;
                if !matches!(defs[id], Def::Opaque) {
                    results.push((i, dst, id));
                }
            }
        }
        exits.push(current);
    }
    for (id, b, s) in phis {
        defs[id] = Def::Phi(flow.blocks[b].preds.iter().map(|&p| exits[p][s]).collect());
    }
    let mut users = vec![vec![]; defs.len()];
    for (i, def) in defs.iter().enumerate() {
        for src in def.inputs() {
            users[src].push(i);
        }
    }
    let mut facts = vec![Fact::Pending; defs.len()];
    let mut queue: VecDeque<_> = (0..defs.len()).collect();
    while let Some(i) = queue.pop_front() {
        let next = defs[i].eval(&facts);
        if facts[i] != next {
            facts[i] = next;
            queue.extend(users[i].iter().copied());
        }
    }
    for (i, dst, id) in results {
        if let Fact::Constant(n) = facts[id] {
            code[i] = Copy(dst, Imm(n));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn phi_requires_agreement() {
        for n in [4, 7] {
            let mut code = [
                IfZero(0, "Lelse".into()),
                Copy(9, Imm(4)),
                Jump("Ljoin".into()),
                Label("Lelse".into()),
                Copy(9, Imm(n)),
                Label("Ljoin".into()),
                Binary(IntOp::Mul, 0, 9, Imm(2)),
            ];
            propagate(&mut code);
            assert_eq!(code[6] == Copy(0, Imm(8)), n == 4);
        }
    }
    #[test]
    fn loop_and_call_kill_unsafe_folds() {
        let mut code = [
            Copy(9, Imm(2)),
            Label("L".into()),
            Binary(IntOp::Sub, 9, 9, Imm(1)),
            IfNonzero(9, "L".into()),
            Copy(0, Imm(2)),
            Call("Lf".into()),
            Binary(IntOp::Mul, 0, 0, Imm(2)),
        ];
        propagate(&mut code);
        assert!(matches!(code[2], Binary(..)));
        assert!(matches!(code[6], Binary(..)));
    }
}
