//! A verified graph authenticates the complete build, including inspection
//! files. Only a checked private copy is ever executed by the managed player.
use super::*;
pub mod tuning;
use crate::supervisor::Worker;
use std::{
    io::{self, BufRead, Write},
    os::unix::fs::PermissionsExt,
    time::UNIX_EPOCH,
};

const OPTIONAL: [&str; 6] = [
    "input",
    "hushc.lock",
    "native.c",
    "codec.c",
    "foreign.c",
    "batch.c",
];

fn read(path: &Path) -> Result<Vec<u8>> {
    ensure!(
        path.symlink_metadata()?.is_file(),
        "expected regular file {}",
        path.display()
    );
    Ok(fs::read(path)?)
}

pub(super) fn retain(
    c: &Compiler,
    g: &mut Graph,
    candidate: &Path,
    cached_plan: bool,
) -> Result<Vec<u8>> {
    let base = directory(&c.cache.join("artifacts"))?;
    let stage = tempfile::tempdir_in(&base)?;
    let dir = stage.path();
    let mut names: Vec<_> = g.bundle.keys().cloned().collect();
    names.extend(["main.rs", "manifest.json", "cases"].map(String::from));
    if cached_plan {
        names.push("hushc.lock".into());
    }
    if c.cache.join("input").is_file() {
        names.push("input".into());
    }
    if c.application.is_some() {
        for name in &OPTIONAL[2..] {
            if c.cache.join(name).is_file() {
                names.push(name.to_string());
            }
        }
    }
    for name in names {
        let data = read(&c.cache.join(&name))?;
        let sum = digest(&data);
        ensure!(
            g.bundle.get(&name).is_none_or(|expected| *expected == sum),
            "changed build file {name}"
        );
        fs::write(dir.join(&name), data)?;
        g.bundle.insert(name, sum);
    }
    if c.application.is_some() {
        let stage = candidate.parent().unwrap();
        for entry in fs::read_dir(stage)? {
            let entry = entry?;
            let name = entry.file_name().to_string_lossy().into_owned();
            if tuning::private_file(&name) {
                let data = read(&entry.path())?;
                fs::write(dir.join(&name), &data)?;
                g.bundle.insert(name, digest(&data));
            }
        }
    }
    g.session_version = c.application.is_some().then_some(1);
    g.surface_version = c.application.is_some().then_some(1);
    seal(&base, stage, g, candidate)
}

fn seal(base: &Path, stage: tempfile::TempDir, g: &Graph, candidate: &Path) -> Result<Vec<u8>> {
    let dir = stage.path();
    let bytes = serde_json::to_vec_pretty(g)?;
    let path = base.join(digest(&bytes));
    fs::write(dir.join("graph.json"), &bytes)?;
    fs::copy(candidate, dir.join("program"))?;
    if path.exists() {
        ensure!(
            path.symlink_metadata()?.is_dir(),
            "unexpected artifact path"
        );
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            ensure!(
                read(&path.join(entry.file_name()))? == fs::read(entry.path())?,
                "existing artifact changed"
            );
        }
    } else {
        fs::rename(dir, &path)?;
    }
    Ok(bytes)
}

fn valid(id: &str) -> bool {
    (12..=64).contains(&id.len())
        && id
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn entries(cache: &Path) -> Result<Vec<String>> {
    let base = directory(&cache.join("artifacts"))?;
    let mut list = vec![];
    for entry in fs::read_dir(base)? {
        let entry = entry?;
        let id = entry.file_name().to_string_lossy().into_owned();
        if id.len() == 64 && valid(&id) && entry.file_type()?.is_dir() {
            list.push(id);
        }
    }
    Ok(list)
}

fn resolve(cache: &Path, prefix: &str) -> Result<String> {
    ensure!(valid(prefix), "use 12–64 lowercase hex digits from history");
    let mut ids = entries(cache)?
        .into_iter()
        .filter(|id| id.starts_with(prefix));
    let id = ids.next().context("unknown artifact")?;
    ensure!(ids.next().is_none(), "ambiguous artifact ID");
    Ok(id)
}

fn graph(cache: &Path, id: &str) -> Result<(Vec<u8>, Graph)> {
    ensure!(id.len() == 64 && valid(id), "invalid artifact ID");
    let dir = directory(&cache.join("artifacts"))?.join(id);
    ensure!(dir.symlink_metadata()?.is_dir(), "unexpected artifact path");
    let bytes = read(&dir.join("graph.json"))?;
    ensure!(
        digest(&bytes) == id && receipt(&bytes)?.is_file(),
        "unrecognized artifact, rebuild locally"
    );
    let g: Graph = serde_json::from_slice(&bytes)?;
    ensure!(
        spec::identifier(&g.name) && !g.bundle.is_empty(),
        "invalid archived graph"
    );
    Ok((bytes, g))
}

fn published(cache: &Path) -> Result<String> {
    Ok(digest(&read(&cache.join("graph.json"))?))
}

fn history(cache: &Path) -> Result<()> {
    let current = published(cache).ok();
    let mut rows = vec![];
    for id in entries(cache)? {
        let path = cache.join("artifacts").join(&id);
        let date = path
            .metadata()?
            .modified()?
            .duration_since(UNIX_EPOCH)?
            .as_millis();
        let label = match graph(cache, &id) {
            Ok((_, g)) => format!(
                "{} {}",
                g.name,
                if g.bundle.contains_key("native.c") {
                    "application"
                } else {
                    "native"
                }
            ),
            Err(_) => "unrecognized".into(),
        };
        let marker = if current.as_ref() == Some(&id) {
            "published"
        } else {
            "saved"
        };
        rows.push((date, format!("{} {marker} {label} {date}", &id[..16])));
    }
    rows.sort_unstable();
    if rows.is_empty() {
        println!("No saved artifacts. Build a native project first.");
    }
    for (_, line) in rows.iter().rev() {
        println!("{line}");
    }
    Ok(())
}

struct Snapshot {
    exact: bool,
    surface: bool,
    graphics: bool,
    id: String,
    name: String,
    files: BTreeMap<String, Vec<u8>>,
    stage: tempfile::TempDir,
}

impl Snapshot {
    fn load(cache: &Path, id: String, app: bool) -> Result<Self> {
        let (bytes, g) = graph(cache, &id)?;
        ensure!(
            !app || g.bundle.contains_key("native.c"),
            "live requires a native application"
        );
        let dir = cache.join("artifacts").join(&id);
        let mut files = BTreeMap::new();
        for (name, expected) in &g.bundle {
            ensure!(
                Path::new(name).file_name().and_then(|s| s.to_str()) == Some(name),
                "invalid artifact filename"
            );
            let data = read(&dir.join(name))?;
            ensure!(&digest(&data) == expected, "archived {name} changed");
            files.insert(name.clone(), data);
        }
        let binary = read(&dir.join("program"))?;
        ensure!(
            Some(digest(&binary)) == g.binary,
            "archived executable changed"
        );
        let stage = tempfile::tempdir()?;
        let path = stage.path().join("candidate");
        fs::write(&path, binary)?;
        fs::set_permissions(&path, fs::Permissions::from_mode(0o700))?;
        let name = g.name.clone();
        let cases = std::str::from_utf8(&files["cases"])?;
        ensure!(
            digest(cases.as_bytes()) == g.suite,
            "archived suite changed"
        );
        // Legacy workers export only their migration fields.
        let exact = g.session_version == Some(1);
        let surface = g.surface_version == Some(1);
        let graphics = g.graphics.is_some();
        check_saved(g, stage.path(), cases, None)?;
        files.insert("graph.json".to_string(), bytes);
        Ok(Self {
            exact,
            surface,
            graphics,
            id,
            name,
            files,
            stage,
        })
    }

    fn executable(&self) -> PathBuf {
        self.stage.path().join("candidate")
    }

    fn restore(&self, root: &Path, cache: &Path, offline: bool) -> Result<()> {
        self.publish(root, cache, offline, None)
    }

    fn publish(
        &self,
        root: &Path,
        cache: &Path,
        offline: bool,
        checkpoint: Option<&[u8]>,
    ) -> Result<()> {
        let history = directory(&cache.join("history"))?;
        let output = directory(&root.join("build"))?;
        let g: Graph = serde_json::from_slice(&self.files["graph.json"])?;
        save(
            &history.join(format!("{}.json", g.manifest)),
            &self.files["manifest.json"],
        )?;
        save(
            &history.join(format!("{}.cases", g.suite)),
            &self.files["cases"],
        )?;
        save(
            &history.join(format!("{}.graph.json", self.id)),
            &self.files["graph.json"],
        )?;
        let mut changes = vec![];
        for (name, data) in &self.files {
            if name != "graph.json" && !tuning::private_file(name) {
                changes.push((cache.join(name), Some(data.as_slice())));
            }
        }
        for name in OPTIONAL {
            if !self.files.contains_key(name) {
                changes.push((cache.join(name), None));
            }
        }
        // Keep the previous session and the offline selection in the
        // same publication transaction, including rollback on I/O failure.
        let session = cache.join("session");
        if let Some(data) = checkpoint {
            changes.push((session.clone(), Some(data)));
        }
        let previous;
        if offline && session.try_exists()? {
            previous = read(&session)?;
            changes.push((cache.join("session.previous"), Some(&previous)));
            changes.push((session, None));
        }
        let executable = read(&self.executable())?;
        let binary = output.join(&self.name);
        changes.push((binary.clone(), Some(&executable)));
        changes.push((cache.join("graph.json"), Some(&self.files["graph.json"])));
        replace_files(changes, &binary)
    }
}

/// Stage the complete replacement before touching the current build. Keep
/// previous inodes available for rollback if any subsequent rename fails.
fn replace_files(changes: Vec<(PathBuf, Option<&[u8]>)>, binary: &Path) -> Result<()> {
    let mut staged = Vec::new();
    for (path, data) in changes {
        let parent = path.parent().unwrap();
        let backup = if path.try_exists()? {
            ensure!(
                path.symlink_metadata()?.is_file(),
                "unexpected publication target"
            );
            let dir = tempfile::tempdir_in(parent)?;
            fs::hard_link(&path, dir.path().join("previous"))?;
            Some(dir)
        } else {
            None
        };
        let next = if let Some(data) = data {
            let mut file = tempfile::NamedTempFile::new_in(parent)?;
            file.write_all(data)?;
            if path == binary {
                file.as_file()
                    .set_permissions(fs::Permissions::from_mode(0o700))?;
            }
            Some(file)
        } else {
            None
        };
        staged.push((path, backup, next));
    }
    for (index, (path, backup, next)) in staged.iter().enumerate() {
        let result = match next {
            Some(file) => fs::rename(file.path(), path),
            None if backup.is_some() => fs::remove_file(path),
            None => Ok(()),
        };
        if let Err(error) = result {
            for (path, backup, next) in staged[..index].iter().rev() {
                if let Some(dir) = backup {
                    fs::rename(dir.path().join("previous"), path)?;
                } else if next.is_some() {
                    fs::remove_file(path)?;
                }
            }
            return Err(error.into());
        }
    }
    Ok(())
}

fn lock(cache: &Path, name: &str) -> Result<fs::File> {
    let file = fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(false)
        .open(cache.join(name))?;
    file.try_lock()
        .with_context(|| format!("project busy ({name})"))?;
    Ok(file)
}

fn switch(
    root: &Path,
    cache: &Path,
    worker: &mut Worker,
    active: &mut Snapshot,
    target: Option<&str>,
) -> Result<String> {
    let _guard = lock(cache, "lock")?;
    let id = match target {
        Some(prefix) => resolve(cache, prefix)?,
        None => published(cache)?,
    };
    let next = Snapshot::load(cache, id, true)?;
    let (committed, message) = worker.reload(&next.executable(), || {
        next.restore(root, cache, false).map_err(io::Error::other)
    })?;
    if committed {
        *active = next;
    } else if target.is_none() {
        active
            .restore(root, cache, false)
            .context("live worker retained but disk rollback failed")?;
    }
    Ok(format!("{message}. Active artifact {}", &active.id[..16]))
}

fn reply(result: Result<String>) {
    let message = match result {
        Ok(message) => serde_json::json!({"message":message}),
        Err(error) => serde_json::json!({"error":format!("{error:#}")}),
    };
    println!("{message}");
}

fn checkpoint(cache: &Path, active: &Snapshot, worker: &mut Worker) -> Result<String> {
    let (tick, paused, bytes) = worker.checkpoint(active.exact)?;
    ensure!(!bytes.is_empty(), "could not capture session");
    let data = session_bytes(&active.id, tick, paused, &bytes);
    save(&cache.join("session"), &data)?;
    Ok(format!(
        "Saved artifact {} tick {tick} paused {paused}",
        &active.id[..16]
    ))
}

fn session_bytes(id: &str, tick: u64, paused: bool, bytes: &[u8]) -> Vec<u8> {
    let mut data = format!("session1 {id} {tick} {paused}\n").into_bytes();
    data.extend_from_slice(bytes);
    data.extend_from_slice(digest(&data).as_bytes());
    data
}

fn read_session(cache: &Path) -> Result<(String, u64, bool, Vec<u8>)> {
    use std::io::Read;
    let path = cache.join("session");
    ensure!(
        path.symlink_metadata()?.is_file(),
        "unexpected session path"
    );
    let limit = crate::supervisor::MAX_BYTES + 256;
    let mut data = Vec::new();
    fs::File::open(path)?
        .take((limit + 1) as u64)
        .read_to_end(&mut data)?;
    ensure!((65..=limit).contains(&data.len()), "invalid session size");
    let (data, checksum) = data.split_at(data.len() - 64);
    ensure!(
        digest(data).as_bytes() == checksum,
        "session checksum mismatch"
    );
    let end = data
        .iter()
        .position(|b| *b == b'\n')
        .context("missing session header")?;
    let fields = std::str::from_utf8(&data[..end])?
        .split_whitespace()
        .collect::<Vec<_>>();
    let ["session1", id, tick, paused] = fields.as_slice() else {
        anyhow::bail!("invalid session header")
    };
    let bytes = &data[end + 1..];
    ensure!(
        (1..=crate::supervisor::MAX_BYTES).contains(&bytes.len()),
        "invalid session payload"
    );
    Ok((
        id.to_string(),
        tick.parse()?,
        paused.parse()?,
        bytes.to_vec(),
    ))
}

fn resume(cache: &Path) -> Result<(Snapshot, Worker)> {
    let (id, tick, paused, bytes) = read_session(cache)?;
    let active = Snapshot::load(cache, id, true)?;
    let mode = if active.exact { "restart" } else { "prepare" };
    let worker = Worker::prepare(mode, &active.executable(), tick, paused, &bytes)?;
    Ok((active, worker))
}

// Capture a coherent snapshot between ticks. Keep at most one immutable
// payload in flight, and join it before any newer session can be committed.
#[derive(Default)]
struct Autosave(Option<std::thread::JoinHandle<Result<()>>>);

impl Autosave {
    fn start(&mut self, cache: &Path, active: &Snapshot, worker: &mut Worker) -> Result<()> {
        if self.0.as_ref().is_some_and(|job| !job.is_finished()) {
            return Ok(());
        }
        self.drain();
        let (tick, paused, bytes) = worker.checkpoint(active.exact)?;
        ensure!(!bytes.is_empty(), "empty automatic checkpoint");
        let path = cache.join("session");
        let id = active.id.clone();
        self.0 = Some(
            std::thread::Builder::new()
                .name("hushc-autosave".into())
                .spawn(move || save(&path, &session_bytes(&id, tick, paused, &bytes)))?,
        );
        Ok(())
    }

    fn drain(&mut self) {
        if let Some(job) = self.0.take() {
            match job.join() {
                Ok(Ok(())) => (),
                Ok(Err(error)) => eprintln!("Autosave failed: {error:#}"),
                Err(_) => eprintln!("Autosave thread failed"),
            }
        }
    }
}
impl Drop for Autosave {
    fn drop(&mut self) {
        self.drain();
    }
}

fn live(root: &Path, cache: &Path, fresh: bool) -> Result<()> {
    let _live = lock(cache, "live.lock")?;
    env::set_current_dir(root)?;
    let (mut active, mut worker) = {
        let _guard = lock(cache, "lock")?;
        if !fresh && cache.join("session").try_exists()? {
            resume(cache).context("cannot resume saved session. Use /hushc fresh to start over")?
        } else {
            let active = Snapshot::load(cache, published(cache)?, true)?;
            let mut worker = Worker::start(&active.executable())?;
            checkpoint(cache, &active, &mut worker)?;
            (active, worker)
        }
    };
    let mut staging = None;
    let mut autosave = Autosave::default();
    let mut last_save = std::time::Instant::now();
    reply(Ok(format!(
        "Live artifact {} {}",
        &active.id[..16],
        worker.status()?
    )));
    let (tx, rx) = std::sync::mpsc::sync_channel(16);
    std::thread::spawn(move || {
        for line in io::stdin().lock().lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    while worker.running()? {
        if last_save.elapsed() >= std::time::Duration::from_secs(5) {
            if let Err(error) = autosave.start(cache, &active, &mut worker) {
                eprintln!("Autosave failed: {error:#}");
            }
            last_save = std::time::Instant::now();
        }
        let line = match rx.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(line) => line,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        };
        let words = line.split_whitespace().collect::<Vec<_>>();
        if !matches!(
            words.first().copied(),
            Some("surface" | "graphics" | "event" | "frame" | "status")
        ) {
            autosave.drain();
        }
        if words == ["quit"] {
            break;
        }
        let result: Result<String> = (|| match words.as_slice() {
            ["surface" | "graphics"]
                if active.surface && env::var_os("HUSHC_SURFACE").is_some() =>
            {
                let header = worker.surface(words[0] == "graphics" && active.graphics)?;
                Ok(format!("{} {header}", &active.id[..16]))
            }
            ["event", kind, x, y, code] => {
                ensure!(active.surface, "rebuild and reload for direct input");
                ensure!(
                    matches!(*kind, "down" | "up" | "move" | "keydown" | "keyup"),
                    "unknown input"
                );
                let (x, y, code) = (x.parse::<u16>()?, y.parse::<u16>()?, code.parse::<u16>()?);
                ensure!(x < 4096 && y < 4096 && code < 256, "invalid input");
                worker.input(&format!("@{kind} {x} {y} {code}"))?;
                Ok(format!("Applied {kind}"))
            }
            ["frame" | "surface" | "graphics"] => {
                ensure!(
                    active.exact,
                    "rebuild and reload this application for preview"
                );
                Ok(format!("{} {}", &active.id[..16], worker.frame()?))
            }
            ["checkpoint"] => checkpoint(cache, &active, &mut worker),
            ["sample"] => {
                ensure!(
                    active.files.contains_key("relink.json"),
                    "rebuild and reload to enable optimization"
                );
                ensure!(
                    published(cache)? == active.id,
                    "reload the published build before optimizing"
                );
                checkpoint(cache, &active, &mut worker)?;
                Ok(format!("{} {}", active.id, worker.pid()))
            }
            ["gpu-profile"] => {
                let report = active
                    .files
                    .get("performance.json")
                    .map(|data| serde_json::from_slice::<serde_json::Value>(data))
                    .transpose()?;
                Ok(serde_json::json!({"id":active.id,"pid":worker.pid().to_string(),"report":report}).to_string())
            }
            ["revert-plan", id, pid] => {
                tuning::revert(root, cache, &mut active, &mut worker, id, pid)
            }
            ["discard-plan"] => {
                staging = None;
                Ok("cancelled".into())
            }
            ["stage-plan", parent, pid, id] => {
                ensure!(
                    active.id == *parent
                        && worker.pid().to_string() == *pid
                        && published(cache)? == *parent,
                    "stale benchmark"
                );
                staging = Some(tuning::WarmPlan::start(cache, id, parent)?);
                Ok("staging".to_owned())
            }
            ["promote", parent, pid, id] => tuning::promote(
                root,
                cache,
                &mut active,
                &mut worker,
                parent,
                pid,
                id,
                &mut staging,
            ),
            ["reload"] | ["rollback", _] => {
                staging = None;
                switch(root, cache, &mut worker, &mut active, words.get(1).copied())
            }
            ["input", name] | ["input", name, _]
                if spec::identifier(name)
                    && words
                        .get(2)
                        .is_none_or(|n| n.parse::<f64>().is_ok_and(f64::is_finite)) =>
            {
                worker.input(&words[1..].join(" "))?;
                Ok(format!("Applied {name}"))
            }
            ["status"] | ["pause"] => {
                if words[0] == "pause" {
                    worker.send("pause")?;
                }
                Ok(format!(
                    "Live artifact {} {}",
                    &active.id[..16],
                    worker.status()?
                ))
            }
            _ => anyhow::bail!("use status, checkpoint, pause, input, reload, rollback ID or quit"),
        })();
        reply(result.and_then(|message| {
            if matches!(
                words.first().copied(),
                Some("reload" | "rollback" | "pause" | "input")
            ) {
                checkpoint(cache, &active, &mut worker)
                    .with_context(|| format!("{message}, but session save failed"))?;
                last_save = std::time::Instant::now();
            }
            Ok(message)
        }));
    }
    autosave.drain();
    checkpoint(cache, &active, &mut worker)?;
    worker.stop();
    Ok(())
}

// Exchange the canvas payload only. Artifact identity and the session
// checksum are always supplied locally, never taken from the preview.
fn exchange(cache: &Path, import: bool) -> Result<()> {
    use std::io::Read;
    let _live = lock(cache, "live.lock")?;
    let _guard = lock(cache, "lock")?;
    let file = cache.join("particles.snapshot");
    let bytes = if import {
        ensure!(
            file.symlink_metadata()?.is_file(),
            "unexpected checkpoint path"
        );
        let mut bytes = vec![];
        fs::File::open(&file)?
            .take(crate::supervisor::MAX_BYTES as u64 + 1)
            .read_to_end(&mut bytes)?;
        ensure!(
            bytes.len() <= crate::supervisor::MAX_BYTES,
            "oversized checkpoint"
        );
        bytes
    } else {
        read_session(cache)?.3
    };
    let end = bytes
        .iter()
        .take(1536)
        .position(|&b| b == b'\n')
        .context("missing particle header")?;
    let header = std::str::from_utf8(&bytes[..end])?;
    let fields = header.split_ascii_whitespace().collect::<Vec<_>>();
    let ["canvas1", tick, "1", "seconds", gas] = fields.as_slice() else {
        anyhow::bail!("expected particle state")
    };
    ensure!(
        gas.starts_with("gas1:") || gas.starts_with("gas2:"),
        "expected particle schema"
    );
    let tick = tick.parse::<u32>()?;
    if import {
        let active = Snapshot::load(cache, published(cache)?, true)?;
        let mut worker =
            Worker::prepare("promote", &active.executable(), tick.into(), true, &bytes)?;
        worker.stop();
        save(
            &cache.join("session"),
            &session_bytes(&active.id, tick.into(), true, &bytes),
        )?;
        println!("Imported paused particle session at tick {tick}");
    } else {
        save(&file, &bytes)?;
        println!("Exported particle checkpoint at tick {tick}");
    }
    Ok(())
}

pub fn command(root: &Path, cache: &Path, action: &str, args: &[String]) -> Result<()> {
    match (action, args) {
        ("gpu-import", []) => exchange(cache, true),
        ("gpu-export", []) => exchange(cache, false),
        ("live", []) => live(root, cache, false),
        ("live", [flag]) if flag == "--fresh" => live(root, cache, true),
        ("history", []) => {
            let _guard = lock(cache, "lock")?;
            history(cache)
        }
        ("rollback", [id]) => {
            let _live = lock(cache, "live.lock")?;
            let _guard = lock(cache, "lock")?;
            let target = Snapshot::load(cache, resolve(cache, id)?, false)?;
            target.restore(root, cache, true)?;
            println!(
                "Restored verified artifact {} to build/{}",
                &target.id[..16],
                target.name
            );
            Ok(())
        }
        _ => anyhow::bail!("use history PROJECT, rollback PROJECT ID or live PROJECT"),
    }
}
