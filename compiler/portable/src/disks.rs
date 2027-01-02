// Shared by the generated native application and the Vulkan worker.
// Block format is defined in ir/compute/host.rs.
type Block = Vec<[u32; 4]>;
struct Program {
    mass: Vec<f32>,
    group: Vec<u32>,
    velocity: Vec<[f32; 2]>,
    body: Vec<Block>,
    pair: Vec<Block>,
    graph: Vec<Block>,
    buffers: Vec<Vec<[f32; 2]>>,
    claimed: Vec<bool>,
}
fn address(x: f32, n: usize) -> Result<usize, &'static str> {
    if x >= 0. && x < n as f32 && x.fract() == 0. {
        Ok(x as usize)
    } else {
        Err("invalid CPU graph address")
    }
}
fn inputs(reg: &mut [f32; 256], p: [f32; 4], i: usize, mass: f32, time: f32) {
    reg[..7].copy_from_slice(&[p[0], p[1], p[2] * 60., p[3] * 60., mass, time, i as f32]);
}
fn arithmetic(r: &mut [f32; 256], op: u32, d: usize, a: u32, b: u32) {
    r[d] = if op == 0 {
        f32::from_bits(a)
    } else {
        let (x, y) = (r[a as usize], r[b as usize]);
        match op {
            1 => x + y,
            2 => x - y,
            3 => x * y,
            4 => x.min(y),
            5 => x.max(y),
            6 => x - x.floor(),
            7 => x.max(0.).sqrt(),
            _ => unreachable!(),
        }
    };
}
fn force(blocks: &[Block], r: &mut [f32; 256], g: u32, h: u32) -> [f32; 2] {
    let mut sum = [0.; 2];
    for block in blocks {
        let [_, on, from, _] = block[0];
        if (on != 0 && on != g) || (from != 0 && from != h) {
            continue;
        }
        for &[op, d, a, b] in &block[1..] {
            if op == 8 {
                sum[0] += r[a as usize];
                sum[1] += r[b as usize];
            } else {
                arithmetic(r, op, d as usize, a, b);
            }
        }
    }
    sum
}
impl Program {
    fn run(&mut self, src: &[[f32; 4]], time: f32) -> Result<(), &'static str> {
        let mut r = [0.; 256];
        for (slot, pass) in self.graph.iter().enumerate() {
            let (prior, out) = self.buffers.split_at_mut(slot);
            let dst = &mut out[0];
            dst.fill([0.; 2]);
            self.claimed.fill(false);
            for (i, &p) in src.iter().enumerate() {
                inputs(&mut r, p, i, self.mass[i], time);
                for &[op, d, a, b] in &pass[1..] {
                    let d = d as usize;
                    match op {
                        10 => {
                            let j = address(r[b as usize], src.len())?;
                            let xy = match a {
                                0 => [src[j][0], src[j][1]],
                                1 => [src[j][2] * 60., src[j][3] * 60.],
                                _ => prior[a as usize - 2][j],
                            };
                            r[d..d + 2].copy_from_slice(&xy);
                        }
                        11 => {
                            let j = address(r[d], src.len())?;
                            let xy = [r[a as usize], r[b as usize]];
                            if std::mem::replace(&mut self.claimed[j], true)
                                || !xy.iter().all(|x| x.is_finite())
                            {
                                return Err("invalid or conflicting CPU graph store");
                            }
                            dst[j] = xy;
                        }
                        _ => arithmetic(&mut r, op, d, a, b),
                    }
                }
            }
        }
        Ok(())
    }
}
pub struct Disks<const FUSED: bool> {
    program: Option<Program>,
    cell: f32,
    pub interactions: u32,
    heads: Vec<usize>,
    links: Vec<usize>,
    mates: Vec<usize>,
    pitch: usize,
    high: [f32; 2],
    radius: f32,
    restitution: f32,
}

impl<const FUSED: bool> Disks<FUSED> {
    // Apple Metal contracts these operations. Portable shaders explicitly
    // round products to a binary32 value before the sum.
    fn madd(a: f32, b: f32, c: f32) -> f32 {
        if FUSED {
            a.mul_add(b, c)
        } else {
            a * b + c
        }
    }
    pub fn new(n: usize, width: u32, height: u32, r: f32, e: f32) -> Self {
        assert!((1.0..=4.0).contains(&r) && r.fract() == 0. && (0.0..=1.0).contains(&e));
        let diameter = 2 * r as u32;
        let pitch = width.div_ceil(diameter) as usize + 2;
        Self {
            program: None,
            cell: diameter as f32,
            interactions: 0,
            heads: vec![n; pitch * (height.div_ceil(diameter) as usize + 2)],
            links: vec![n; n],
            mates: vec![n; n],
            pitch,
            high: [width as f32 - r, height as f32 - r],
            radius: r,
            restitution: e,
        }
    }

    pub fn configure(mut self, blocks: &[&[[u32; 4]]]) -> Self {
        if blocks.is_empty() {
            return self;
        }
        let n = self.links.len();
        let mut p = Program {
            mass: vec![1.; n],
            group: vec![0; n],
            velocity: vec![[0.; 2]; n],
            body: vec![],
            pair: vec![],
            graph: vec![],
            buffers: vec![],
            claimed: vec![false; n],
        };
        let mut start = 0;
        for (k, &[end, m0, m1, _]) in blocks[0][1..].iter().enumerate() {
            let end = end as usize;
            let a = f32::from_bits(m0);
            let b = f32::from_bits(m1);
            for i in start..end {
                let t = (i - start) as f32 / (end - start - 1).max(1) as f32;
                p.mass[i] = Self::madd(b - a, t, a);
                p.group[i] = k as u32 + 1;
            }
            start = end;
        }
        for block in &blocks[1..] {
            match block[0][0] {
                1 => p.body.push(block.to_vec()),
                2 => p.pair.push(block.to_vec()),
                3 => {
                    p.graph.push(block.to_vec());
                    p.buffers.push(vec![[0.; 2]; n]);
                }
                _ => unreachable!(),
            }
        }
        if !p.pair.is_empty() {
            let cell = blocks[0][0][1];
            self.cell = cell as f32;
            self.pitch = ((self.high[0] + self.radius) as u32).div_ceil(cell) as usize + 2;
            self.heads.resize(
                self.pitch * (((self.high[1] + self.radius) as u32).div_ceil(cell) as usize + 2),
                n,
            );
        }
        self.program = Some(p);
        self
    }
    pub fn step(
        &mut self,
        src: &[[f32; 4]],
        dst: &mut [[f32; 4]],
        probe: bool,
        tick: u64,
    ) -> Result<u32, &'static str> {
        let n = self.links.len();
        assert_eq!(src.len(), n);
        assert_eq!(dst.len(), n);
        let diameter = 2. * self.radius;
        let pitch = self.pitch;
        let cell = self.cell;
        let origin = |p: &[f32; 4]| (p[1] / cell) as usize * pitch + (p[0] / cell) as usize;
        let time = tick as f32 / 60.;
        self.interactions = 0;
        let program = &mut self.program;
        let mut regs = [0.; 256];
        if let Some(pr) = program.as_mut() {
            pr.run(src, time)?;
        }
        self.heads.fill(n);
        for (i, p) in src.iter().enumerate() {
            if !(p[0] >= 0.
                && p[0] < self.high[0] + self.radius
                && p[1] >= 0.
                && p[1] < self.high[1] + self.radius
                && p[2].abs() <= 2048.
                && p[3].abs() <= 2048.)
            {
                return Err("invalid CPU particle");
            }
            self.links[i] = std::mem::replace(&mut self.heads[origin(p) + pitch + 1], i);
        }
        for (i, p) in src.iter().enumerate() {
            let mut sum = [0i32; 2];
            if let Some(pr) = program.as_ref() {
                inputs(&mut regs, *p, i, pr.mass[i], time);
            }
            let mut best = n;
            let mut nearest = diameter * diameter;
            let mut visits = 0;
            let key = origin(p);
            for row in [key, key + pitch, key + 2 * pitch] {
                for &first in &self.heads[row..row + 3] {
                    let mut j = first;
                    while j < n {
                        visits += 1;
                        if visits > 512 {
                            return Err("CPU neighbor visit limit exceeded");
                        }
                        let x = p[0] - src[j][0];
                        let y = p[1] - src[j][1];
                        let d2 = Self::madd(y, y, x * x);
                        if j != i && d2 <= cell * cell {
                            if let Some(pr) = program.as_ref().filter(|pr| !pr.pair.is_empty()) {
                                regs[7..13].copy_from_slice(&[
                                    -x,
                                    -y,
                                    d2.sqrt(),
                                    (src[j][2] - p[2]) * 60.,
                                    (src[j][3] - p[3]) * 60.,
                                    pr.mass[j],
                                ]);
                                let term = force(&pr.pair, &mut regs, pr.group[i], pr.group[j]);
                                if !term.iter().all(|v| v.abs() <= 512.) {
                                    return Err("invalid CPU pair force");
                                }
                                let q = term.map(|v| (v * 4096.).round() as i32);
                                self.interactions += u32::from(q != [0; 2]);
                                for k in 0..2 {
                                    sum[k] += q[k];
                                }
                            }
                        }
                        if j != i && (d2 < nearest || d2 == nearest && j < best) {
                            nearest = d2;
                            best = j;
                        }
                        j = self.links[j];
                    }
                }
            }
            if let Some(pr) = program.as_mut() {
                let body = force(&pr.body, &mut regs, pr.group[i], 0);
                let acc = pr.buffers.last().map_or([0.; 2], |b| b[i]);
                for k in 0..2 {
                    let v = p[2 + k] + (body[k] + sum[k] as f32 / 4096.) / (3600. * pr.mass[i]);
                    let value = if FUSED {
                        acc[k].mul_add(1. / 3600., v)
                    } else {
                        v + acc[k] / 3600.
                    };
                    if !value.is_finite() || value.abs() > 2048. {
                        return Err("CPU velocity out of bounds");
                    }
                    pr.velocity[i][k] = value;
                }
            }
            self.mates[i] = best;
        }
        let mut pairs = 0;
        for (i, out) in dst.iter_mut().enumerate() {
            let [mut x, mut y, mut vx, mut vy] = src[i];
            if let Some(pr) = program.as_ref() {
                [vx, vy] = pr.velocity[i];
            }
            let j = self.mates[i];
            if j < n && self.mates[j] == i {
                let [bx, by, mut bvx, mut bvy] = src[j];
                if let Some(pr) = program.as_ref() {
                    [bvx, bvy] = pr.velocity[j];
                }
                let (dx, dy) = (x - bx, y - by);
                let dist = (Self::madd(dy, dy, dx * dx)).sqrt();
                let (nx, ny) = if dist > 1e-6 {
                    (dx / dist, dy / dist)
                } else {
                    (if i < j { -1. } else { 1. }, 0.)
                };
                let share = if let Some(pr) = program.as_ref() {
                    pr.mass[j] / (pr.mass[i] + pr.mass[j])
                } else if !probe {
                    0.5
                } else if j == 0 {
                    0.25
                } else {
                    0.75
                };
                let correction = share * (diameter - dist).max(0.);
                x = Self::madd(nx, correction, x);
                y = Self::madd(ny, correction, y);
                let approach = Self::madd(vy - bvy, ny, (vx - bvx) * nx);
                if approach < 0. {
                    let impulse = (1. + self.restitution) * share * approach;
                    vx = Self::madd(-nx, impulse, vx);
                    vy = Self::madd(-ny, impulse, vy);
                    pairs += u32::from(i < j);
                }
            }
            x += vx;
            y += vy;
            if x < self.radius || x > self.high[0] {
                vx = -vx;
            }
            if y < self.radius || y > self.high[1] {
                vy = -vy;
            }
            *out = [
                x.clamp(self.radius, self.high[0]),
                y.clamp(self.radius, self.high[1]),
                vx,
                vy,
            ];
        }
        Ok(pairs)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn collision_and_wall_use_committed_state() {
        let mut cpu = Disks::<false>::new(3, 32, 32, 1., 1.);
        let src = [
            [15., 16., 0.5, 0.25],
            [17., 16., -0.5, 0.],
            [1., 2., -1., 0.],
        ];
        let mut dst = [[0.; 4]; 3];
        assert_eq!(cpu.step(&src, &mut dst, false, 0), Ok(1));
        assert_eq!(
            dst,
            [
                [14.5, 16.25, -0.5, 0.25],
                [17.5, 16., 0.5, 0.],
                [1., 2., 1., 0.]
            ]
        );
        let mut probe = Disks::<true>::new(3, 32, 32, 1., 1.);
        assert_eq!(probe.step(&src, &mut dst, true, 0), Ok(1));
        assert_eq!(dst[0], [14., 16.25, -1., 0.25]);
    }

    #[test]
    fn directed_forces_and_indexed_graph_use_mass_and_time() {
        let config = &[[0, 4, 0, 0], [2, 1f32.to_bits(), 3f32.to_bits(), 0]];
        let pair = &[[2, 1, 1, 0], [8, 0, 7, 8]];
        let first = &[[3, 0, 0, 0], [11, 6, 4, 5]];
        let second = &[[3, 0, 0, 0], [10, 13, 2, 6], [11, 6, 13, 14]];
        let mut cpu =
            Disks::<false>::new(2, 32, 32, 1., 1.).configure(&[config, pair, first, second]);
        let src = [[4., 6., 0., 0.], [7., 6., 0., 0.]];
        let mut dst = src;
        cpu.step(&src, &mut dst, false, 60).unwrap();
        assert_eq!(cpu.interactions, 2);
        assert!((dst[0][2] - 4. / 3600.).abs() < 1e-9);
        assert!((dst[1][2] - 2. / 3600.).abs() < 1e-9);
        assert_eq!(dst[1][3], 1. / 3600.);
        let conflict = &[[3, 0, 0, 0], [0, 13, 0, 0], [11, 13, 4, 5]];
        let mut invalid = Disks::<false>::new(2, 32, 32, 1., 1.).configure(&[config, conflict]);
        assert!(invalid.step(&src, &mut dst, false, 0).is_err());
    }
    #[test]
    fn reject_dense_or_invalid_input_before_writing_output() {
        let mut cpu = Disks::<false>::new(513, 32, 32, 1., 1.);
        let mut src = [[1.; 4]; 513];
        let mut dst = [[0.; 4]; 513];
        assert!(cpu.step(&src, &mut dst, false, 0).is_err());
        src[0][0] = f32::NAN;
        assert!(cpu.step(&src, &mut dst, false, 0).is_err());
        assert_eq!(dst, [[0.; 4]; 513]);
    }
}
