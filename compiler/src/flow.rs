//! Basic blocks and backward liveness for integer slots and condition codes.
//! Each internal call has an opaque return edge. Its callee is a separate
//! entry, including for recursion. Never infer a return value from a caller.
use crate::{
    ir::{Inst::*, *},
    optimize::{Mask, effects},
};
use std::{
    collections::{HashMap, VecDeque},
    ops::Range,
};

pub struct Block {
    pub range: Range<usize>,
    pub preds: Vec<usize>,
    successors: Vec<usize>,
    pub input: Mask,
}
pub struct Flow {
    pub blocks: Vec<Block>,
    pub after: Vec<Mask>,
}

fn edge(inst: &Inst) -> Option<&str> {
    match inst {
        Jump(l) | IfZero(_, l) | IfNonzero(_, l) | Branch(_, l) | CheckFinite(_, l) => Some(l),
        CheckDivision(..) | CheckProduct(..) => Some("Loverflow"),
        Resize(..) => Some("L_hush_allocation"),
        _ => None,
    }
}
fn exit(inst: &Inst) -> bool {
    matches!(inst, Jump(_) | Return | Finish | Leave | Resume)
}
pub fn slots(mut mask: Mask) -> impl Iterator<Item = Slot> {
    mask &= (1 << ZERO) - 1;
    std::iter::from_fn(move || {
        if mask == 0 {
            return None;
        }
        let r = mask.trailing_zeros() as usize;
        mask &= mask - 1;
        Some(r)
    })
}
pub fn transfer(op: &Inst) -> (Mask, Mask) {
    match op {
        Call(_) => (0xff, (1 << ZERO) - 1),
        Leave | Resume => (7, 0),
        _ => effects(op),
    }
}
impl Flow {
    pub fn new(code: &[Inst]) -> Self {
        let mut blocks = Vec::new();
        let mut labels = HashMap::new();
        let mut start = 0;
        for (i, op) in code.iter().enumerate() {
            if let Label(l) = op {
                labels.insert(l.as_str(), blocks.len());
            }
            if exit(op) || edge(op).is_some() || matches!(code.get(i + 1), None | Some(Label(_))) {
                blocks.push(Block {
                    range: start..i + 1,
                    preds: vec![],
                    successors: vec![],
                    input: 0,
                });
                start = i + 1;
            }
        }
        for b in 0..blocks.len() {
            let last = &code[blocks[b].range.end - 1];
            if !exit(last) && b + 1 < blocks.len() {
                blocks[b].successors.push(b + 1);
            }
            if let Some(l) = edge(last)
                && let Some(&to) = labels.get(l)
                && !blocks[b].successors.contains(&to)
            {
                blocks[b].successors.push(to);
            }
            for to in blocks[b].successors.clone() {
                blocks[to].preds.push(b);
            }
        }
        let mut after = vec![0; code.len()];
        let mut queue: VecDeque<_> = (0..blocks.len()).rev().collect();
        while let Some(b) = queue.pop_front() {
            let mut live = blocks[b]
                .successors
                .iter()
                .fold(0, |m, &s| m | blocks[s].input);
            for i in blocks[b].range.clone().rev() {
                after[i] = live;
                let (uses, defs) = transfer(&code[i]);
                live = uses | (live & !defs);
            }
            if live != blocks[b].input {
                blocks[b].input = live;
                queue.extend(blocks[b].preds.iter().copied());
            }
        }
        Self { blocks, after }
    }
}
