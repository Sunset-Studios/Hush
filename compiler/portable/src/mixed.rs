// Each CPU span imports completed GPU outputs by logical slot.
// External physical padding and allocator handles never enter the evaluator. Persistent input and output
// use canonical owner order here, independent of physical allocation order.
#[cfg(target_arch = "aarch64")]
use super::gravity;
use std::borrow::Cow;
type Word = [u32; 4];
#[cfg(test)]
fn run<const METAL: bool>(
    code: &[&[Word]],
    mask: u32,
    src: &[[f32; 4]],
    extent: f32,
    time: f32,
    old: &[Vec<u32>],
) -> Result<Vec<Vec<u32>>, &'static str> {
    execute::<METAL>(
        code,
        mask,
        src,
        extent,
        time,
        old,
        vec![Cow::default(); code.len() - 1],
        &mut [0; 5],
    )
}
pub fn needed(code: &[&[Word]], mask: u32) -> u32 {
    let mut reads = 0;
    for (i, b) in code[1..].iter().enumerate() {
        if mask & (1 << i) == 0 {
            continue;
        }
        let [kind, _, arg, input] = b[0];
        match kind {
            2 | 7 => reads |= 1 << input,
            5 => reads |= (1 << input) | (1 << code[input as usize + 1][0][3]),
            3 | 4 => {
                for &[op, _, x, _] in &b[1..] {
                    if op == 10 && x >= 2 {
                        reads |= 1 << (x - 2)
                    }
                }
            }
            8 => {
                reads |= (1 << arg) | (1 << input);
                if b[1][2] != 0 {
                    reads |= 1 << (b[1][2] - 1)
                }
            }
            9 => reads |= (1 << arg) | (1 << input) | (1 << b[1][0]) | (1 << b[1][1]),
            _ => (),
        }
    }
    reads & !mask
}
pub fn execute<const METAL: bool>(
    code: &[&[Word]],
    mask: u32,
    src: &[[f32; 4]],
    extent: f32,
    time: f32,
    old: &[Vec<u32>],
    mut out: Vec<Cow<'_, [u32]>>,
    stats: &mut [u32; 5],
) -> Result<Vec<Vec<u32>>, &'static str> {
    let n = src.len();
    let reads = needed(code, mask);
    if out
        .iter()
        .enumerate()
        .any(|(i, v)| reads & (1 << i) != 0 && v.is_empty())
    {
        return Err("missing CPU dependency");
    }
    let mut writes = mask;
    for (slot, b) in code[1..].iter().enumerate() {
        if mask & (1 << slot) == 0 {
            continue;
        }
        let &[kind, _, arg, input] = b.first().ok_or("missing pass")?;

        let a = arg as usize;
        let parent = input as usize;
        let data = match kind {
            8 => {
                writes |= 1 << arg;
                iterate::<METAL>(code[0], b, src, time, &mut out, stats)?
            }
            9 => traverse::<METAL>(code[0], b, src, extent, &out, stats)?,
            1 => {
                let side = 1usize << a;
                let bins = side * side;
                let mut v = vec![0; 2 * bins + n];
                let spread = |mut x: usize| {
                    x = (x | (x << 4)) & 0xf0f;
                    x = (x | (x << 2)) & 0x3333;
                    (x | (x << 1)) & 0x5555
                };
                let scale = side as f32 / extent;
                for (i, p) in src.iter().enumerate() {
                    let key = |v: f32| spread(((v * scale) as usize).min(side - 1));
                    let k = key(p[0]) | (key(p[1]) << 1);
                    v[k] += 1;
                    v[2 * bins + i] = v[bins + k];
                    v[bins + k] = i as u32 + 1;
                }
                v
            }
            2 => {
                let bins = 1usize << (2 * a);
                let mut v = vec![0; bins + 1];
                for i in 0..bins {
                    v[i + 1] = v[i] + out[parent][i];
                }
                v
            }
            7 => topology::<METAL>(b, &out[parent], extent, a)?,
            5 => {
                let bins = 1usize << (2 * a);
                let hist = &out[code[1 + parent][0][3] as usize];
                let mut v = vec![0; n];
                for k in 0..bins {
                    let mut end = out[parent][k + 1] as usize;
                    if hist[k] > 512 {
                        return Err("dense Morton cell");
                    }
                    let mut h = hist[bins + k] as usize;
                    let limit = out[parent][k] as usize;
                    while h != 0 {
                        if h > n || end <= limit {
                            return Err("bad histogram chain");
                        }
                        end -= 1;
                        v[end] = h as u32 - 1;
                        h = hist[2 * bins + h - 1] as usize;
                    }
                    if end != limit {
                        return Err("invalid cell offsets");
                    }
                    if mask & (1 << code[parent + 1][0][3]) == 0 {
                        v[limit..out[parent][k + 1] as usize].sort_unstable();
                    }
                }
                v
            }
            3 | 4 | 6 => {
                let mut v = vec![0; if kind == 6 { 3 * n } else { 2 * n }];
                let mut claims = if kind == 3 { vec![false; n] } else { vec![] };
                let mut live = 0;
                let mut r = [0f32; 256];
                let mut species = 1;
                let mut start = 0;
                for (i, p) in src.iter().enumerate() {
                    let mut mass = 1.;
                    if code[0].len() > 1 {
                        while i >= code[0][species][0] as usize {
                            start = i;
                            species += 1;
                        }
                        let [end, x, y, _] = code[0][species];
                        let x = f32::from_bits(x);
                        let delta = f32::from_bits(y) - x;
                        let t = (i - start) as f32 / (end as usize - start - 1).max(1) as f32;
                        mass = if METAL {
                            delta.mul_add(t, x)
                        } else {
                            x + delta * t
                        };
                    }
                    r[..7].copy_from_slice(&[
                        p[0],
                        p[1],
                        p[2] * 60.,
                        p[3] * 60.,
                        mass,
                        time,
                        i as f32,
                    ]);
                    if kind == 6 {
                        for k in 0..3 {
                            r[7 + k] = f32::from_bits(old[slot][3 * i + k]);
                        }
                    }
                    let index = |x: f32| {
                        if x >= 0. && x < n as f32 && x.trunc() == x {
                            Ok(x as usize)
                        } else {
                            Err("invalid index")
                        }
                    };
                    for &[op, d, x, y] in &b[1..] {
                        let (d, x, y) = (d as usize, x as usize, y as usize);
                        match op {
                            0 => r[d] = f32::from_bits(x as u32),
                            1 => r[d] = r[x] + r[y],
                            2 => r[d] = r[x] - r[y],
                            3 => r[d] = r[x] * r[y],
                            4 => r[d] = (r[x] < r[y]) as u8 as f32,
                            5 => r[d] = (r[x] > r[y]) as u8 as f32,
                            6 => r[d] = r[x].min(r[y]),
                            7 => r[d] = r[x].max(r[y]),
                            10 => {
                                let j = index(r[y])?;
                                for k in 0..2 {
                                    r[d + k] = match x {
                                        0 => src[j][k],
                                        1 => src[j][2 + k] * 60.,
                                        _ => {
                                            let u = out[x - 2][2 * j + k];
                                            if code[x - 1].first().is_some_and(|h| h[0] == 4)
                                                && (METAL || mask & (1 << (x - 2)) != 0)
                                            {
                                                u as i32 as f32 / 4096.
                                            } else {
                                                f32::from_bits(u)
                                            }
                                        }
                                    };
                                }
                            }
                            11 | 12 => {
                                let j = index(r[d])?;
                                if op == 11 && std::mem::replace(&mut claims[j], true) {
                                    return Err("conflicting store");
                                }
                                for (k, val) in [r[x], r[y]].into_iter().enumerate() {
                                    if !val.is_finite() {
                                        return Err("nonfinite output");
                                    }
                                    let cell = &mut v[2 * j + k];
                                    *cell = if op == 11 {
                                        val.to_bits()
                                    } else {
                                        if val.abs() > 500000. {
                                            return Err("atomic range");
                                        }
                                        let t = val * 4096.;
                                        (*cell as i32)
                                            .checked_add(if METAL {
                                                t.round()
                                            } else {
                                                t.round_ties_even()
                                            }
                                                as i32)
                                            .ok_or("atomic overflow")?
                                            as u32
                                    };
                                }
                            }
                            13 => {
                                if r[d] != 0. {
                                    live += 1;
                                    if live > a || !r[x].is_finite() || !r[y].is_finite() {
                                        return Err("invalid heap update");
                                    }
                                    v[3 * i..3 * i + 3].copy_from_slice(&[
                                        r[x].to_bits(),
                                        r[y].to_bits(),
                                        (r[9] + 1.).min(16777216.).to_bits(),
                                    ]);
                                }
                            }
                            _ => return Err("invalid CPU instruction"),
                        }
                    }
                }
                v
            }
            _ => return Err("invalid CPU pass"),
        };
        out[slot] = Cow::Owned(data);
    }
    // Drop borrowed GPU inputs before publishing any writes to shared banks.
    let mut out: Vec<_> = out
        .into_iter()
        .enumerate()
        .map(|(i, v)| {
            if writes & (1 << i) == 0 {
                Vec::new()
            } else {
                v.into_owned()
            }
        })
        .collect();
    if !METAL {
        for (b, v) in code[1..].iter().zip(&mut out) {
            if b.first().is_some_and(|h| h[0] == 4) {
                for x in v {
                    *x = (*x as i32 as f32 / 4096.).to_bits();
                }
            }
        }
    }
    Ok(out)
}

// Each expression ends with a return register. Registers 0..31 are inputs.
fn expressions(code: &[Word]) -> [&[Word]; 6] {
    let mut rest = &code[2..];
    std::array::from_fn(|_| {
        let n = rest.iter().position(|v| v[0] == 14).unwrap() + 1;
        let (expr, next) = rest.split_at(n);
        rest = next;
        expr
    })
}
fn eval(expr: &[Word], r: &mut [f32; 256]) -> f32 {
    for &[op, d, a, b] in expr {
        let (d, a, b) = (d as usize, a as usize, b as usize);
        r[d] = match op {
            0 => f32::from_bits(a as u32),
            1 => r[a] + r[b],
            2 => r[a] - r[b],
            3 => r[a] * r[b],
            4 => (r[a] < r[b]) as u8 as f32,
            5 => (r[a] > r[b]) as u8 as f32,
            6 => r[a].min(r[b]),
            7 => r[a].max(r[b]),
            14 => return r[d],
            _ => unreachable!(),
        };
    }
    unreachable!()
}
fn inputs<const METAL: bool>(
    species: &[Word],
    p: [f32; 4],
    i: usize,
    time: f32,
    r: &mut [f32; 256],
) {
    let mut start = 0;
    let mut mass = 1.;
    for &[end, a, b, _] in &species[1..] {
        if i < end as usize {
            let t = (i - start) as f32 / (end as usize - start - 1).max(1) as f32;
            let x = f32::from_bits(a);
            let d = f32::from_bits(b) - x;
            mass = if METAL { d.mul_add(t, x) } else { x + d * t };
            break;
        }
        start = end as usize;
    }
    r[..7].copy_from_slice(&[p[0], p[1], p[2] * 60., p[3] * 60., mass, time, i as f32]);
}
fn iterate<const METAL: bool>(
    species: &[Word],
    b: &[Word],
    src: &[[f32; 4]],
    time: f32,
    out: &mut [Cow<'_, [u32]>],
    stats: &mut [u32; 5],
) -> Result<Vec<u32>, &'static str> {
    let n = src.len();
    let [_, _, h, e] = b[0];
    let [rounds, policy, base, _] = b[1];
    let [seed, ux, uy, keep, ox, oy] = expressions(b);
    let mut heap = std::mem::take(&mut out[h as usize]).into_owned();
    let edges = &out[e as usize];
    let mut result = vec![0; n * 2];
    let mut active = vec![false; n];
    let mut next = vec![false; n];
    let mut r = [0f32; 256];
    let load = |i: usize, r: &mut [f32; 256], heap: &[u32]| {
        inputs::<METAL>(species, src[i], i, time, r);
        for k in 0..3 {
            r[7 + k] = f32::from_bits(heap[3 * i + k]);
        }
        r[13] = edges[2 * i + 1] as f32;
        if base != 0 {
            let v = &out[(base - 1) as usize];
            r[14] = f32::from_bits(v[2 * i]);
            r[15] = f32::from_bits(v[2 * i + 1]);
        }
    };
    for i in 0..n {
        load(i, &mut r, &heap);
        active[i] = r[9] > 0. && eval(seed, &mut r) != 0.;
    }
    for round in 0..rounds {
        if !active.iter().any(|&a| a) {
            break;
        }
        stats[4] += 1;
        next.fill(false);
        for i in 0..n {
            if !active[i] {
                continue;
            }
            stats[3] += 1;
            load(i, &mut r, &heap);
            r[16..19].fill(0.);
            r[19] = round as f32;
            let start = 2 * n + 4 * edges[2 * i] as usize;
            let items = edges
                .get(start..start + 4 * edges[2 * i + 1] as usize)
                .ok_or("invalid edge directory")?;
            for edge in items.chunks_exact(4) {
                let j = edge[2] as usize;
                if j >= n {
                    return Err("invalid edge");
                }
                if heap[3 * j + 2] != 0 {
                    let w = f32::from_bits(edge[3]);
                    for k in 0..2 {
                        r[16 + k] += f32::from_bits(heap[3 * j + k]) * w
                    }
                    r[18] += w;
                }
            }
            r[20] = eval(ux, &mut r);
            r[21] = eval(uy, &mut r);
            if !(r[20].is_finite() && r[21].is_finite()) {
                return Err("nonfinite queue update");
            }
            result[2 * i] = r[20].to_bits();
            result[2 * i + 1] = r[21].to_bits();
            if round + 1 < rounds && eval(keep, &mut r) != 0. {
                if policy & 1 != 0 {
                    next[i] = true;
                }
                if policy & 2 != 0 {
                    for edge in items.chunks_exact(4) {
                        let j = edge[2] as usize;
                        next[j] |= heap[3 * j + 2] != 0;
                    }
                }
            }
        }
        for i in 0..n {
            if active[i] {
                heap[3 * i..3 * i + 2].copy_from_slice(&result[2 * i..2 * i + 2]);
            }
        }
        std::mem::swap(&mut active, &mut next);
    }
    for i in 0..n {
        load(i, &mut r, &heap);
        let pair = [eval(ox, &mut r), eval(oy, &mut r)];
        if !pair.iter().all(|v| v.is_finite()) {
            return Err("nonfinite queue output");
        }
        result[2 * i..2 * i + 2].copy_from_slice(&pair.map(f32::to_bits));
    }
    out[h as usize] = Cow::Owned(heap);
    Ok(result)
}
fn traverse<const METAL: bool>(
    species: &[Word],
    b: &[Word],
    src: &[[f32; 4]],
    extent: f32,
    out: &[Cow<'_, [u32]>],
    stats: &mut [u32; 5],
) -> Result<Vec<u32>, &'static str> {
    let n = src.len();
    let [_, _, agg, top] = b[0];
    let [order, offset, depth, soft] = b[1];
    let eps = f32::from_bits(soft).powi(2);
    let [weight, scalar, prune, accept, fx, fy] = expressions(b);
    let order = &out[order as usize];
    let offsets = &out[offset as usize];
    let nodes = &out[top as usize];
    let data = &out[agg as usize];
    let mut r = [0f32; 256];
    let mut result = vec![0; n * 2];
    let mut leaves = Vec::with_capacity(n);
    for &id in &order[..n] {
        let i = id as usize;
        if i >= n {
            return Err("invalid Morton index");
        }
        inputs::<METAL>(species, src[i], i, 0., &mut r);
        leaves.push([r[0], r[1], eval(weight, &mut r), eval(scalar, &mut r)]);
    }
    #[cfg(target_arch = "aarch64")]
    let packet = gravity::kernel(prune, accept, fx, fy);
    // Partition targets, never sources. Each worker walks a complete tree
    // in the same order and owns its registers, partial statistics and outputs.
    let workers = std::thread::available_parallelism()
        .map_or(1, usize::from)
        .min(16)
        .min(n.div_ceil(2048))
        .max(1);
    let next = std::sync::atomic::AtomicUsize::new(0);
    let walk = || {
        let mut r = [0f32; 256];
        let mut stats = [0u32; 5];
        let mut rows = Vec::with_capacity(n.div_ceil(workers));
        loop {
            let start = next.fetch_add(256, std::sync::atomic::Ordering::Relaxed);
            if start >= n {
                break;
            }
            let end = (start + 256).min(n);
            #[cfg(target_arch = "aarch64")]
            let start = if let Some(kernel) = packet {
                let full = start + (end - start) / 4 * 4;
                for lane in (start..full).step_by(4) {
                    let field = gravity::walk::<METAL>(
                        kernel, lane, &leaves, nodes, offsets, data, depth, extent, eps, &mut stats,
                    )?;
                    for (j, pair) in field.into_iter().enumerate() {
                        rows.push((order[lane + j] as usize, pair.map(f32::to_bits)));
                    }
                }
                full
            } else {
                start
            };
            for lane in start..end {
                let i = order[lane] as usize;
                inputs::<METAL>(species, src[i], i, 0., &mut r);
                let mut acc = [0f32; 2];
                let mut cursor = 0usize;
                let mut work = 0;
                loop {
                    work += 1;
                    if work > 8192 || cursor * 8 + 7 >= data.len() {
                        return Err("tree work limit");
                    }
                    let (lo, hi, level, child, escape) = if METAL {
                        let a = &nodes[40 + 4 * cursor..];
                        let link = a[2];
                        (
                            a[0] as usize,
                            a[1] as usize,
                            link >> 28,
                            if link & 0xf000000 != 0 {
                                (link & 0xffffff) as usize
                            } else {
                                0
                            },
                            a[3] as usize,
                        )
                    } else {
                        let level = (3 * cursor + 1).ilog2() / 2;
                        let key = cursor - ((1 << (level * 2)) - 1) / 3;
                        let span = 1 << (2 * (depth - level));
                        let up = key.trailing_ones() / 2;
                        let escape = if up < level {
                            ((1 << (2 * (level - up))) - 1) / 3 + (key >> (2 * up)) + 1
                        } else {
                            0
                        };
                        (
                            offsets[key * span] as usize,
                            offsets[(key + 1) * span] as usize,
                            level,
                            if nodes[cursor] != 0 {
                                4 * cursor + 1
                            } else {
                                0
                            },
                            escape,
                        )
                    };
                    let a = |k: usize| f32::from_bits(data[8 * cursor + k]);
                    r[10] = (hi - lo) as f32;
                    r[11] = level as f32;
                    r[12] = (extent / (1 << level) as f32).powi(2);
                    let displacement = |r: &mut [f32; 256], x: f32, y: f32, w: f32, s: f32| {
                        r[22] = x - r[0];
                        r[23] = y - r[1];
                        r[24] = r[22] * r[22] + r[23] * r[23];
                        r[25] = w;
                        r[26] = s;
                    };
                    displacement(&mut r, a(0), a(1), a(2), a(3));
                    if hi > lo && eval(prune, &mut r) == 0. {
                        let accepted = (lane < lo || lane >= hi) && eval(accept, &mut r) != 0.;
                        if !accepted && child != 0 {
                            cursor = child;
                            continue;
                        }
                        let range = if accepted {
                            stats[1] += 1;
                            0..1
                        } else {
                            work += hi - lo;
                            if work > 8192 || hi > n {
                                return Err("tree leaf limit");
                            }
                            lo..hi
                        };
                        for j in range {
                            if !accepted {
                                if j == lane {
                                    continue;
                                }
                                let [x, y, w, s] = leaves[j];
                                displacement(&mut r, x, y, w, s);
                                r[10] = 1.;
                                stats[2] += 1;
                            }
                            // Mirror gravity_inv in Metal and WGSL, rounding each f32 operation.
                            let s = r[24] + eps;
                            let mut inv = f32::from_bits(0x5f375a86 - (s.to_bits() >> 1));
                            for _ in 0..3 {
                                inv *= 1.5 - 0.5 * s * inv * inv;
                            }
                            let inv2 = inv * inv;
                            if accepted {
                                let sd = [a(4) * r[22] + a(5) * r[23], a(5) * r[22] + a(6) * r[23]];
                                let correction = 7.5 * (r[22] * sd[0] + r[23] * sd[1]) * inv2
                                    - 1.5 * (a(4) + a(6));
                                for k in 0..2 {
                                    let d = r[22 + k];
                                    r[27 + k] = inv
                                        * inv2
                                        * (r[25] * d + inv2 * (correction * d - 3. * sd[k]));
                                }
                            } else {
                                for k in 0..2 {
                                    r[27 + k] = r[22 + k] * (r[25] * inv * inv * inv);
                                }
                            }
                            acc[0] += eval(fx, &mut r);
                            acc[1] += eval(fy, &mut r);
                        }
                    }
                    cursor = escape;
                    if cursor == 0 {
                        break;
                    }
                }
                if !acc.iter().all(|x| x.is_finite()) {
                    return Err("nonfinite traversal");
                }
                rows.push((i, acc.map(f32::to_bits)));
            }
        }
        Ok((rows, stats))
    };
    std::thread::scope(|scope| {
        // A failed spawn leaves the same work for the remaining workers.
        let jobs: Vec<_> = (1..workers)
            .filter_map(|_| std::thread::Builder::new().spawn_scoped(scope, &walk).ok())
            .collect();
        let local = walk();
        let mut parts = vec![local];
        for job in jobs {
            parts.push(job.join().unwrap_or(Err("gravity worker failed")));
        }
        for part in parts {
            let (rows, counts) = part?;
            for (i, pair) in rows {
                result[2 * i..2 * i + 2].copy_from_slice(&pair);
            }
            stats[1] += counts[1];
            stats[2] += counts[2];
        }
        Ok(result)
    })
}
// Metal consumes compact, breadth-first nodes with indirect arguments.
// Portable traversal already has dense addresses and only needs split flags.
fn topology<const METAL: bool>(
    b: &[Word],
    offsets: &[u32],
    extent: f32,
    depth: usize,
) -> Result<Vec<u32>, &'static str> {
    let mut r = [0f32; 64];
    let mut flags = Vec::new();
    for level in 0..=depth {
        let span = 1 << (2 * (depth - level));
        r[11] = level as f32;
        r[12] = (extent / (1 << level) as f32).powi(2);
        for i in 0..1 << (2 * level) {
            r[10] = (offsets[(i + 1) * span] - offsets[i * span]) as f32;
            let mut split = 0;
            if level < depth && r[10] > 1. {
                for &[op, d, x, y] in &b[1..] {
                    let (d, x, y) = (d as usize, x as usize, y as usize);
                    r[d] = match op {
                        0 => f32::from_bits(x as u32),
                        1 => r[x] + r[y],
                        2 => r[x] - r[y],
                        3 => r[x] * r[y],
                        4 => (r[x] < r[y]) as u8 as f32,
                        5 => (r[x] > r[y]) as u8 as f32,
                        6 => r[x].min(r[y]),
                        7 => r[x].max(r[y]),
                        14 => {
                            split = (r[d] != 0.) as u32;
                            break;
                        }
                        _ => return Err("invalid split"),
                    };
                }
            }
            flags.push(split);
        }
    }
    if !METAL {
        return Ok(flags);
    }
    let mut v = vec![0; 40];
    let mut keys = vec![0usize];
    v.extend([0, *offsets.last().unwrap(), 0, 0]);
    let mut start = 0;
    for level in 0..=depth {
        let end = keys.len();
        let span = 1 << (2 * (depth - level));
        v[level] = (end - start) as u32;
        v[8 + 4 * level] = v[level].div_ceil(128);
        v[9 + 4 * level] = 1;
        v[10 + 4 * level] = 1;
        for id in start..end {
            let key = keys[id];
            let at = 40 + 4 * id;
            v[at + 2] = (level as u32) << 28;
            if flags[((1 << (2 * level)) - 1) / 3 + key] == 0 {
                if v[at + 1] - v[at] > 512 {
                    return Err("dense tree leaf");
                }
                continue;
            }
            let first = keys.len();
            for child in key * 4..key * 4 + 4 {
                let lo = offsets[child * (span / 4)];
                let hi = offsets[(child + 1) * (span / 4)];
                if lo == hi {
                    continue;
                }
                keys.push(child);
                v.extend([lo, hi, 0, keys.len() as u32]);
            }
            let last = v.len() - 1;
            v[last] = v[at + 3];
            v[at + 2] |= (((keys.len() - first) as u32) << 24) | first as u32;
        }
        start = end;
    }
    Ok(v)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stable_tree_and_persistent_history() {
        let p = [[5., 5., 0., 0.], [1., 1., 0., 0.], [1., 1., 0., 0.]];
        let blocks: &[&[Word]] = &[
            &[[0; 4]],
            &[[1, 1, 4, 0]],
            &[[2, 3, 4, 0]],
            &[[5, 7, 4, 1]],
            &[
                [6, 8, 3, 0],
                [0, 13, 1f32.to_bits(), 0],
                [1, 14, 7, 0],
                [13, 13, 14, 1],
            ],
        ];
        let mut old = vec![vec![]; 4];
        old[3] = vec![0; 9];
        let out = run::<true>(blocks, 15, &p, 16., 0., &old).unwrap();
        assert_eq!(out[2], [1, 2, 0]);
        let next = run::<true>(blocks, 8, &p, 16., 0., &out).unwrap();
        assert_eq!(
            &next[3][..3],
            &[10f32.to_bits(), 5f32.to_bits(), 2f32.to_bits()]
        );
        assert!(run::<true>(blocks, 4, &p, 16., 0., &old).is_err());
    }
    #[test]
    fn split_routes_and_indirect_groups() {
        let code = [
            [7, 15, 1, 1],
            [0, 13, 1f32.to_bits(), 0],
            [5, 14, 10, 13],
            [14, 14, 0, 0],
        ];
        let offsets = [0, 1, 1, 2, 3];
        let tree = topology::<true>(&code, &offsets, 32., 1).unwrap();
        assert_eq!(&tree[..2], &[1, 3]);
        assert_eq!(&tree[12..15], &[1, 1, 1]);
        assert_eq!(&tree[40..44], &[0, 3, (3 << 24) | 1, 0]);
        assert_eq!([tree[47], tree[51], tree[55]], [2, 3, 0]);
        assert_eq!(
            topology::<false>(&code, &offsets, 32., 1).unwrap(),
            [1, 0, 0, 0, 0]
        );
    }
    #[test]
    fn imported_queue_frontiers_are_synchronous() {
        let mut edges = vec![0, 1, 1, 1, 0, 0, 1, 1f32.to_bits(), 1, 0, 0, 1f32.to_bits()];
        let code: &[&[Word]] = &[
            &[[0; 4]],
            &[[6, 1, 2, 0]],
            &[],
            &[
                [8, 4, 0, 1],
                [1, 3, 0, 2],
                [14, 9, 0, 0],
                [14, 16, 0, 0],
                [14, 17, 0, 0],
                [14, 9, 0, 0],
                [14, 7, 0, 0],
                [14, 8, 0, 0],
            ],
        ];
        let bank = [1f32, 2., 1., 3., 4., 1.].map(f32::to_bits);
        assert_eq!(needed(code, 4), 3);
        let mut stats = [0; 5];
        let out = execute::<false>(
            code,
            4,
            &[[0.; 4]; 2],
            64.,
            0.,
            &[],
            vec![bank.to_vec(), edges.clone(), vec![]]
                .into_iter()
                .map(Into::into)
                .collect(),
            &mut stats,
        )
        .unwrap();
        assert_eq!(out[0], [3f32, 4., 1., 1., 2., 1.].map(f32::to_bits));
        assert_eq!(out[2], [3f32, 4., 1., 2.].map(f32::to_bits));
        assert_eq!(stats, [0, 0, 0, 2, 1]);
        edges[6] = 2;
        assert!(execute::<false>(
            code,
            4,
            &[[0.; 4]; 2],
            64.,
            0.,
            &[],
            vec![bank.to_vec(), edges, vec![]]
                .into_iter()
                .map(Into::into)
                .collect(),
            &mut stats
        )
        .is_err());
    }
    #[test]
    fn leaf_walk_reads_gpu_morton_order_and_excludes_self() {
        let code: &[&[Word]] = &[
            &[[0; 4]],
            &[],
            &[],
            &[],
            &[],
            &[
                [9, 16, 3, 2],
                [1, 0, 0, 1f32.to_bits()],
                [14, 4, 0, 0],
                [14, 4, 0, 0],
                [0, 32, 0, 0],
                [14, 32, 0, 0],
                [14, 32, 0, 0],
                [14, 27, 0, 0],
                [14, 28, 0, 0],
            ],
        ];
        let src = [[1., 2., 0., 0.], [4., 6., 0., 0.]];
        let mut stats = [0; 5];
        let out = execute::<false>(
            code,
            16,
            &src,
            64.,
            0.,
            &[],
            vec![vec![0, 2], vec![1, 0], vec![0], vec![0; 8], vec![]]
                .into_iter()
                .map(Into::into)
                .collect(),
            &mut stats,
        )
        .unwrap();
        assert_eq!(
            out[4],
            [
                1018781693,
                1022831271,
                1018781693 | (1 << 31),
                1022831271 | (1 << 31)
            ]
        );
        assert_eq!(stats[2], 2);
    }
    #[test]
    fn checked_atomic_sum() {
        let p = [[1., 2., 0., 0.]; 3];
        let b: &[&[Word]] = &[&[[0; 4]], &[[4, 1, 0, 0], [0, 13, 0, 0], [12, 13, 0, 1]]];
        assert_eq!(
            run::<true>(b, 1, &p, 16., 0., &[]).unwrap()[0][..2],
            [12288, 24576]
        );
        assert_eq!(
            run::<false>(b, 1, &p, 16., 0., &[]).unwrap()[0][..2],
            [3f32.to_bits(), 6f32.to_bits()]
        );
        assert!(run::<true>(b, 1, &[[300000.; 4]; 3], 16., 0., &[]).is_err());
    }
}
