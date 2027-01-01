//! Plan workgroup-local scans, block totals and the reverse offset propagation.
//! Higher levels occupy disjoint tails of the same logical output allocation.
use super::*;
use Format::*;

const LANES: u32 = 128;

fn collective(
    input: usize,
    slot: usize,
    stage: &mut Stage,
    body: &mut String,
    reduce: bool,
) -> Result<()> {
    let ty = if stage.format == OffsetsU32 {
        "uint"
    } else {
        "float2"
    };
    writeln!(body, "threadgroup {ty} shared[128];")?;
    let mut n = stage.elements;
    let mut start = 0;
    let mut levels = vec![];
    let mut src = format!("b{input}[i]");
    loop {
        let groups = n.div_ceil(LANES);
        let phase = stage.dispatches.len();
        stage.dispatches.push(groups * LANES);
        writeln!(
            body,
            "if(phase=={phase}u){{
            uint lane=i%128u;
            {ty} a=i<{n}u ? {src} : {ty}(0);
            {ty} total=block_scan(a,lane,shared);"
        )?;
        if reduce {
            let dest = if groups == 1 { 0 } else { start };
            writeln!(body, "if(lane==127u)b{slot}[{dest}u+i/128u]=total; }}")?;
            src = format!("b{slot}[{dest}u+i]");
            start += groups;
        } else {
            writeln!(
                body,
                "if(i<{n}u)b{slot}[{start}u+i]=lane==0u ? {ty}(0) : shared[lane-1u];"
            )?;
            levels.push((start, n));
            start += n;
            if groups > 1 {
                writeln!(body, "if(lane==127u)b{slot}[{start}u+i/128u]=total;")?;
            }
            body.push_str("}\n");
            src = format!("b{slot}[{start}u+i]");
        }
        if groups == 1 {
            break;
        }
        n = groups;
    }
    for level in levels.windows(2).rev() {
        let (base, len) = level[0];
        writeln!(
            body,
            "if(phase=={}u)b{slot}[{base}u+i]+=b{slot}[{}u+i/128u];",
            stage.dispatches.len(),
            level[1].0
        )?;
        stage.dispatches.push(len);
    }
    stage.storage = start * if ty == "uint" { 4 } else { 8 };
    if reduce {
        stage.elements = 1;
    }
    Ok(())
}

pub(super) fn lower(
    pass: &Pass,
    slot: usize,
    prior: &[Stage],
    s: &mut Stage,
    body: &mut String,
    count: u32,
) -> Result<()> {
    let key = match pass {
        Pass::Histogram { depth, .. } => {
            ensure!(
                (4..=7).contains(depth),
                "quadtree depth must be 4 through 7"
            );
            let leaves = 1u32 << (2 * depth);
            s.format = HistogramU32;
            s.elements = leaves;
            s.storage = 4 * (2 * leaves + count);
            writeln!(body, "histogram(i,src[i].xy,c,{depth}u,b{slot});")?;
            return Ok(());
        }
        Pass::Scan { input, .. }
        | Pass::Scatter { input, .. }
        | Pass::Reduce { input, .. }
        | Pass::BarnesHut { input, .. } => input,
        _ => unreachable!(),
    };
    let k = prior
        .iter()
        .position(|p| &p.name == key)
        .with_context(|| format!("missing hierarchy input {key}"))?;
    s.reads.insert(k);
    let parent = |index: usize, fmt| {
        prior[index]
            .reads
            .iter()
            .copied()
            .find(|&r| prior[r].format == fmt)
            .context("missing spatial dependency")
    };
    match (pass, prior[k].format) {
        (Pass::Scan { .. }, HistogramU32 | ParticleF32x2 | GridF32x2) => {
            s.elements = prior[k].elements;
            s.format = if prior[k].format == HistogramU32 {
                OffsetsU32
            } else {
                prior[k].format
            };
            collective(k, slot, s, body, false)?;
        }
        (Pass::Reduce { .. }, ParticleF32x2 | GridF32x2) => {
            s.elements = prior[k].elements;
            s.format = SumF32x2;
            collective(k, slot, s, body, true)?;
        }
        (Pass::Scatter { .. }, OffsetsU32) => {
            let h = parent(k, HistogramU32)?;
            let leaves = prior[h].elements;
            let depth = leaves.trailing_zeros() / 2;
            s.reads.insert(h);
            s.format = MortonIndices;
            s.storage = count * 4;
            writeln!(
                body,
                "scatter_order(i,src[i].xy,c,{depth}u,b{h},b{k},b{slot},stats);"
            )?;
        }
        (Pass::Reduce { .. }, MortonIndices) => {
            let h = parent(k, HistogramU32)?;
            let offsets = parent(k, OffsetsU32)?;
            s.reads.extend([h, offsets]);
            let leaves = prior[h].elements;
            s.format = QuadtreeMoments;
            s.elements = (4 * leaves - 1) / 3;
            s.storage = 32 * s.elements;
            s.threads = leaves;
            let mut n = leaves;
            while n > 0 {
                s.dispatches.push(n);
                n /= 4;
            }
            writeln!(
                body,
                "reduce_nodes(i,phase,{leaves}u,c,src,b{h},b{offsets},b{k},b{slot},stats);"
            )?;
        }
        (
            Pass::BarnesHut {
                theta,
                strength,
                softening,
                ..
            },
            QuadtreeMoments,
        ) => {
            ensure!(
                (0.1..=1.).contains(theta)
                    && (0.01..=4096.).contains(softening)
                    && strength.abs() <= 10000.,
                "invalid Barnes-Hut parameters"
            );
            let h = parent(k, HistogramU32)?;
            let offsets = parent(k, OffsetsU32)?;
            let order = parent(k, MortonIndices)?;
            s.reads.extend([h, offsets, order]);
            let depth = prior[h].elements.trailing_zeros() / 2;
            writeln!(
                body,
                "tree_force(i,c,{depth}u,{theta:?}f,{strength:?}f,{softening:?}f,src,b{offsets},b{order},b{k},b{slot},stats);"
            )?;
        }
        _ => anyhow::bail!("incompatible hierarchy input {key}"),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn tree_dispatches_and_validation() {
        let graph = json!({"passes":[
            {"op":"histogram","name":"counts","depth":7},
            {"op":"scan","name":"offsets","input":"counts"},
            {"op":"scatter","name":"order","input":"offsets"},
            {"op":"reduce","name":"tree","input":"order"},
            {"op":"barnes_hut","name":"acceleration","input":"tree","theta":0.6,"strength":8,"softening":48}
        ]});
        let lower = |v| {
            serde_json::from_value::<Graph>(v)
                .unwrap()
                .lower(1280, 720, 100000)
        };
        let stages = lower(graph.clone()).unwrap().stages;
        assert_eq!(stages[1].dispatches, [16384, 128, 16384]);
        assert_eq!(stages[3].dispatches, [16384, 4096, 1024, 256, 64, 16, 4, 1]);
        assert_eq!(stages[3].elements, 21845);
        assert_eq!(stages[4].reads.len(), 4);
        for (i, key, value) in [
            (0, "depth", json!(8)),
            (4, "theta", json!(0)),
            (2, "input", json!("counts")),
            (1, "input", json!("tree")),
            (4, "input", json!("order")),
        ] {
            let mut bad = graph.clone();
            bad["passes"][i][key] = value;
            assert!(lower(bad).is_err(), "{i} {key}");
        }
    }
}
