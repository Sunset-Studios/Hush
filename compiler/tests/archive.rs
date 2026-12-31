#![cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn invoke(root: &Path, command: &str, args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg(command)
        .arg(root)
        .args(args)
        .output()
        .unwrap()
}

fn checked(root: &Path, command: &str, args: &[&str]) -> String {
    let out = invoke(root, command, args);
    assert!(
        out.status.success(),
        "{command}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8(out.stdout).unwrap()
}

fn build(root: &Path, version: &str) -> String {
    for name in ["Canvas.md", "hushc.lock"] {
        fs::copy(
            format!("examples/migration/{version}/{name}"),
            root.join(name),
        )
        .unwrap();
    }
    checked(root, "build", &[]);
    blake3::hash(&fs::read(root.join(".hush/graph.json")).unwrap())
        .to_hex()
        .to_string()
}

#[test]
fn restores_the_verified_bundle_after_restart_and_refuses_corruption() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let original = build(root, "initial");
    let files = [
        "build/program",
        ".hush/graph.json",
        ".hush/manifest.json",
        ".hush/run.ir",
        ".hush/run.s",
        ".hush/main.rs",
        ".hush/cases",
    ];
    let snapshot = || files.map(|file| fs::read(root.join(file)).unwrap());
    let before = snapshot();
    let revised = build(root, "evolved");
    let after = snapshot();
    assert_ne!(before, after);
    let current_text = fs::read(root.join("Canvas.md")).unwrap();
    let history = checked(root, "history", &[]);
    assert_eq!(history.lines().count(), 2);
    assert!(history.contains(&format!("{} published", &revised[..16])));
    for id in ["../graph.json", "", "a", "0000000000000000"] {
        assert!(!invoke(root, "rollback", &[id]).status.success());
    }
    let old = root.join(".hush/artifacts").join(&original);
    for key in ["program", "cases", "run.ir", "manifest.json", "graph.json"] {
        let path = old.join(key);
        let bytes = fs::read(&path).unwrap();
        fs::write(&path, b"wrong").unwrap();
        assert!(!invoke(root, "rollback", &[&original]).status.success());
        assert_eq!(snapshot(), after);
        fs::write(path, bytes).unwrap();
    }
    fs::rename(root.join("build/program"), root.join("retired")).unwrap();
    fs::rename(root.join(".hush/graph.json"), root.join("old-graph")).unwrap();
    checked(root, "rollback", &[&original[..16]]);
    assert_eq!(before, snapshot());
    assert_eq!(current_text, fs::read(root.join("Canvas.md")).unwrap());
    checked(root, "verify", &[]);
    assert!(!checked(root, "inspect", &["--ir"]).contains("Migration {"));
    checked(root, "rollback", &[&revised]);
    assert_eq!(after, snapshot());
    checked(root, "verify", &[]);
    assert!(checked(root, "inspect", &["--ir"]).contains("Migration {"));
}

#[test]
fn previews_and_failed_builds_do_not_add_verified_history() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let id = build(root, "initial");
    let history = checked(root, "history", &[]);
    checked(root, "emit", &[]);
    fs::write(root.join("hushc.lock"), b"broken").unwrap();
    assert!(!invoke(root, "build", &[]).status.success());
    assert_eq!(history, checked(root, "history", &[]));
    checked(root, "rollback", &[&id]);
    checked(root, "verify", &[]);
}
