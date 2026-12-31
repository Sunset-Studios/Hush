//! A verified graph authenticates the complete build, including inspection
//! files. Only a checked private copy is ever executed by the managed player.
use super::*;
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
        check_saved(g, stage.path(), cases, None)?;
        files.insert("graph.json".to_string(), bytes);
        Ok(Self {
            id,
            name,
            files,
            stage,
        })
    }

    fn executable(&self) -> PathBuf {
        self.stage.path().join("candidate")
    }

    fn restore(&self, root: &Path, cache: &Path) -> Result<()> {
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
            if name != "graph.json" {
                changes.push((cache.join(name), Some(data.as_slice())));
            }
        }
        for name in OPTIONAL {
            if !self.files.contains_key(name) {
                changes.push((cache.join(name), None));
            }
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
        next.restore(root, cache).map_err(io::Error::other)
    })?;
    if committed {
        *active = next;
    } else if target.is_none() {
        active
            .restore(root, cache)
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

fn live(root: &Path, cache: &Path) -> Result<()> {
    let _live = lock(cache, "live.lock")?;
    let mut active = {
        let _guard = lock(cache, "lock")?;
        Snapshot::load(cache, published(cache)?, true)?
    };
    env::set_current_dir(root)?;
    let mut worker = Worker::start(&active.executable())?;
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
        let line = match rx.recv_timeout(std::time::Duration::from_millis(100)) {
            Ok(line) => line,
            Err(std::sync::mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        };
        let words = line.split_whitespace().collect::<Vec<_>>();
        match words.as_slice() {
            ["quit"] => break,
            ["reload"] => reply(switch(root, cache, &mut worker, &mut active, None)),
            ["rollback", id] => reply(switch(root, cache, &mut worker, &mut active, Some(id))),
            ["input", name] | ["input", name, _]
                if spec::identifier(name)
                    && words
                        .get(2)
                        .is_none_or(|n| n.parse::<f64>().is_ok_and(f64::is_finite)) =>
            {
                reply(
                    worker
                        .input(&words[1..].join(" "))
                        .map(|_| format!("Applied {name}"))
                        .map_err(Into::into),
                );
            }
            ["status"] | ["pause"] => {
                if words[0] == "pause" {
                    worker.send("pause")?;
                }
                reply(Ok(format!(
                    "Live artifact {} {}",
                    &active.id[..16],
                    worker.status()?
                )));
            }
            _ => reply(Err(anyhow::anyhow!(
                "use status, pause, reload, rollback ID or quit"
            ))),
        }
    }
    worker.stop();
    Ok(())
}

pub fn command(root: &Path, cache: &Path, action: &str, args: &[String]) -> Result<()> {
    match (action, args) {
        ("live", []) => live(root, cache),
        ("history", []) => {
            let _guard = lock(cache, "lock")?;
            history(cache)
        }
        ("rollback", [id]) => {
            let _live = lock(cache, "live.lock")?;
            let _guard = lock(cache, "lock")?;
            let target = Snapshot::load(cache, resolve(cache, id)?, false)?;
            target.restore(root, cache)?;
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
