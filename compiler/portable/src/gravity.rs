// Four independent target walks share the threaded tree. A lane that
// accepts a parent stays disabled through its descendants. Siblings reload
// the parent's mask, including when an escape skips several levels.
type Word = [u32; 4];
#[cfg(target_arch = "wasm32")]
use super::simd::*;
#[cfg(target_arch = "aarch64")]
use std::arch::aarch64::*;

#[derive(Clone, Copy)]
pub(super) struct Kernel {
    opening: f32,
    scale: [f32; 2],
}

// Match the checked register program, including data flow. Other model
// expressions use the general evaluator, as do the last one to three lanes.
pub(super) fn kernel(prune: &[Word], accept: &[Word], x: &[Word], y: &[Word]) -> Option<Kernel> {
    fn scaled(expr: &[Word], src: u32) -> Option<f32> {
        match expr {
            [[14, a, _, _]] if *a == src => Some(1.),
            [[0, c, k, _], [3, d, a, b], [14, r, _, _]]
                if d == r && ((*a == src && b == c) || (*b == src && a == c)) =>
            {
                Some(f32::from_bits(*k))
            }
            _ => None,
        }
    }
    let [[0, z, 0, _], [14, r, _, _]] = prune else {
        return None;
    };
    let [prefix @ .., [4, d, 12, v], [14, ret, _, _]] = accept else {
        return None;
    };
    if z != r || d != ret {
        return None;
    }
    let [[0, c, k, _], [3, m, a, b]] = prefix else {
        return None;
    };
    if m != v || !((*a == 24 && b == c) || (*b == 24 && a == c)) {
        return None;
    }
    Some(Kernel {
        opening: f32::from_bits(*k),
        scale: [scaled(x, 27)?, scaled(y, 28)?],
    })
}

#[derive(Clone, Copy)]
struct F(float32x4_t);
impl std::ops::Add for F {
    type Output = Self;
    #[inline(always)]
    fn add(self, b: Self) -> Self {
        unsafe { F(vaddq_f32(self.0, b.0)) }
    }
}
impl std::ops::Sub for F {
    type Output = Self;
    #[inline(always)]
    fn sub(self, b: Self) -> Self {
        unsafe { F(vsubq_f32(self.0, b.0)) }
    }
}
impl std::ops::Mul for F {
    type Output = Self;
    #[inline(always)]
    fn mul(self, b: Self) -> Self {
        unsafe { F(vmulq_f32(self.0, b.0)) }
    }
}
#[inline(always)]
fn splat(x: f32) -> F {
    unsafe { F(vdupq_n_f32(x)) }
}
#[inline(always)]
fn inverse(s: F) -> F {
    // Preserve the scalar binary32 boundaries. A hardware estimate or
    // fused multiply-add changes checkpoint bytes.
    let mut y = unsafe {
        F(vreinterpretq_f32_u32(vsubq_u32(
            vdupq_n_u32(0x5f375a86),
            vshrq_n_u32::<1>(vreinterpretq_u32_f32(s.0)),
        )))
    };
    for _ in 0..3 {
        y = y * (splat(1.5) - splat(0.5) * s * y * y);
    }
    y
}

pub(super) fn walk<const METAL: bool>(
    k: Kernel,
    lane: usize,
    leaves: &[[f32; 4]],
    nodes: &[u32],
    offsets: &[u32],
    data: &[u32],
    depth: u32,
    extent: f32,
    eps: f32,
    stats: &mut [u32; 5],
) -> Result<[[f32; 2]; 4], &'static str> {
    let targets = &leaves[lane..lane + 4];
    // SAFETY: NEON is baseline on Apple Silicon. The deinterleaved load
    // reads exactly four contiguous four-float rows, stores use four lanes.
    unsafe {
        let xy = vld4q_f32(targets.as_ptr().cast());
        let x = F(xy.0);
        let y = F(xy.1);
        let ids = vaddq_u32(vdupq_n_u32(lane as u32), vld1q_u32([0, 1, 2, 3].as_ptr()));
        let mut sums = [splat(0.); 2];
        let zero = vdupq_n_u32(0);
        let mut active = [zero; 17];
        active[0] = vmvnq_u32(zero);
        let mut work = zero;
        let mut accepted = zero;
        let mut direct = zero;
        let mut cursor = 0usize;
        loop {
            let (lo, hi, level, child, escape) = if METAL {
                let node = nodes
                    .get(40 + 4 * cursor..44 + 4 * cursor)
                    .ok_or("bad tree node")?;
                let link = node[2];
                (
                    node[0],
                    node[1],
                    link >> 28,
                    if link & 0xf000000 != 0 {
                        link & 0xffffff
                    } else {
                        0
                    },
                    node[3],
                )
            } else {
                let level = (3 * cursor + 1).ilog2() / 2;
                if level > depth {
                    return Err("bad tree depth");
                }
                let key = cursor - ((1 << (2 * level)) - 1) / 3;
                let span = 1 << (2 * (depth - level));
                let up = key.trailing_ones() / 2;
                let escape = if up < level {
                    ((1 << (2 * (level - up))) - 1) / 3 + (key >> (2 * up)) + 1
                } else {
                    0
                };
                (
                    offsets[key * span],
                    offsets[(key + 1) * span],
                    level,
                    if nodes[cursor] != 0 {
                        4 * cursor as u32 + 1
                    } else {
                        0
                    },
                    escape as u32,
                )
            };
            let mask = active[level as usize];
            work = vsubq_u32(work, mask);
            if vmaxvq_u32(work) > 8192 || vmaxvq_u32(mask) == 0 {
                return Err("tree work limit");
            }
            let row = data
                .get(8 * cursor..8 * cursor + 8)
                .ok_or("invalid tree data")?;
            let a = |i: usize| splat(f32::from_bits(row[i]));
            if hi > lo {
                let dx = a(0) - x;
                let dy = a(1) - y;
                let distance = dx * dx + dy * dy;
                let outside = vorrq_u32(
                    vcltq_u32(ids, vdupq_n_u32(lo)),
                    vcgeq_u32(ids, vdupq_n_u32(hi)),
                );
                let side = extent / (1u32 << level) as f32;
                let take = vandq_u32(
                    vandq_u32(mask, outside),
                    vcltq_f32(splat(side * side).0, (distance * splat(k.opening)).0),
                );
                let open = vbicq_u32(mask, take);
                let mut add = |field: [F; 2], selected| {
                    for axis in 0..2 {
                        let sum = sums[axis] + field[axis] * splat(k.scale[axis]);
                        sums[axis] = F(vbslq_f32(selected, sum.0, sums[axis].0));
                    }
                };
                if vmaxvq_u32(take) != 0 {
                    accepted = vsubq_u32(accepted, take);
                    let inv = inverse(distance + splat(eps));
                    let inv2 = inv * inv;
                    let sx = a(4) * dx + a(5) * dy;
                    let sy = a(5) * dx + a(6) * dy;
                    let c = splat(7.5) * (dx * sx + dy * sy) * inv2 - splat(1.5) * (a(4) + a(6));
                    let axis =
                        |d: F, s: F| inv * inv2 * (a(2) * d + inv2 * (c * d - splat(3.) * s));
                    add([axis(dx, sx), axis(dy, sy)], take);
                }
                if vmaxvq_u32(open) != 0 {
                    if child != 0 {
                        active[level as usize + 1] = open;
                        cursor = child as usize;
                        continue;
                    }
                    work = vaddq_u32(work, vandq_u32(open, vdupq_n_u32(hi - lo)));
                    if vmaxvq_u32(work) > 8192 || hi as usize > leaves.len() {
                        return Err("tree leaf limit");
                    }
                    for j in lo..hi {
                        let use_lane = vbicq_u32(open, vceqq_u32(ids, vdupq_n_u32(j)));
                        direct = vsubq_u32(direct, use_lane);
                        let [px, py, w, _] = leaves[j as usize];
                        let dx = splat(px) - x;
                        let dy = splat(py) - y;
                        let inv = inverse(dx * dx + dy * dy + splat(eps));
                        let force = splat(w) * inv * inv * inv;
                        add([dx * force, dy * force], use_lane);
                    }
                }
            }
            cursor = escape as usize;
            if cursor == 0 {
                break;
            }
        }
        stats[1] += vaddvq_u32(accepted);
        stats[2] += vaddvq_u32(direct);
        let mut result = [[0f32; 2]; 4];
        vst2q_f32(
            result.as_mut_ptr().cast(),
            float32x4x2_t(sums[0].0, sums[1].0),
        );
        if !result.iter().flatten().all(|x| x.is_finite()) {
            return Err("nonfinite traversal");
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn packet_opens_only_containing_leaf_and_preserves_work_limits() {
        let kernel = Kernel {
            opening: 1.,
            scale: [2., 3.],
        };
        let leaves = [
            [0., 0., 1., 0.],
            [0., 1., 1., 0.],
            [63., 63., 1., 0.],
            [63., 62., 1., 0.],
        ];
        let mut data = vec![0; 40];
        data[8..11].copy_from_slice(&[0f32, 0.5, 2.].map(f32::to_bits));
        data[32..35].copy_from_slice(&[63f32, 62.5, 2.].map(f32::to_bits));
        let mut stats = [0; 5];
        let result = walk::<false>(
            kernel,
            0,
            &leaves,
            &[1, 0, 0, 0, 0],
            &[0, 2, 2, 2, 4],
            &data,
            1,
            64.,
            1.,
            &mut stats,
        )
        .unwrap();
        assert_eq!((stats[1], stats[2]), (4, 4));
        assert_eq!(result[0][0], -result[2][0]);
        assert_eq!(result[1][1], -result[3][1]);
        assert!(walk::<false>(
            kernel,
            0,
            &leaves,
            &[0],
            &[0, 8193],
            &data,
            0,
            64.,
            1.,
            &mut stats
        )
        .is_err());
    }
}
