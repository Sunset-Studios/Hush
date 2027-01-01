// Backend-independent, synchronized storage views. Rows and owner handles
// are one-based. Row zero is the immutable null record.
pub struct Pool<'a> {
    pub rows: &'a mut [u32],
    pub handles: &'a mut [u32],
    pub stride: usize,
    // None means no roots. Zero selects every live owner, otherwise a bool column.
    pub root: Option<usize>,
}
pub struct Edges<'a> {
    pub pool: usize,
    pub degree: usize,
    pub pairs: &'a mut [u32],
}

pub fn collect(
    pools: &mut [Pool],
    links: &mut [Edges],
    refs: &[(usize, usize, usize)],
    compact: bool,
) -> [u32; 3] {
    let mut marks: Vec<_> = pools.iter().map(|p| vec![false; p.handles.len()]).collect();
    let mut work = Vec::new();
    for (i, p) in pools.iter().enumerate() {
        if let Some(field) = p.root {
            for (owner, &h) in p.handles.iter().enumerate() {
                if h != 0 && p.rows[h as usize * p.stride + field] != 0 {
                    marks[i][owner] = true;
                    work.push((i, owner));
                }
            }
        }
    }
    // Strong references and directed links form a single reachability graph.
    while let Some((i, owner)) = work.pop() {
        let p = &pools[i];
        let row = p.handles[owner] as usize * p.stride;
        let mut visit = |pool: usize, id: u32| {
            if id == 0 {
                return;
            }
            let j = id as usize - 1;
            if !marks[pool][j] && pools[pool].handles[j] != 0 {
                marks[pool][j] = true;
                work.push((pool, j));
            }
        };
        for &(from, field, to) in refs {
            if from == i {
                visit(to, p.rows[row + field]);
            }
        }
        for e in links.iter().filter(|e| e.pool == i) {
            let start = owner * 2 * e.degree;
            for pair in e.pairs[start..start + 2 * e.degree].chunks_exact(2) {
                visit(i, pair[0]);
            }
        }
    }
    let mut dead = 0;
    let mut edges = 0;
    let mut packed = 0;
    for e in links {
        for (owner, block) in e.pairs.chunks_exact_mut(2 * e.degree).enumerate() {
            if !marks[e.pool][owner] {
                edges += block.chunks_exact(2).filter(|p| p[0] != 0).count() as u32;
                block.fill(0);
            }
        }
    }
    for (p, live) in pools.iter_mut().zip(marks) {
        let count = live.iter().filter(|&&v| v).count();
        for (h, keep) in p.handles.iter_mut().zip(&live) {
            if *h != 0 && !keep {
                let off = *h as usize * p.stride;
                p.rows[off..off + p.stride].fill(0);
                *h = 0;
                dead += 1;
            }
        }
        if !compact {
            continue;
        }
        // Fill prefix holes with tail rows. No owner ID or edge changes.
        let mut hole = 1;
        for h in p.handles.iter_mut().filter(|h| **h as usize > count) {
            while p.rows[hole * p.stride] != 0 {
                hole += 1;
            }
            let off = *h as usize * p.stride;
            p.rows.copy_within(off..off + p.stride, hole * p.stride);
            p.rows[off..off + p.stride].fill(0);
            *h = hole as u32;
        }
        packed += count as u32;
    }
    [dead, edges, packed]
}
