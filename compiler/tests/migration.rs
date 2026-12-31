#![cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Output, Stdio},
};

fn project() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    fs::copy("examples/markers/Canvas.md", dir.path().join("Canvas.md")).unwrap();
    dir
}
fn build(root: &Path, plan: &Value) -> Output {
    let mut lock: Value =
        serde_json::from_str(include_str!("../examples/markers/hushc.lock")).unwrap();
    lock["plan"] = plan.clone();
    fs::write(root.join("hushc.lock"), serde_json::to_vec(&lock).unwrap()).unwrap();
    Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg("build")
        .arg(root)
        .output()
        .unwrap()
}
fn compile(root: &Path, plan: &Value) {
    let out = build(root, plan);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}
fn run(root: &Path, flag: &str, n: &str, bytes: &[u8]) -> Output {
    let mut child = Command::new(root.join("build/program"))
        .args([flag, n])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(bytes).unwrap();
    child.wait_with_output().unwrap()
}
fn original() -> Value {
    json!({"width":64,"height":64,"background":"000000","collections":{
        "bins":{"count":2,"ids":["red","blue"],"init":{"x":"10+10*i","old":7},"update":{"x":"x+1"},"actions":{},"draw":[]},
        "tags":{"count":2,"ids":["red","blue"],"init":{"which":"1-i","y":0},"update":{"y":"bins[which].x"},"actions":{},"draw":[{"x":2,"y":"y","w":1,"h":1,"color":"ffffff"}]}
    }})
}

#[test]
fn migration_remaps_references_and_preserves_only_declared_fields() {
    let dir = project();
    let root = dir.path();
    let mut plan = original();
    compile(root, &plan);
    let snapshot = run(root, "--snapshot", "4", &[]);
    assert!(snapshot.status.success());
    let groups = &mut plan["collections"];
    groups["bins"]["ids"] = json!(["blue", "green", "red"]);
    groups["bins"]["count"] = json!(3);
    groups["bins"]["init"] = json!({"x":100,"added":99});
    groups["tags"]["ids"] = json!(["blue", "red"]);
    groups["tags"]["init"]["old"] = json!(42);
    compile(root, &plan);
    let result = run(root, "--resume", "1", &snapshot.stdout);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let scene: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(scene["tick"], 5);
    assert_eq!(scene["fields"], json!(["added", "old", "which", "x", "y"]));
    assert_eq!(
        scene["rows"],
        json!([
            [99., 0., 0., 25., 0.],
            [99., 0., 0., 101., 0.],
            [99., 0., 0., 15., 0.],
            [0., 42., 2., 0., 14.],
            [0., 42., 0., 0., 24.]
        ])
    );
    let text = String::from_utf8(snapshot.stdout).unwrap();
    for invalid in [
        text.replace("red blue ", "red missing "),
        text.replace("blue red ", "red red "),
        text.replace("which:bins", "which:tags"),
        text.replace("hush2 canvas", "hush2 physics"),
        text.replace("14.0", "NaN"),
        text.trim().to_string(),
    ] {
        assert_ne!(invalid, text);
        assert!(
            !run(root, "--resume", "1", invalid.as_bytes())
                .status
                .success()
        );
    }
    plan["collections"]["bins"]["ids"] = json!(["blue", "green", "orange"]);
    compile(root, &plan);
    let dangling = run(root, "--resume", "0", text.as_bytes());
    assert!(
        !dangling.status.success()
            && String::from_utf8_lossy(&dangling.stderr)
                .contains("dangling object reference bins.red")
    );
}

#[test]
fn duplicate_or_incomplete_id_lists_cannot_replace_a_verified_program() {
    let dir = project();
    let root = dir.path();
    let mut plan = original();
    compile(root, &plan);
    let saved = fs::read(root.join("build/program")).unwrap();
    for ids in [
        json!(["a", "a"]),
        json!(["a"]),
        json!(["#0", "abc"]),
        json!(["one", "a.b"]),
    ] {
        plan["collections"]["bins"]["ids"] = ids;
        assert!(!build(root, &plan).status.success());
        assert_eq!(saved, fs::read(root.join("build/program")).unwrap());
    }
}

#[test]
fn symbolic_reads_resolve_after_reordering_and_fail_on_deletion() {
    let dir = project();
    let root = dir.path();
    let mut plan = original();
    plan["collections"]["tags"]["update"]["y"] = json!("bins[blue].x");
    for (ids, y) in [(json!(["red", "blue"]), 20.), (json!(["blue", "red"]), 10.)] {
        plan["collections"]["bins"]["ids"] = ids;
        compile(root, &plan);
        let state: Value = serde_json::from_slice(&run(root, "--state", "1", &[]).stdout).unwrap();
        assert_eq!(state["rows"][2][3], y);
    }
    plan["collections"]["bins"]["ids"] = json!(["green", "red"]);
    let out = build(root, &plan);
    assert!(
        !out.status.success() && String::from_utf8_lossy(&out.stderr).contains("object ID blue")
    );
}

fn evolve(root: &Path, edit: impl FnOnce(&mut Value)) -> Output {
    let mut lock: Value =
        serde_json::from_str(include_str!("../examples/migration/evolved/hushc.lock")).unwrap();
    edit(&mut lock["evolution"]);
    fs::write(
        root.join("Canvas.md"),
        include_str!("../examples/migration/evolved/Canvas.md"),
    )
    .unwrap();
    fs::write(root.join("hushc.lock"), serde_json::to_vec(&lock).unwrap()).unwrap();
    Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg("build")
        .arg(root)
        .output()
        .unwrap()
}

const OLD: &str = "hush2 canvas 4 2\ndots 2 choice:lamps y:\nwest red 13\neast blue 23\nlamps 2 x:\nred 14\nblue 24\n";

#[test]
fn converts_once_and_redirects_only_deleted_objects() {
    let dir = project();
    let root = dir.path();
    let out = evolve(root, |_| {});
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let ir = Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg("inspect")
        .arg(root)
        .arg("--ir")
        .output()
        .unwrap();
    assert!(ir.status.success() && String::from_utf8_lossy(&ir.stdout).contains("Migration {"));
    for input in [
        OLD.to_owned(),
        OLD.replace("x:", "level:").replace("red 14", "red 33"),
    ] {
        let state = run(root, "--resume", "3", input.as_bytes());
        assert!(
            state.status.success(),
            "{}",
            String::from_utf8_lossy(&state.stderr)
        );
        let scene: Value = serde_json::from_slice(&state.stdout).unwrap();
        let value = |row: usize, field: &str| {
            scene["rows"][row][scene["fields"]
                .as_array()
                .unwrap()
                .iter()
                .position(|f| f == field)
                .unwrap()]
            .as_f64()
            .unwrap()
        };
        assert_eq!(value(3, "level"), 36.);
        assert_eq!(value(0, "y"), 12.);
        assert_eq!(value(1, "y"), 35.);
    }
    for (input, why) in [
        (OLD.replace("red 14", "red 1e308"), "overflow"),
        (OLD.replace("east blue", "east missing"), "unknown source"),
        (OLD.replace("x:", "x: level:"), "ambiguous"),
        (OLD.replace("x:", "z:"), "missing rename source"),
        (OLD.replace("x:", "x:dots"), "object reference"),
    ] {
        let out = run(root, "--resume", "1", input.as_bytes());
        assert!(
            !out.status.success() && String::from_utf8_lossy(&out.stderr).contains(why),
            "{why}"
        );
    }
}

#[test]
fn deletion_policy_and_invalid_rule_checks() {
    let dir = project();
    let root = dir.path();
    for policy in ["drop", "reject"] {
        let out = evolve(root, |e| {
            e["deletions"][0] = json!({"collection":"lamps","policy":policy,"fallback":""})
        });
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let out = run(
            root,
            "--resume",
            "1",
            OLD.replace("east blue", "east red").as_bytes(),
        );
        assert_eq!(out.status.success(), policy == "drop");
        assert!(!run(root, "--resume", "1", OLD.as_bytes()).status.success());
    }
    for (path, value) in [
        ("/deletions/0/fallback", "absent"),
        ("/renames/0/to", "unknown"),
        ("/renames/0/from", "level"),
        ("/lifetime", "world"),
    ] {
        let out = evolve(root, |e| *e.pointer_mut(path).unwrap() = json!(value));
        assert!(!out.status.success(), "{path}");
    }
}

#[test]
fn live_reload_keeps_the_original_worker_until_a_candidate_can_step() {
    use std::io::{BufRead, BufReader};
    use std::sync::mpsc;
    use std::time::{Duration, Instant};

    let dir = project();
    let root = dir.path();
    let program = root.join("build/program");
    compile(root, &original());
    let mut child = Command::new(&program)
        .arg("--live")
        .stdin(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let mut commands = child.stdin.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            if (line.contains("records | tick")
                || line.contains("Reload ")
                || line.contains("Resumed "))
                && tx.send(line).is_err()
            {
                break;
            }
        }
    });
    let wait = |pattern: &str| {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let line = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .unwrap_or_else(|e| panic!("waiting for {pattern}: {e}"));
            if let Some((_, tail)) = line.split_once(pattern) {
                return tail.to_owned();
            }
        }
    };
    wait("records | tick ");
    writeln!(commands, "pause").unwrap();
    fs::rename(&program, root.join("previous")).unwrap();
    writeln!(commands, "reload").unwrap();
    let original_worker = wait("Reload checkpoint pid ");
    assert!(original_worker.ends_with("paused true"));
    assert!(wait("Reload rolled back pid ").starts_with(&original_worker));

    let mut invalid = original();
    invalid["collections"]["bins"]["ids"] = json!(["red", "orange"]);
    compile(root, &invalid);
    writeln!(commands, "reload").unwrap();
    assert_eq!(wait("Reload checkpoint pid "), original_worker);
    let rejected = wait("Reload rolled back pid ");
    assert!(rejected.starts_with(&original_worker));
    assert!(rejected.contains("dangling object reference bins.blue"));

    let mut unstable = original();
    unstable["collections"]["bins"]["init"]["old"] = json!(1);
    unstable["collections"]["bins"]["update"]["x"] = json!("1/(old-7)");
    compile(root, &unstable);
    writeln!(commands, "reload").unwrap();
    assert_eq!(wait("Reload checkpoint pid "), original_worker);
    wait("Resumed 4 records by name");
    assert!(wait("Reload rolled back pid ").starts_with(&original_worker));

    fs::rename(root.join("previous"), &program).unwrap();
    writeln!(commands, "reload").unwrap();
    assert_eq!(wait("Reload checkpoint pid "), original_worker);
    let committed = wait("Reload committed pid ");
    assert_ne!(committed, original_worker);
    assert_eq!(
        committed.split_once(' ').unwrap().1,
        original_worker.split_once(' ').unwrap().1
    );
    fs::rename(&program, root.join("previous")).unwrap();
    writeln!(commands, "pause\nreload").unwrap();
    let running = wait("Reload checkpoint pid ");
    assert!(running.ends_with("paused false"));
    assert_eq!(
        running.split_whitespace().next(),
        committed.split_whitespace().next()
    );
    assert!(wait("Reload rolled back pid ").starts_with(&running));
    let tick = running
        .split_whitespace()
        .nth(2)
        .unwrap()
        .parse::<u64>()
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(5);
    while wait("records | tick ")
        .split_whitespace()
        .next()
        .unwrap()
        .parse::<u64>()
        .unwrap()
        <= tick
    {
        assert!(Instant::now() < deadline);
    }
    writeln!(commands, "quit").unwrap();
    assert!(child.wait().unwrap().success());
}
