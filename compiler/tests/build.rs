use std::{
    fs,
    path::Path,
    process::{Command, Output},
};

fn calculator() -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for entry in fs::read_dir("examples/calculator").unwrap() {
        let path = entry.unwrap().path();
        if path.extension().is_some_and(|e| e == "md") {
            fs::copy(&path, dir.path().join(path.file_name().unwrap())).unwrap();
        }
    }
    dir
}
fn invoke(dir: &Path, action: &str) -> Output {
    Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg(action)
        .arg(dir)
        .output()
        .unwrap()
}

#[test]
fn multiple_files_incremental_and_conflicts() {
    let dir = calculator();
    let root = dir.path();
    let out = invoke(root, "emit");
    assert!(out.status.success(), "{:?}", out.stderr);
    let manifest = root.join(".hush/manifest.json");
    assert_eq!(
        fs::read_to_string(root.join(".hush/cases"))
            .unwrap()
            .lines()
            .count(),
        40008
    );
    assert!(String::from_utf8_lossy(&invoke(root, "emit").stderr).contains("Reusing manifest"));
    let extra = root.join("Extra.md");
    fs::write(&extra, "## modulus\n- 10 3 -> 1").unwrap();
    let out = invoke(root, "emit");
    let events = String::from_utf8_lossy(&out.stderr);
    assert!(
        out.status.success()
            && events.contains("Reusing add")
            && events.contains("Emitting modulus"),
        "{events}"
    );
    let old = fs::read(&manifest).unwrap();
    fs::write(&extra, "## modulus\n- 10 3 -> 2").unwrap();
    assert!(!invoke(root, "emit").status.success());
    assert_eq!(old, fs::read(&manifest).unwrap());
    fs::write(&extra, "## add\n- 1 1 -> 2").unwrap();
    assert!(!invoke(root, "emit").status.success());
}

#[cfg(unix)]
#[test]
fn does_not_traverse_symlinks() {
    let dir = calculator();
    let root = dir.path();
    std::os::unix::fs::symlink(root.join("Application.md"), root.join("duplicate.md")).unwrap();
    assert!(invoke(root, "emit").status.success());
    let other = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(root, other.path().join(".hush")).unwrap();
    assert!(!invoke(other.path(), "emit").status.success());
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
#[test]
fn native_calculator_and_rollback() {
    let dir = calculator();
    let root = dir.path();
    let out = invoke(root, "build");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let bin = root.join("build/calculator");
    let previous = fs::read(&bin).unwrap();
    assert_eq!(&previous[..8], &[0xcf, 0xfa, 0xed, 0xfe, 12, 0, 0, 1]);
    let run = |args: [&str; 3]| Command::new(&bin).args(args).output().unwrap();
    assert_eq!(run(["multiply", "12", "8"]).stdout, b"96\n");
    for args in [
        ["divide", "1", "0"],
        ["add", "9223372036854775807", "1"],
        ["unknown", "2", "3"],
        ["add", "x", "1"],
    ] {
        assert_eq!(run(args).status.code(), Some(1));
    }
    fs::write(root.join("Bad.md"), "## add\n- 1 1 -> 3").unwrap();
    assert!(!invoke(root, "build").status.success());
    assert_eq!(previous, fs::read(bin).unwrap());
}

#[test]
fn arrays_require_scalar_targets() {
    let project = tempfile::tempdir().unwrap();
    let path = project.path();
    let spec = path.join("Program.md");
    let source = include_str!("../examples/totals/Program.md");
    fs::write(&spec, source).unwrap();
    let output = invoke(path, "emit");
    assert!(output.status.success(), "{:?}", output.stderr);
    let asm = fs::read_to_string(path.join(".hush/sum.s")).unwrap();
    for pattern in [
        "bl _hush_add",
        "ldr x1, [x2",
        "str x0, [x2",
        "b.hs L_hush_bounds",
    ] {
        assert!(asm.contains(pattern));
    }
    for change in [
        source.replace("scan add", "scan sum"),
        source.replace("scan add", "scan missing"),
        source.replace("[4, 2, 9]", "[4]"),
        source.replace("## sum", "## add"),
    ] {
        fs::write(&spec, change).unwrap();
        assert!(!invoke(path, "emit").status.success());
    }
}

#[cfg(all(target_os = "macos", target_arch = "aarch64"))]
#[test]
fn native_arrays_propagate_helper_errors() {
    let project = tempfile::tempdir().unwrap();
    let path = project.path();
    fs::copy("examples/totals/Program.md", path.join("Program.md")).unwrap();
    let output = invoke(path, "build");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let run = |arg: &str| {
        Command::new(path.join("build/totals"))
            .args(["sum", arg])
            .output()
            .unwrap()
    };
    for arg in [
        "[9223372036854775807,1]",
        "[1,]",
        "[2,a]",
        "12",
        &format!("[{}0]", "0,".repeat(16384)),
    ] {
        let out = run(arg);
        assert_eq!(out.status.code(), Some(1));
        assert!(out.stdout.is_empty());
    }
    assert_eq!(run("[81]").stdout, b"[81]\n");
    assert_eq!(run("[]").stdout, b"[]\n");
}
