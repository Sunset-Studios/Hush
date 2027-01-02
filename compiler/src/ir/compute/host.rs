//! Numeric register program shared by native, Vulkan and WebGPU CPU replays.
//! Each block starts with a header: 0 species, 1 body, 2 pair, 3 graph.
//! Instructions use [opcode, destination, lhs, rhs]. Inputs 0..13 match
//! force_inputs. Graph loads bind consecutive registers, stores use three
//! source registers. The transport contains no executable text or addresses.
use super::*;
use crate::ir::gpu::{Instruction as I, Pass, Value};
use std::collections::BTreeMap;

#[derive(Default)]
struct Block {
    code: Vec<[u32; 4]>,
    next: u32,
}
impl Block {
    fn new(header: [u32; 4]) -> Self {
        Self {
            code: vec![header],
            next: 13,
        }
    }
    fn emit(&mut self, op: u32, a: u32, b: u32) -> u32 {
        let dest = self.next;
        self.next += if op == 10 { 2 } else { 1 };
        self.code.push([op, dest, a, b]);
        dest
    }
    fn read(&mut self, v: Scalar, regs: &[u32]) -> Option<u32> {
        Some(match v {
            Scalar::Reg(i) => *regs.get(i as usize)?,
            Scalar::Constant(x) => self.emit(0, x.to_bits(), 0),
        })
    }
    fn value(&mut self, v: &Value, regs: &BTreeMap<&str, u32>) -> Option<u32> {
        Some(match v {
            Value::Register(k) => *regs.get(k.as_str())?,
            Value::Number(x) => self.emit(0, x.to_bits(), 0),
        })
    }
}
impl ParticlePipeline {
    pub fn host_lowering(&self) -> Option<Vec<Vec<[u32; 4]>>> {
        if self.collections.is_empty() && self.graph.is_none() {
            return None;
        }
        let mut blocks = vec![vec![[0, self.partition.cell_pixels, 0, 0]]];
        let mut end = 0;
        for s in &self.collections {
            end += s.count;
            blocks[0].push([
                end,
                s.mass.to_bits(),
                s.end_mass.unwrap_or(s.mass).to_bits(),
                0,
            ]);
        }
        let species = |name: &str| {
            if name == "*" {
                Some(0)
            } else {
                self.collections
                    .iter()
                    .position(|s| s.name == name)
                    .map(|x| x as u32 + 1)
            }
        };
        for k in &self.kernels {
            let pair = k.from.is_some();
            let mut block = Block::new([
                if pair { 2 } else { 1 },
                species(&k.on)?,
                species(k.from.as_deref().unwrap_or("*"))?,
                0,
            ]);
            let mut regs = (0..force_inputs(pair).len() as u32).collect::<Vec<_>>();
            for &(op, a, b) in &k.instructions {
                let op = match op {
                    Op::Add => 1,
                    Op::Sub => 2,
                    Op::Mul => 3,
                    Op::Min => 4,
                    Op::Max => 5,
                    Op::Fract => 6,
                    Op::Sqrt => 7,
                    Op::Sin | Op::Cos => return None,
                };
                let a = block.read(a, &regs)?;
                let b = block.read(b, &regs)?;
                regs.push(block.emit(op, a, b));
            }
            let x = block.read(k.force[0], &regs)?;
            let y = block.read(k.force[1], &regs)?;
            block.code.push([8, 0, x, y]);
            blocks.push(block.code);
        }
        if let Some(graph) = &self.graph {
            if graph.maintenance.is_some() || !graph.functions.is_empty() {
                return None;
            }
            let mut streams = BTreeMap::from([("positions", 0u32), ("velocities", 1)]);
            for (slot, pass) in graph.passes.iter().enumerate() {
                let Pass::Kernel { name, steps } = pass else {
                    return None;
                };
                let block = kernel(steps, &streams, false)?;
                blocks.push(block.code);
                streams.insert(name, slot as u32 + 2);
            }
        }
        Some(blocks)
    }
}

fn kernel(steps: &[I], streams: &BTreeMap<&str, u32>, mixed: bool) -> Option<Block> {
    let mut regs = force_inputs(false)
        .iter()
        .enumerate()
        .map(|(i, k)| (*k, i as u32))
        .collect::<BTreeMap<_, _>>();
    let mut block = Block::new([3, 0, 0, 0]);
    for step in steps {
        match step {
            I::Add(k, x, y) | I::Sub(k, x, y) | I::Mul(k, x, y) => {
                let a = block.value(x, &regs)?;
                let b = block.value(y, &regs)?;
                let op = match step {
                    I::Add(..) => 1,
                    I::Sub(..) => 2,
                    _ => 3,
                };
                regs.insert(k, block.emit(op, a, b));
            }
            I::Load(x, y, source, index) => {
                let addr = block.value(index, &regs)?;
                let dest = block.emit(10, *streams.get(source.as_str())?, addr);
                regs.insert(x, dest);
                regs.insert(y, dest + 1);
            }
            I::Store(index, x, y) | I::AtomicAdd(index, x, y) => {
                let atomic = matches!(step, I::AtomicAdd(..));
                if atomic && !mixed {
                    return None;
                }
                let addr = block.value(index, &regs)?;
                let a = block.value(x, &regs)?;
                let b = block.value(y, &regs)?;
                if atomic {
                    block.code[0][0] = 4;
                }
                block.code.push([if atomic { 12 } else { 11 }, addr, a, b]);
            }
            _ => return None,
        }
    }
    if block.next > 256 {
        return None;
    }

    Some(block)
}

// pass_program starts with mass ranges. Each subsequent block is aligned
// with its IR pass, including empty GPU-only blocks. A nonempty header is
// [kind, dependency mask including self, depth or capacity, input slot].
// Kinds 1,2,5,7 build the spatial index; 3,4 write vectors or atomic
// sums; 6 produces a new persistent heap bank.
// Kinds 8 and 9 consume a GPU queue and spatial tree respectively.
// Word 1 retains the cheap producer-closed plan. A scheduler may select
// an individual pass instead and import its dependencies at a fence.
impl ParticlePipeline {
    pub fn pass_lowering(&self) -> Option<Vec<Vec<[u32; 4]>>> {
        let g = self.graph.as_ref()?;
        if g.passes.len() > 12 {
            return None;
        }
        let mut header = vec![[0, 0, 0, 0]];
        let mut end = 0u32;
        for s in &self.collections {
            end = end.checked_add(s.count)?;
            header.push([
                end,
                s.mass.to_bits(),
                s.end_mass.unwrap_or(s.mass).to_bits(),
                0,
            ]);
        }
        let mut out = vec![header];
        let mut streams = BTreeMap::from([("positions", 0u32), ("velocities", 1)]);
        let mut tree = BTreeMap::<&str, (u32, u32, u32)>::new();
        for (i, p) in g.passes.iter().enumerate() {
            let find = |key: &str| {
                g.passes[..i]
                    .iter()
                    .position(|p| p.name() == key)
                    .map(|v| v as u32)
            };
            let mut mask = 1u32 << i;
            let code = (|| -> Option<Vec<[u32; 4]>> {
                match p {
                    Pass::Histogram { name, depth } => {
                        tree.insert(name, (1, *depth, mask));
                        Some(vec![[1, mask, *depth, 0]])
                    }
                    Pass::Scan { name, input } | Pass::Scatter { name, input } => {
                        let (kind, depth, deps) = *tree.get(input.as_str())?;
                        let op = if matches!(p, Pass::Scan { .. }) { 2 } else { 5 };
                        if kind != if op == 2 { 1 } else { 2 } {
                            return None;
                        }
                        mask |= deps;
                        tree.insert(name, (op, depth, mask));
                        Some(vec![[op, mask, depth, deps.ilog2()]])
                    }
                    Pass::BuildTree { input, split, .. } => {
                        let (5, depth, deps) = *tree.get(input.as_str())? else {
                            return None;
                        };
                        let offsets = out[deps.ilog2() as usize + 1][0][3];
                        let mut b = Block::new([7, mask | deps, depth, offsets]);
                        let result = b.postfix(split)?;
                        b.code.push([14, result, 0, 0]);
                        Some(b.code)
                    }
                    Pass::Kernel { name, steps } => {
                        let mut b = kernel(steps, &streams, true)?;
                        for &[op, _, src, _] in &b.code {
                            if op == 10 && src >= 2 {
                                mask |= out[src as usize - 1][0][1];
                            }
                        }
                        b.code[0][1] = mask;
                        streams.insert(name, i as u32 + 2);
                        Some(b.code)
                    }
                    Pass::Iterate {
                        input,
                        heap,
                        base,
                        rounds,
                        enqueue,
                        seed,
                        keep,
                        update,
                        output,
                        name,
                    } => {
                        use crate::ir::gpu::Enqueue;
                        let h = find(heap)?;
                        let e = find(input)?;
                        let base = match base {
                            Some(s) => find(s)? + 1,
                            None => 0,
                        };
                        let policy = match enqueue {
                            Enqueue::SelfOnly => 1,
                            Enqueue::Neighbors => 2,
                            Enqueue::Both => 3,
                        };
                        let Pass::Heap { capacity, .. } = &g.passes[h as usize] else {
                            return None;
                        };
                        let cap = capacity.unwrap_or(self.buffers.position_velocity.elements);
                        let mut b = Block::new([8, mask, h, e]);
                        b.code.push([*rounds, policy, base, cap]);
                        b.next = 32;
                        for expr in [seed, &update[0], &update[1], keep, &output[0], &output[1]] {
                            let reg = if expr.is_empty() {
                                b.emit(0, 1f32.to_bits(), 0)
                            } else {
                                b.postfix(expr)?
                            };
                            b.code.push([14, reg, 0, 0]);
                        }
                        if b.next > 256 {
                            return None;
                        }
                        streams.insert(name, i as u32 + 2);
                        Some(b.code)
                    }
                    Pass::Traverse {
                        name,
                        input,
                        accept,
                        prune,
                        softening,
                        force,
                        ..
                    } => {
                        let agg = find(input)?;
                        let Pass::Aggregate {
                            input,
                            weight,
                            value,
                            ..
                        } = &g.passes[agg as usize]
                        else {
                            return None;
                        };
                        let top = find(input)?;
                        let Pass::BuildTree { input, .. } = &g.passes[top as usize] else {
                            return None;
                        };
                        let order = find(input)?;
                        let [_, _, depth, offset] = *out[order as usize + 1].first()?;
                        let mut b = Block::new([9, mask, agg, top]);
                        b.code.push([order, offset, depth, softening.to_bits()]);
                        b.next = 32;
                        for expr in [weight, value, prune, accept, &force[0], &force[1]] {
                            let reg = if expr.is_empty() {
                                b.emit(0, 0, 0)
                            } else {
                                b.postfix(expr)?
                            };
                            b.code.push([14, reg, 0, 0]);
                        }
                        if b.next > 256 {
                            return None;
                        }
                        streams.insert(name, i as u32 + 2);
                        Some(b.code)
                    }
                    Pass::Heap {
                        live,
                        capacity,
                        update,
                        ..
                    } => {
                        let mut b = Block::new([
                            6,
                            mask,
                            capacity.unwrap_or(self.buffers.position_velocity.elements),
                            0,
                        ]);
                        let enabled = if live.is_empty() {
                            b.emit(0, 1f32.to_bits(), 0)
                        } else {
                            b.postfix(live)?
                        };
                        let x = b.postfix(&update[0])?;
                        let y = b.postfix(&update[1])?;
                        if b.next > 256 {
                            return None;
                        }
                        b.code.push([13, enabled, x, y]);
                        Some(b.code)
                    }
                    _ => None,
                }
            })();
            out.push(code.unwrap_or_default());
        }
        out.iter().skip(1).any(|b| !b.is_empty()).then_some(out)
    }
}
impl Block {
    fn postfix(&mut self, tokens: &[Value]) -> Option<u32> {
        let mut st = vec![];
        for v in tokens {
            let r = match v {
                Value::Number(x) => self.emit(0, x.to_bits(), 0),
                Value::Register(k) => {
                    if let Some(i) = [
                        "x",
                        "y",
                        "vx",
                        "vy",
                        "mass",
                        "time",
                        "index",
                        "hx",
                        "hy",
                        "age",
                        "population",
                        "level",
                        "size2",
                        "degree",
                        "u",
                        "v",
                        "sx",
                        "sy",
                        "weights",
                        "round",
                        "nx",
                        "ny",
                        "dx",
                        "dy",
                        "distance2",
                        "weight",
                        "scalar",
                        "gx",
                        "gy",
                    ]
                    .iter()
                    .position(|&x| x == k)
                    {
                        i as u32
                    } else {
                        let op = match k.as_str() {
                            "add" => 1,
                            "sub" => 2,
                            "mul" => 3,
                            "lt" => 4,
                            "gt" => 5,
                            "and" => 6,
                            "or" => 7,
                            _ => return None,
                        };
                        let b = st.pop()?;
                        let a = st.pop()?;
                        self.emit(op, a, b)
                    }
                }
            };
            st.push(r)
        }
        if st.len() == 1 { st.pop() } else { None }
    }
}
