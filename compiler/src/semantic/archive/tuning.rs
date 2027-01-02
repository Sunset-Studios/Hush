//! Background raster and Metal particle specialization. All work happens on private copies.
//! Only the live supervisor is allowed to replace a published build.
use super::*;
use serde_json::json;
use std::{
    process::{Command, Stdio},
    thread::JoinHandle,
};

pub(super) fn private_file(name: &str) -> bool {
    matches!(name, "notices.txt" | "relink.json" | "performance.json")
        || name.starts_with("relink-")
}

#[derive(Default)]
pub struct Background {
    serial: u64,
    job: Option<(PathBuf, JoinHandle<Result<serde_json::Value>>)>,
}

impl Background {
    pub fn request(&mut self, action: &str, project: &str, key: &str) -> Result<()> {
        let root = fs::canonicalize(project)?;
        let cache = directory(&root.join(".hush"))?;
        let value = if action == "optimize" {
            ensure!(key.len() == 64 && valid(key), "invalid baseline");
            ensure!(self.job.is_none(), "another optimization is in progress");
            let parent = key.to_string();
            self.serial += 1;
            self.job = Some((
                root,
                std::thread::Builder::new()
                    .name("hushc-benchmark".into())
                    .spawn(move || run(&cache, parent))?,
            ));
            json!({"ticket":self.serial})
        } else {
            let (path, job) = self.job.as_ref().context("optimization interrupted")?;
            ensure!(
                root == *path && key == self.serial.to_string(),
                "stale optimization ticket"
            );
            if job.is_finished() {
                self.job
                    .take()
                    .unwrap()
                    .1
                    .join()
                    .map_err(|_| anyhow::anyhow!("benchmark thread stopped"))??
            } else {
                json!({"running":true})
            }
        };
        println!("{}", json!({"event":"progress","label":value.to_string()}));
        Ok(())
    }
}

const NAMES: [&str; 3] = ["scalar", "spans", "dirty-spans"];
const ROUNDS: usize = 5;

#[derive(Default)]
struct Stats {
    mean: Vec<u64>,
    p95: Vec<u64>,
    ready: Vec<u64>,
}

fn median(values: &[u64]) -> u64 {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    sorted[sorted.len() / 2]
}

impl Stats {
    fn wins(&self, base: &Self) -> bool {
        (base.ready.is_empty()
            || (self.ready.len() == ROUNDS
                && median(&self.ready) <= (median(&base.ready) + 250_000).min(16_666_667)))
            && median(&self.mean) * 100 <= median(&base.mean) * 95
            && median(&self.p95) <= median(&base.p95)
            && self
                .mean
                .iter()
                .zip(&base.mean)
                .filter(|(a, b)| a < b)
                .count()
                >= 4
    }
}

// Width and spatial layout are part of the archived worker, never the checkpoint.
type Plan = (usize, usize);
const SEEDS: [Plan; 5] = [(128, 0), (64, 0), (256, 0), (128, 1), (128, 2)];
fn seeds(source: &str) -> Option<Vec<Plan>> {
    let mut plans = SEEDS.to_vec();
    for layout in 3..=33 {
        if source.contains(&group_setting((128, layout))) {
            plans[0] = (128, layout);
            return Some(plans);
        }
    }
    for layout in 0..3 {
        for width in [128, 64, 256] {
            let current = (width, layout);
            if source.contains(&group_setting(current)) {
                let i = plans
                    .iter()
                    .position(|p| *p == current)
                    .unwrap_or(2 + layout);
                plans[i] = current;
                plans.swap(0, i);
                return Some(plans);
            }
        }
    }
    None
}
fn synthesize(plans: &[Plan], profile: &[u64]) -> Plan {
    let best = |spatial: bool| {
        plans
            .iter()
            .zip(profile)
            .filter(|((w, l), _)| {
                if spatial {
                    matches!(l, 1 | 2)
                } else {
                    *l == 0 && *w != 128
                }
            })
            .min_by_key(|(_, ns)| *ns)
            .unwrap()
            .0
    };
    let layout = best(true).1;
    let width = best(false).0;
    if plans.contains(&(width, layout)) {
        (if width == 64 { 256 } else { 64 }, layout)
    } else {
        (width, layout)
    }
}
fn group_setting((width, layout): (usize, usize)) -> String {
    format!("const PARTICLE_PLAN: (u32,u32) = ({width},{layout});")
}

// The canonical checkpoint ends with count little-endian xy/vxvy rows,
// independent of any heap or graph storage preceding the particle bank.
fn workload(graph: &[u8], bytes: &[u8]) -> Result<serde_json::Value> {
    let graph: serde_json::Value = serde_json::from_slice(graph)?;
    let particle = &graph["graphics"]["draws"][0]["Particles"];
    let count = particle["buffers"]["position_velocity"]["elements"]
        .as_u64()
        .context("missing particle count")? as usize;
    let cell = particle["partition"]["cell_pixels"]
        .as_u64()
        .context("missing particle cell")? as u32;
    ensure!(
        (1..=250000).contains(&count) && cell > 0 && bytes.len() >= 16 * count,
        "invalid particle profile"
    );
    let mut bins = std::collections::HashMap::new();
    for row in bytes[bytes.len() - 16 * count..].chunks_exact(16) {
        let coord = |i: usize| f32::from_le_bytes(row[i..i + 4].try_into().unwrap()) as u32 / cell;
        *bins.entry((coord(0), coord(4))).or_insert(0usize) += 1;
    }
    let singles = bins.values().filter(|&&n| n == 1).count();
    let crowded: usize = bins.values().filter(|&&n| n >= 3).sum();
    Ok(
        json!({"count":count,"occupied":bins.len(),"singles":singles,"crowded":crowded,"peak":bins.values().max()}),
    )
}
fn device_plan(
    profile: &serde_json::Value,
    lanes: usize,
    limit: usize,
    current: (usize, usize, usize),
) -> Result<(Plan, usize)> {
    let n = profile["count"].as_u64().unwrap();
    let layout = if profile["crowded"].as_u64().unwrap() * 2 >= n {
        1
    } else if profile["singles"].as_u64().unwrap() * 5 >= 4 * n {
        0
    } else {
        2
    };
    let widths: Vec<_> = [64, 128, 256]
        .into_iter()
        .filter(|w| *w <= limit && lanes > 0 && *w % lanes == 0)
        .collect();
    ensure!(widths.len() >= 2, "no compatible split dispatch");
    let target = lanes * if layout == 1 { 2 } else { 4 };
    let neighbor = *widths.iter().min_by_key(|w| w.abs_diff(target)).unwrap();
    let stream = if n >= 32768 {
        *widths.last().unwrap()
    } else {
        widths[0]
    };
    let mut pair = (neighbor, stream);
    if neighbor == stream {
        pair.1 = if stream == widths[0] {
            *widths.last().unwrap()
        } else {
            widths[0]
        };
    }
    if (pair.0, layout, pair.1) == current {
        pair = (pair.1, pair.0);
    }
    Ok(((pair.0, layout), pair.1))
}
fn stream_setting(width: usize) -> String {
    format!("const STREAM_GROUP:u32={width};")
}

// Leave foreground simulation and presentation runnable during compilation
// and private replay. Do not change priority of the live daemon or worker.
fn background(program: &std::ffi::OsStr) -> Command {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/nice");
        cmd.args(["-n", "10"]).arg(program);
        cmd
    }
    #[cfg(not(target_os = "macos"))]
    Command::new(program)
}

fn variant(
    base: &Snapshot,
    source: &str,
    mode: usize,
    groups: Option<&[Plan]>,
    streams: (usize, usize),
) -> Result<tempfile::TempDir> {
    let stage = tempfile::tempdir()?;
    let dir = stage.path();
    for (name, data) in &base.files {
        if private_file(name) {
            fs::write(dir.join(name), data)?;
        }
    }
    let body = if let Some(widths) = groups {
        source
            .replace(&group_setting(widths[0]), &group_setting(widths[mode]))
            .replace(&stream_setting(streams.0), &stream_setting(streams.1))
    } else {
        source.replace(
            "const RASTER: u8 = 0;",
            &format!("const RASTER: u8 = {mode};"),
        )
    };
    fs::write(dir.join("main.rs"), body)?;
    let args: Vec<String> = serde_json::from_slice(&base.files["relink.json"])?;
    let mut cmd = background("rustc".as_ref());
    cmd.current_dir(dir).args([
        "main.rs",
        "--edition=2024",
        "-Copt-level=3",
        "-o",
        "candidate",
    ]);
    for arg in args {
        cmd.arg(format!("-Clink-arg={arg}"));
    }
    let child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    native::finish(child, 90)?;
    check_saved(
        serde_json::from_slice(&base.files["graph.json"])?,
        dir,
        std::str::from_utf8(&base.files["cases"])?,
        None,
    )?;
    Ok(stage)
}

// Compare binary typed state and RGB at four points in every replay. The
// timing trailer and optional adapter descriptor are validated separately.
fn sample(
    dir: &Path,
    input: &Path,
    reference: &mut Option<blake3::Hash>,
    stats: &mut Stats,
    adapter: Option<&mut String>,
    ready_timing: bool,
    replay: Option<(Plan, usize)>,
) -> Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    let mut output = tempfile::tempfile_in(dir)?;
    let mut command = background(dir.join("candidate").as_os_str());
    command.current_dir(dir).arg("--hush-measure");
    if let Some(((width, layout), stream)) = replay {
        command.args([width.to_string(), layout.to_string(), stream.to_string()]);
    }
    let child = command
        .env_clear()
        .stdin(fs::File::open(input)?)
        .stdout(output.try_clone()?)
        .stderr(Stdio::piped())
        .spawn()?;
    native::finish(child, 30)?;
    let len = output.metadata()?.len();
    let tail = if ready_timing {
        152
    } else if adapter.is_some() {
        144
    } else {
        16
    };
    ensure!(len > tail, "missing replay data");
    output.seek(SeekFrom::Start(0))?;
    let mut hash = blake3::Hasher::new();
    io::copy(&mut Read::by_ref(&mut output).take(len - tail), &mut hash)?;
    let actual = hash.finalize();
    ensure!(
        *reference.get_or_insert(actual) == actual,
        "replay changed typed state or RGB output"
    );
    if let Some(name) = adapter {
        let mut label = [0; 128];
        output.read_exact(&mut label)?;
        let device = std::str::from_utf8(&label)?.trim_end_matches(char::from(0));
        ensure!(
            !device.is_empty() && (name.is_empty() || name == device),
            "Metal adapter changed"
        );
        *name = device.to_string();
    }
    let mut bytes = [0; 8];
    if ready_timing {
        output.read_exact(&mut bytes)?;
        let ns = u64::from_le_bytes(bytes);
        ensure!(
            (1..=30_000_000_000).contains(&ns),
            "invalid frame-ready timing"
        );
        stats.ready.push(ns);
    }
    for times in [&mut stats.mean, &mut stats.p95] {
        output.read_exact(&mut bytes)?;
        let ns = u64::from_le_bytes(bytes);
        ensure!((1..=30_000_000_000).contains(&ns), "invalid frame timing");
        times.push(ns);
    }
    Ok(())
}

// Scalar and shader reciprocal square roots need not round identically.
// Screen walks at one complete frame before admitting them to full replay.
fn probe(dir: &Path, input: &Path, plan: Plan, stream: usize) -> Result<(blake3::Hash, u64)> {
    use std::io::{Read, Seek, SeekFrom};
    let mut output = tempfile::tempfile_in(dir)?;
    let child = background(dir.join("candidate").as_os_str())
        .current_dir(dir)
        .args([
            "--hush-measure",
            &plan.0.to_string(),
            &plan.1.to_string(),
            &stream.to_string(),
        ])
        .env_clear()
        .env("HUSHC_CUT_PROBE", "1")
        .stdin(fs::File::open(input)?)
        .stdout(output.try_clone()?)
        .stderr(Stdio::piped())
        .spawn()?;
    native::finish(child, 30)?;
    let len = output.metadata()?.len();
    ensure!(len > 8, "empty traversal probe");
    output.seek(SeekFrom::Start(0))?;
    let mut hash = blake3::Hasher::new();
    io::copy(&mut Read::by_ref(&mut output).take(len - 8), &mut hash)?;
    let mut time = [0; 8];
    output.read_exact(&mut time)?;
    Ok((hash.finalize(), u64::from_le_bytes(time)))
}
fn run(cache: &Path, parent: String) -> Result<serde_json::Value> {
    let _guard = lock(cache, "optimize.lock")?;
    ensure!(
        published(cache)? == parent,
        "published build changed before optimization"
    );
    let (id, tick, _, bytes) = read_session(cache)?;
    ensure!(id == parent, "live checkpoint changed before optimization");
    let base = Snapshot::load(cache, parent.clone(), true)?;
    ensure!(
        base.files.contains_key("relink.json"),
        "rebuild to enable optimization"
    );
    let source = std::str::from_utf8(&base.files["main.rs"])?;
    ensure!(
        source.matches("const RASTER: u8 = 0;").count() == 1,
        "already optimized or outdated runtime"
    );
    let mut groups = seeds(source);
    let gpu = groups.is_some();
    let ready_timing = gpu && source.contains("ready_ns.sort_unstable()");
    ensure!(
        gpu || !source.contains("hc_particles_create"),
        "rebuild particle project before tuning"
    );
    let mut adapter = String::new();
    let input = base.stage.path().join("sample");
    let active_stream = [0, 64, 128, 256]
        .into_iter()
        .find(|&w| source.contains(&stream_setting(w)));
    let mut streams = [0; 38];
    streams[0] = active_stream.unwrap_or(0);
    let mut profile = if gpu && active_stream.is_some() {
        Some(workload(&base.files["graph.json"], &bytes)?)
    } else {
        None
    };
    fs::write(&input, bytes)?;
    // New particle runtimes can benchmark the exact same Metal kernels
    // with different dispatch arguments. Older artifacts retain relinking.
    let dynamic = gpu && source.contains("static REPLAY_PLAN:");
    let mut variants = (1..if dynamic {
        1
    } else if gpu {
        5
    } else {
        NAMES.len()
    })
        .map(|i| variant(&base, source, i, groups.as_deref(), (streams[0], 0)))
        .collect::<Result<Vec<_>>>()?;
    let mut reference = None;
    let mut pilot = vec![];
    if let Some(plans) = groups.as_mut() {
        for i in 0..plans.len() {
            let dir = if dynamic || i == 0 {
                base.stage.path()
            } else {
                variants[i - 1].path()
            };
            let mut stats = Stats::default();
            sample(
                dir,
                &input,
                &mut reference,
                &mut stats,
                Some(&mut adapter),
                ready_timing,
                dynamic.then_some((plans[i], streams[i])),
            )?;
            pilot.push(stats.mean[0]);
        }
        plans.push(synthesize(plans, &pilot));
        if !dynamic {
            variants.push(variant(&base, source, 5, Some(plans), (streams[0], 0))?);
        }
        if let Some(p) = &mut profile {
            let (_, caps) = adapter
                .rsplit_once(" / SIMD ")
                .context("missing SIMD limits")?;
            let (lanes, limit) = caps.split_once(" / max ").context("missing Metal limit")?;
            let (lanes, limit) = (lanes.parse::<usize>()?, limit.parse::<usize>()?);
            let (plan, stream) =
                device_plan(p, lanes, limit, (plans[0].0, plans[0].1, streams[0]))?;
            p["lanes"] = json!(lanes);
            p["maxThreads"] = json!(limit);
            streams[6] = stream;
            plans.push(plan);
            if !dynamic {
                variants.push(variant(
                    &base,
                    source,
                    6,
                    Some(plans),
                    (streams[0], stream),
                )?);
            }
        }
    }
    let cpu = source.contains("const CPU_DISKS:bool=true;");
    let spatial = source.contains("const SPATIAL_INDEX:bool=true;");
    let model = source.contains("const MODEL_TRAVERSALS:bool=true;");
    if cpu && !model {
        let plans = groups.as_mut().context("missing placement control")?;
        ensure!(dynamic && plans.len() == 7, "unsupported placement runtime");
        plans.push(if plans[0].1 == 8 { (128, 0) } else { (128, 8) });
    }
    if model {
        let plans = groups.as_mut().context("missing particle baseline")?;
        ensure!(dynamic && plans.len() == 7, "unsupported traversal runtime");
        for layout in (3..=if spatial { 7 } else { 4 }).chain(cpu.then_some(8)) {
            plans.push(if plans[0].1 == layout {
                (128, 0)
            } else {
                (128, layout)
            });
        }
    }
    let masks: Vec<u32> = source
        .split_once("const PASS_MASKS:&[u32]=&")
        .and_then(|(_, s)| s.split_once(';'))
        .map(|(s, _)| serde_json::from_str(s))
        .transpose()?
        .unwrap_or_default();
    ensure!(masks.len() <= 25, "invalid pass masks");
    for i in 0..masks.len() {
        let plans = groups.as_mut().context("missing placement control")?;
        plans.push(if plans[0].1 == 9 + i {
            (128, 0)
        } else {
            (128, 9 + i)
        });
    }
    let names = if let Some(widths) = &groups {
        widths
            .iter()
            .copied()
            .enumerate()
            .map(|(i, (width, layout))| {
                if layout >= 9 {
                    return format!("metal-cpu-passes-{}", masks[layout - 9]);
                }
                let suffix = if streams[i] == 0 {
                    String::new()
                } else {
                    format!("x{}", streams[i])
                };
                format!(
                    "metal-{}-{width}{suffix}",
                    [
                        "linked",
                        "halo",
                        "bucket",
                        "compact",
                        "wide",
                        "tiled",
                        "split",
                        "cpu-index",
                        "cpu-simulation"
                    ][layout]
                )
            })
            .collect::<Vec<_>>()
    } else {
        NAMES.map(str::to_owned).to_vec()
    };
    let count = names.len();
    let mut rejected = vec![None; count];
    let walks: u32 = source
        .split_once("const WALK_MASK:u32=")
        .and_then(|(_, s)| s.split_once(';'))
        .map(|(s, _)| s.parse())
        .transpose()?
        .unwrap_or_default();
    if walks != 0 {
        let plans = groups.as_ref().context("missing walk baseline")?;
        let control = probe(base.stage.path(), &input, plans[0], streams[0])?;
        for (i, &plan) in plans.iter().enumerate().skip(1) {
            if plan.1 < 9 || masks[plan.1 - 9] & walks == 0 {
                continue;
            }
            let (hash, ns) = probe(base.stage.path(), &input, plan, streams[i])?;
            if hash != control.0 || ns > 16_666_667.max(control.1.saturating_mul(4)) {
                rejected[i] = Some(
                    json!({"name":names[i],"probe_ns":ns,"rejected":if hash!=control.0{"checkpoint"}else{"frame budget"}}),
                );
            }
        }
    }
    let mut dirs = vec![base.stage.path()];
    dirs.extend(variants.iter().map(|stage| stage.path()));
    let mut results: Vec<Stats> = (0..count).map(|_| Stats::default()).collect();
    for round in 0..ROUNDS {
        for offset in 0..count {
            let i = (round + offset) % count;
            if rejected[i].is_some() {
                continue;
            }
            sample(
                if dynamic { base.stage.path() } else { dirs[i] },
                &input,
                &mut reference,
                &mut results[i],
                gpu.then_some(&mut adapter),
                ready_timing,
                groups
                    .as_ref()
                    .filter(|_| dynamic)
                    .map(|plans| (plans[i], streams[i])),
            )
            .with_context(|| format!("{} replay", names[i]))?;
        }
    }
    let measurements: Vec<_> = results
        .iter()
        .enumerate()
        .map(|(i, s)| {
            if let Some(row) = &rejected[i] {
                return row.clone();
            }
            json!({
                "name": names[i],
                "mean_ns": median(&s.mean),
                "p95_ns": median(&s.p95),
                "ready_p95_ns": (!s.ready.is_empty()).then(||median(&s.ready)),
                "rounds_ready_p95_ns": s.ready,
                "rounds_ns": s.mean,
                "rounds_p95_ns": s.p95
            })
        })
        .collect();
    let best = (1..count)
        .filter(|&i| rejected[i].is_none() && results[i].wins(&results[0]))
        .min_by_key(|&i| median(&results[i].mean));
    let mut report = json!({"parent":parent,"tick":tick,"measurements":measurements,"winner":best.map(|i|&names[i])});
    if gpu {
        if let Some(profile) = profile {
            report["workload"] = profile;
            report["specialized"] = json!(names[6]);
        }
        if model {
            let graph: serde_json::Value = serde_json::from_slice(&base.files["graph.json"])?;
            report["traversals"] = graph["graphics"]["draws"][0]["Particles"]["traversals"].clone();
        }
        if spatial || cpu || !masks.is_empty() {
            let selected = groups.as_ref().unwrap()[best.unwrap_or(0)].1;
            report["simulation_processor"] = json!(if selected >= 9 {
                "mixed"
            } else if selected == 8 {
                "cpu"
            } else {
                "gpu"
            });
            report["index_processor"] = json!(if matches!(selected, 7 | 8) {
                "cpu"
            } else {
                "gpu"
            });
        }
        report["pilot_ns"] = json!(pilot);
        report["synthesized"] = json!(names[5]);
        report["adapter"] = json!(adapter);
        report["metric"] = json!(if spatial || cpu || !masks.is_empty() {
            "simulation nanoseconds including host work"
        } else {
            "GPU command buffer nanoseconds"
        });
    }
    // Check the actual release executable with its baked-in defaults,
    // including saved cases, byte-exact state, RGB and adapter identity.
    let built = if let Some(i) = best.filter(|_| dynamic) {
        let stage = variant(
            &base,
            source,
            i,
            groups.as_deref(),
            (streams[0], streams[i]),
        )?;
        sample(
            stage.path(),
            &input,
            &mut reference,
            &mut Stats::default(),
            Some(&mut adapter),
            ready_timing,
            None,
        )?;
        Some(stage)
    } else {
        None
    };
    if dynamic {
        report["parameter_replay"] = json!(true);
    }
    let _guard = lock(cache, "lock")?;
    ensure!(
        published(cache)? == parent,
        "published build changed during optimization"
    );
    if let Some(i) = best {
        let selected = built.as_ref().map(|s| s.path()).unwrap_or_else(|| dirs[i]);
        let mut graph: Graph = serde_json::from_slice(&base.files["graph.json"])?;
        let archive = directory(&cache.join("artifacts"))?;
        let stage = tempfile::tempdir_in(&archive)?;
        for (name, data) in &base.files {
            if name != "graph.json" {
                fs::write(stage.path().join(name), data)?;
            }
        }
        for (name, data) in [
            ("main.rs", fs::read(selected.join("main.rs"))?),
            ("performance.json", serde_json::to_vec(&report)?),
        ] {
            graph.bundle.insert(name.into(), digest(&data));
            fs::write(stage.path().join(name), data)?;
        }
        let candidate = selected.join("candidate");
        graph.binary = Some(digest(&fs::read(&candidate)?));
        let bytes = seal(&archive, stage, &graph, &candidate)?;
        save(&receipt(&bytes)?, b"")?;
        report["candidate"] = json!(digest(&bytes));
    }
    save(
        &cache.join("optimization.json"),
        &serde_json::to_vec_pretty(&report)?,
    )?;
    Ok(report)
}

pub(super) struct WarmPlan {
    id: String,
    job: JoinHandle<Result<(Snapshot, Option<Worker>)>>,
}
impl WarmPlan {
    pub(super) fn start(cache: &Path, id: &str, parent: &str) -> Result<Self> {
        ensure!(valid(id) && id.len() == 64, "invalid plan");
        let cache = cache.to_owned();
        let target = id.to_owned();
        let parent = parent.to_owned();
        let job = std::thread::Builder::new()
            .name("hushc-warm-plan".into())
            .spawn(move || {
                let next = Snapshot::load(&cache, target, true)?;
                verify_parent(&next, &parent)?;
                let worker = if std::str::from_utf8(&next.files["main.rs"])?
                    .contains("// hush-warm-plan-v1")
                {
                    Some(Worker::warm(&next.executable())?)
                } else {
                    None
                };
                Ok((next, worker))
            })?;
        Ok(Self {
            id: id.to_owned(),
            job,
        })
    }
}
fn verify_parent(next: &Snapshot, parent: &str) -> Result<()> {
    let report: serde_json::Value = serde_json::from_slice(
        next.files
            .get("performance.json")
            .context("unmeasured candidate")?,
    )?;
    ensure!(
        report["parent"] == parent && report["winner"].is_string(),
        "wrong optimization baseline"
    );
    Ok(())
}
pub(super) fn promote(
    root: &Path,
    cache: &Path,
    active: &mut Snapshot,
    worker: &mut Worker,
    parent: &str,
    pid: &str,
    id: &str,
    pending: &mut Option<WarmPlan>,
) -> Result<String> {
    let _guard = lock(cache, "lock")?;
    ensure!(
        active.id == parent && worker.pid().to_string() == pid && published(cache)? == parent,
        "stale benchmark: live or published build changed"
    );
    let (next, warmed) = if pending.as_ref().is_some_and(|p| p.id == id) {
        if !pending.as_ref().unwrap().job.is_finished() {
            return Ok("warming".into());
        }
        pending
            .take()
            .unwrap()
            .job
            .join()
            .map_err(|_| anyhow::anyhow!("plan staging failed"))??
    } else {
        (Snapshot::load(cache, id.to_owned(), true)?, None)
    };
    verify_parent(&next, parent)?;
    install(root, cache, active, worker, next, warmed)
}

pub(super) fn revert(
    root: &Path,
    cache: &Path,
    active: &mut Snapshot,
    worker: &mut Worker,
    id: &str,
    pid: &str,
) -> Result<String> {
    let _guard = lock(cache, "lock")?;
    ensure!(
        active.id == id && published(cache)? == id && worker.pid().to_string() == pid,
        "stale regression"
    );
    let report: serde_json::Value = serde_json::from_slice(
        active
            .files
            .get("performance.json")
            .context("no previous plan")?,
    )?;
    let parent = report["parent"].as_str().context("invalid parent")?;
    let next = Snapshot::load(cache, parent.to_owned(), true)?;
    install(root, cache, active, worker, next, None)
}
fn install(
    root: &Path,
    cache: &Path,
    active: &mut Snapshot,
    worker: &mut Worker,
    next: Snapshot,
    warmed: Option<Worker>,
) -> Result<String> {
    let (committed, message) =
        worker.replace_ready(&next.executable(), true, warmed, |tick, paused, data| {
            let state = session_bytes(&next.id, tick, paused, data);
            next.publish(root, cache, false, Some(&state))
                .map_err(io::Error::other)
        })?;
    ensure!(committed, "{message}");
    *active = next;
    Ok(format!("{message}. Active artifact {}", &active.id[..16]))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn device_profiles_use_live_particles_and_respect_limits() {
        let graph=json!({"graphics":{"draws":[{"Particles":{"buffers":{"position_velocity":{"elements":6}},"partition":{"cell_pixels":4}}}]}}).to_string();
        let profile = |xs: [f32; 6]| {
            let mut bytes = b"heap and header".to_vec();
            for x in xs {
                bytes.extend(x.to_le_bytes());
                bytes.extend([0; 12]);
            }
            workload(graph.as_bytes(), &bytes).unwrap()
        };
        let base = (128, 0, 0);
        let sparse = profile([1., 5., 9., 13., 17., 21.]);
        let paired = profile([1., 2., 5., 6., 9., 10.]);
        let dense = profile([1., 2., 3., 5., 6., 7.]);
        assert_eq!(device_plan(&sparse, 32, 256, base).unwrap(), ((128, 0), 64));
        assert_eq!(device_plan(&paired, 32, 256, base).unwrap(), ((128, 2), 64));
        assert_eq!(device_plan(&dense, 32, 256, base).unwrap(), ((64, 1), 256));
        assert_eq!(device_plan(&dense, 32, 128, base).unwrap(), ((64, 1), 128));
        assert_eq!(
            device_plan(&dense, 32, 128, (64, 1, 128)).unwrap(),
            ((128, 1), 64)
        );
        assert!(device_plan(&dense, 32, 32, base).is_err());
    }
    #[test]
    fn model_winner_can_be_benchmarked_again() {
        for layout in 3..=33 {
            let plans = seeds(&group_setting((128, layout))).unwrap();
            assert_eq!(plans[0], (128, layout));
            assert_eq!(synthesize(&plans, &[1, 5, 3, 7, 8]), (256, 1));
        }
    }

    #[test]
    fn profile_guides_spatial_width() {
        for x in [64, 128, 256] {
            let plans = seeds(&group_setting((x, 1))).unwrap();
            assert_eq!(plans[0], (x, 1));
            assert_eq!(
                synthesize(&plans, &[10, 4, 9, 50, 30]),
                (if x == 64 { 256 } else { 64 }, 1)
            );
            assert_eq!(synthesize(&plans, &[10, 8, 3, 50, 5]), (256, 2));
        }
    }
    #[test]
    fn requires_repeatable_gain_and_no_tail_regression() {
        let scores = |mean, p95| Stats {
            mean,
            p95: vec![p95; 5],
            ready: vec![2_000_000; 5],
        };
        let base = scores(vec![100; 5], 120);
        let mut late = scores(vec![80; 5], 90);
        late.ready = vec![2_400_000; 5];
        assert!(!late.wins(&base));
        assert!(scores(vec![94, 91, 93, 99, 105], 120).wins(&base));
        assert!(!scores(vec![96; 5], 110).wins(&base));
        assert!(!scores(vec![90, 90, 90, 110, 110], 110).wins(&base));
        assert!(!scores(vec![80; 5], 121).wins(&base));
    }
}
