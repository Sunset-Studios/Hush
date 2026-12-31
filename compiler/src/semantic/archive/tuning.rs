//! Background raster specialization. All work happens on private copies.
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
}

fn median(values: &[u64]) -> u64 {
    let mut sorted = values.to_vec();
    sorted.sort_unstable();
    sorted[sorted.len() / 2]
}

impl Stats {
    fn wins(&self, base: &Self) -> bool {
        median(&self.mean) * 100 <= median(&base.mean) * 95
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

fn variant(base: &Snapshot, source: &str, mode: usize) -> Result<tempfile::TempDir> {
    let stage = tempfile::tempdir()?;
    let dir = stage.path();
    for (name, data) in &base.files {
        if private_file(name) {
            fs::write(dir.join(name), data)?;
        }
    }
    let body = source.replace(
        "const RASTER: u8 = 0;",
        &format!("const RASTER: u8 = {mode};"),
    );
    fs::write(dir.join("main.rs"), body)?;
    let args: Vec<String> = serde_json::from_slice(&base.files["relink.json"])?;
    let mut cmd = Command::new("rustc");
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
// final two u64s are the only bytes excluded from the comparison.
fn sample(
    dir: &Path,
    input: &Path,
    reference: &mut Option<blake3::Hash>,
    stats: &mut Stats,
) -> Result<()> {
    use std::io::{Read, Seek, SeekFrom};
    let mut output = tempfile::tempfile_in(dir)?;
    let child = Command::new(dir.join("candidate"))
        .current_dir(dir)
        .arg("--hush-measure")
        .env_clear()
        .stdin(fs::File::open(input)?)
        .stdout(output.try_clone()?)
        .stderr(Stdio::piped())
        .spawn()?;
    native::finish(child, 30)?;
    let len = output.metadata()?.len();
    ensure!(len > 16, "missing replay data");
    output.seek(SeekFrom::Start(0))?;
    let mut hash = blake3::Hasher::new();
    io::copy(&mut Read::by_ref(&mut output).take(len - 16), &mut hash)?;
    let actual = hash.finalize();
    ensure!(
        *reference.get_or_insert(actual) == actual,
        "replay changed typed state or RGB output"
    );
    let mut bytes = [0; 8];
    for times in [&mut stats.mean, &mut stats.p95] {
        output.read_exact(&mut bytes)?;
        let ns = u64::from_le_bytes(bytes);
        ensure!((1..=30_000_000_000).contains(&ns), "invalid frame timing");
        times.push(ns);
    }
    Ok(())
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
    let input = base.stage.path().join("sample");
    fs::write(&input, bytes)?;
    let spans = variant(&base, source, 1)?;
    let dirty = variant(&base, source, 2)?;
    let dirs = [base.stage.path(), spans.path(), dirty.path()];
    let mut results: [Stats; 3] = Default::default();
    let mut reference = None;
    for round in 0..ROUNDS {
        for offset in 0..3 {
            let i = (round + offset) % 3;
            sample(dirs[i], &input, &mut reference, &mut results[i])
                .with_context(|| format!("{} replay", NAMES[i]))?;
        }
    }
    let measurements: Vec<_> = results
        .iter()
        .enumerate()
        .map(|(i, s)| {
            json!({
                "name": NAMES[i],
                "mean_ns": median(&s.mean),
                "p95_ns": median(&s.p95),
                "rounds_ns": s.mean,
                "rounds_p95_ns": s.p95
            })
        })
        .collect();
    let best = (1..3)
        .filter(|&i| results[i].wins(&results[0]))
        .min_by_key(|&i| median(&results[i].mean));
    let mut report = json!({"parent":parent,"tick":tick,"measurements":measurements,"winner":best.map(|i|NAMES[i])});
    let _guard = lock(cache, "lock")?;
    ensure!(
        published(cache)? == parent,
        "published build changed during optimization"
    );
    if let Some(i) = best {
        let mut graph: Graph = serde_json::from_slice(&base.files["graph.json"])?;
        let archive = directory(&cache.join("artifacts"))?;
        let stage = tempfile::tempdir_in(&archive)?;
        for (name, data) in &base.files {
            if name != "graph.json" {
                fs::write(stage.path().join(name), data)?;
            }
        }
        for (name, data) in [
            ("main.rs", fs::read(dirs[i].join("main.rs"))?),
            ("performance.json", serde_json::to_vec(&report)?),
        ] {
            graph.bundle.insert(name.into(), digest(&data));
            fs::write(stage.path().join(name), data)?;
        }
        let candidate = dirs[i].join("candidate");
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

pub(super) fn promote(
    root: &Path,
    cache: &Path,
    active: &mut Snapshot,
    worker: &mut Worker,
    parent: &str,
    pid: &str,
    id: &str,
) -> Result<String> {
    let _guard = lock(cache, "lock")?;
    ensure!(
        active.id == parent && worker.pid().to_string() == pid && published(cache)? == parent,
        "stale benchmark: live or published build changed"
    );
    let next = Snapshot::load(cache, id.to_owned(), true)?;
    let report: serde_json::Value = serde_json::from_slice(
        next.files
            .get("performance.json")
            .context("unmeasured candidate")?,
    )?;
    ensure!(
        report["parent"] == parent && report["winner"].is_string(),
        "wrong optimization baseline"
    );
    let (committed, message) = worker.replace(&next.executable(), true, |tick, paused, data| {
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
    fn requires_repeatable_gain_and_no_tail_regression() {
        let scores = |mean, p95| Stats {
            mean,
            p95: vec![p95; 5],
        };
        let base = scores(vec![100; 5], 120);
        assert!(scores(vec![94, 91, 93, 99, 105], 120).wins(&base));
        assert!(!scores(vec![96; 5], 110).wins(&base));
        assert!(!scores(vec![90, 90, 90, 110, 110], 110).wins(&base));
        assert!(!scores(vec![80; 5], 121).wins(&base));
    }
}
