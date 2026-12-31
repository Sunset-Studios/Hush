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

fn build(root: &Path) -> Output {
    Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg("build")
        .arg(root)
        .output()
        .unwrap()
}

fn compile(root: &Path, lock: &Value) {
    fs::write(root.join("hushc.lock"), serde_json::to_vec(lock).unwrap()).unwrap();
    let result = build(root);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
}

fn setup() -> (tempfile::TempDir, Value) {
    let dir = tempfile::tempdir().unwrap();
    let brief = include_str!("../examples/pendulum/Physics.md")
        .split_once("\n## Features")
        .unwrap()
        .0;
    fs::write(dir.path().join("Physics.md"), brief).unwrap();
    let lock = serde_json::from_str(include_str!("../examples/pendulum/hushc.lock")).unwrap();
    (dir, lock)
}
fn resume(root: &Path, bytes: &[u8]) -> Output {
    let mut child = Command::new(root.join("build/program"))
        .args(["--resume", "15"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(bytes).unwrap();
    child.wait_with_output().unwrap()
}
fn run(root: &Path, args: &[&str]) -> Vec<u8> {
    let out = Command::new(root.join("build/program"))
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    out.stdout
}

#[test]
fn stable_endpoints_and_motion_survive_layout_changes() {
    let (dir, mut lock) = setup();
    let root = dir.path();
    compile(root, &lock);
    let saved = run(root, &["--snapshot", "45", "push 3"]);
    let expected: Value = serde_json::from_slice(&run(root, &["--state", "60", "push 3"])).unwrap();
    let plan = &mut lock["plan"];
    plan["physics"]["bodies"].as_array_mut().unwrap().reverse();
    plan["physics"]["constraints"]
        .as_array_mut()
        .unwrap()
        .reverse();
    plan["physics"]["obstacles"]
        .as_array_mut()
        .unwrap()
        .insert(0, json!({"id":"post","x":40,"y":260}));
    plan["collections"]["obstacles"]["count"] = json!(3);
    compile(root, &lock);
    let result = resume(root, &saved);
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let actual: Value = serde_json::from_slice(&result.stdout).unwrap();
    assert_eq!(actual["tick"], 60);
    assert_eq!(actual["ids"][0], "ball");
    assert_eq!(
        actual["links"],
        json!([["arm", "pivot", "bob"], ["link", "bob", "bead"]])
    );
    for (i, id) in expected["ids"].as_array().unwrap().iter().enumerate() {
        let j = actual["ids"]
            .as_array()
            .unwrap()
            .iter()
            .position(|item| item == id)
            .unwrap();
        assert_eq!(expected["rows"][i], actual["rows"][j], "{id}");
    }
    for bad in [
        "physics1 0 2\nbob 1 2 3 4\nbob 0 0 0 0\n",
        "physics1 0 1\nbob NaN 1 2 3\n",
        "physics1 1 1\n",
    ] {
        assert!(!resume(root, bad.as_bytes()).status.success());
    }
}

#[test]
fn invalid_topology_keeps_verified_artifacts() {
    let (dir, lock) = setup();
    let root = dir.path();
    compile(root, &lock);
    let binary = fs::read(root.join("build/program")).unwrap();
    let graph = fs::read(root.join(".hush/graph.json")).unwrap();
    let nodes: Value = serde_json::from_slice(&graph).unwrap();
    assert_eq!(
        nodes["nodes"]["constraint/arm"]["dependencies"],
        json!(["object/bob", "object/pivot"])
    );
    for (pointer, value, reason) in [
        ("/constraints/0/a", json!("missing"), "dangling endpoint"),
        ("/constraints/0/a", json!("bob"), "self or duplicate"),
        ("/constraints/0/a", json!("bumper"), "changed endpoints"),
        ("/constraints/0/b", json!("bumper"), "movable endpoint"),
        ("/constraints/0/length", json!(1), "invalid rod length"),
        ("/obstacles/0/id", json!("bob"), "duplicate object name"),
    ] {
        let mut bad = lock.clone();
        *bad["plan"]["physics"].pointer_mut(pointer).unwrap() = value;
        fs::write(root.join("hushc.lock"), serde_json::to_vec(&bad).unwrap()).unwrap();
        let out = build(root);
        let error = String::from_utf8_lossy(&out.stderr);
        assert!(!out.status.success() && error.contains(reason), "{error}");
        assert_eq!(binary, fs::read(root.join("build/program")).unwrap());
        assert_eq!(graph, fs::read(root.join(".hush/graph.json")).unwrap());
    }
}
