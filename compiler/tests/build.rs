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

#[cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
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
    let arm = cfg!(target_arch = "aarch64");
    if cfg!(target_os = "linux") {
        assert_eq!(&previous[..4], b"\x7fELF");
        assert_eq!(previous[18], if arm { 183 } else { 62 });
    } else {
        assert_eq!(
            &previous[..8],
            &[0xcf, 0xfa, 0xed, 0xfe, if arm { 12 } else { 7 }, 0, 0, 1]
        );
    }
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

#[cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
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

#[test]
fn init_writes_a_new_project_without_overwriting() {
    let dir = tempfile::tempdir().unwrap();
    let folder = dir.path().join("starter");
    assert!(invoke(&folder, "init").status.success());
    let spec = folder.join("Project.md");
    assert!(
        fs::read_to_string(&spec)
            .unwrap()
            .contains("8, 5 and 2 give 15 points")
    );
    fs::write(&spec, "mine").unwrap();
    assert!(!invoke(&folder, "init").status.success());
    assert_eq!(fs::read_to_string(spec).unwrap(), "mine");
}

#[test]
fn locked_scene_rebuilds_from_data_and_rejects_stale_code() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for file in ["Project.md", "hushc.lock"] {
        fs::copy(
            Path::new("tests/fixtures/scenes/lagoon").join(file),
            root.join(file),
        )
        .unwrap();
    }
    let out = invoke(root, "emit");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let spec = root.join("Project.md");
    let text = fs::read_to_string(&spec).unwrap();
    let code = root.join(".hush/main.rs");
    let first = fs::read(&code).unwrap();
    fs::write(&spec, format!("{text}\n|1|2|3|4|5|6|7|8|9|10|11|12|\n")).unwrap();
    assert!(invoke(root, "emit").status.success());
    assert_ne!(first, fs::read(&code).unwrap());
    fs::write(&spec, format!("{text}\n|1|2|\n")).unwrap();
    assert!(!invoke(root, "emit").status.success());
    fs::write(&spec, text.replace("384", "386")).unwrap();
    let out = invoke(root, "emit");
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("no matching hushc.lock"));
}

#[test]
fn inspect_assembly_uses_only_the_current_manifest() {
    let dir = calculator();
    assert!(invoke(dir.path(), "emit").status.success());
    fs::write(dir.path().join(".hush/stale.s"), "stale file").unwrap();
    let result = Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg("inspect")
        .arg(dir.path())
        .arg("--assembly")
        .output()
        .unwrap();
    assert!(result.status.success());
    let text = String::from_utf8(result.stdout).unwrap();
    assert!(text.contains(".globl"));
    assert!(!text.contains("stale file"));
}

#[test]
fn scalar_ir_is_independent_of_selected_backend() {
    let dir = calculator();
    let mut previous = None;
    for target in ["arm64", "x86_64"] {
        let run = |action: &str, opts: &[&str]| {
            let result = Command::new(env!("CARGO_BIN_EXE_hushc"))
                .arg(action)
                .arg(dir.path())
                .args(opts)
                .output()
                .unwrap();
            assert!(
                result.status.success(),
                "{}",
                String::from_utf8_lossy(&result.stderr)
            );
            String::from_utf8(result.stdout).unwrap()
        };
        run("emit", &["--target", target]);
        let ir = run("inspect", &["--ir"]);
        assert!(ir.contains("Binary(AddFlags"));
        let asm = run("inspect", &["--assembly"]);
        assert_eq!(asm.contains(".intel_syntax"), target == "x86_64");
        if let Some(old) = previous.replace(ir.clone()) {
            assert_eq!(old, ir);
        }
    }
}

#[cfg(all(
    any(target_os = "linux", target_os = "macos"),
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
#[test]
fn semantic_edits_preserve_verified_behavior() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let helper = root.join("Arithmetic.md");
    let checks = root.join("Checks.md");
    let spec = root.join("Program.md");
    let sum = "# Program totals\n- Use checked signed 64-bit integers.\n## sum = scan add\n- [1,2] -> [1,3]\n";
    fs::write(&spec, sum).unwrap();
    fs::write(&helper, "## add\n- 1 2 -> 3\n").unwrap();
    fs::write(root.join("Other.md"), "## subtract\n- 3 1 -> 2\n").unwrap();
    fs::write(&checks, "# Verification\n## sum\n- [2, 4] -> [2, 6]\n").unwrap();
    let command = |action: &str, arg: &str| {
        Command::new(env!("CARGO_BIN_EXE_hushc"))
            .arg(action)
            .arg(root)
            .arg(arg)
            .output()
            .unwrap()
    };
    let build = || {
        let out = invoke(root, "build");
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice::<serde_json::Value>(&command("inspect", "--graph").stdout).unwrap()
    };
    let first = build();
    assert_eq!(
        first["nodes"]["sum"]["dependencies"],
        serde_json::json!(["add"])
    );
    let moved = root.join("Moved.md");
    fs::rename(&helper, &moved).unwrap();
    fs::remove_file(&checks).unwrap();
    let second = build();
    assert_eq!(second["affected"], serde_json::json!([]));
    assert_eq!(
        second["reused"],
        serde_json::json!(["add", "subtract", "sum"])
    );
    assert_eq!(second["nodes"]["add"]["source"], "Moved.md");
    fs::write(&moved, "## add\n- 1 2 -> 3\n- 7 8 -> 15\n").unwrap();
    let third = build();
    assert_eq!(third["affected"], serde_json::json!(["add", "sum"]));
    assert_eq!(third["reused"], serde_json::json!(["subtract"]));
    assert_eq!(third["tasks"]["sum [2,4]"], "[2,6]");
    let verify = || assert_eq!(command("verify", "sum").stdout, b"Verified 2 cases\n");
    verify();
    let snapshot = || fs::read(root.join(".hush/graph.json")).unwrap();
    let baseline = snapshot();
    fs::write(&checks, "# Verification\n## sum\n- [2, 4] -> [2, 5]\n").unwrap();
    assert!(
        String::from_utf8_lossy(&invoke(root, "build").stderr).contains("conflicting verification")
    );
    fs::write(&checks, "# Verification\n## sum\n- [2, 3] -> [2, 4]\n").unwrap();
    assert!(invoke(root, "emit").status.success());
    assert!(!invoke(root, "build").status.success());
    fs::remove_file(&checks).unwrap();
    fs::write(
        &spec,
        sum.replace("- Use checked signed 64-bit integers.\n", ""),
    )
    .unwrap();
    assert!(
        String::from_utf8_lossy(&invoke(root, "build").stderr)
            .contains("removed verified invariant")
    );
    fs::write(&spec, sum).unwrap();
    fs::remove_file(root.join("Other.md")).unwrap();
    assert!(
        String::from_utf8_lossy(&invoke(root, "build").stderr)
            .contains("removed or changed verified operation")
    );
    assert_eq!(baseline, snapshot());
    verify();
    assert!(!command("verify", "unknown").status.success());
    fs::write(root.join("build/totals"), "tampered").unwrap();
    assert!(!invoke(root, "verify").status.success());
}

#[test]
fn section_files_share_a_typed_graph() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let fixture = Path::new("tests/fixtures/scenes/lagoon");
    let text = fs::read_to_string(fixture.join("Project.md")).unwrap();
    let split = text.find("## Find the nearest").unwrap();
    fs::copy(fixture.join("hushc.lock"), root.join("hushc.lock")).unwrap();
    fs::write(root.join("Project.md"), &text[..split]).unwrap();
    fs::write(root.join("Scene.md"), &text[split..]).unwrap();
    let out = invoke(root, "emit");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let g: serde_json::Value =
        serde_json::from_slice(&fs::read(root.join(".hush/preview.json")).unwrap()).unwrap();
    assert_eq!(
        g["nodes"]["run"]["dependencies"],
        serde_json::json!(["fn/run"])
    );
    assert!(g["nodes"].as_object().unwrap().values().any(|n| {
        n["dependencies"]
            .as_array()
            .unwrap()
            .iter()
            .any(|d| d == "fn/hit")
    }));
    fs::write(root.join("Duplicate.md"), &text[split..]).unwrap();
    assert!(!invoke(root, "emit").status.success());
}

#[cfg(all(
    any(target_os = "linux", target_os = "macos"),
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
#[test]
fn split_merge_and_rename_transfer_contracts() {
    let project = tempfile::tempdir().unwrap();
    let root = project.path();
    let edit = |ops: &str, changes: &str| {
        fs::write(
            root.join("Program.md"),
            format!("# Program totals\n## add\n- 1 2 -> 3\n{ops}"),
        )
        .unwrap();
        fs::write(root.join("Changes.md"), format!("# Evolution\n{changes}")).unwrap();
        invoke(root, "build")
    };
    let build = |ops: &str, changes: &str| {
        let out = edit(ops, changes);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        serde_json::from_slice::<serde_json::Value>(
            &fs::read(root.join(".hush/graph.json")).unwrap(),
        )
        .unwrap()
    };
    fs::write(
        root.join("Rules.md"),
        "# Properties\n## sum\n- Preserve length\n## add\n- Commutative",
    )
    .unwrap();
    build("## sum = scan add\n- [1,2,3] -> [1,3,6]", "");
    fs::remove_file(root.join("Rules.md")).unwrap();
    let renamed = "## prefix = scan add\n- [2,2] -> [2,4]";
    let first = build(renamed, "- sum -> prefix");
    assert_eq!(first["tasks"]["prefix [1,2,3]"], "[1,3,6]");
    assert_eq!(
        first["properties"]["prefix"]["Preserve length"][0],
        "length"
    );
    let split =
        "## running = scan add\n- [4,2] -> [4,6]\n## auxiliary = scan add\n- [5,2] -> [5,7]";
    let second = build(split, "- prefix -> running, auxiliary");
    assert_eq!(second["aliases"]["sum"], "running");
    assert!(
        second["nodes"]["auxiliary"]["origins"]
            .as_array()
            .unwrap()
            .contains(&serde_json::json!("sum"))
    );
    let merged = "## combined = scan add\n- [] -> []";
    let third = build(merged, "- running, auxiliary -> combined");
    assert_eq!(third["tasks"]["combined [5,2]"], "[5,7]");
    assert_eq!(third["tasks"]["combined [1,2,3]"], "[1,3,6]");
    assert!(invoke(root, "build").status.success());
    let bad = edit(
        "## bad = adjacent add\n- [1,2] -> [1,3]",
        "- combined -> bad",
    );
    assert!(!bad.status.success());
    let out = Command::new(root.join("build/totals"))
        .args(["sum", "[1,2,3]"])
        .output()
        .unwrap();
    assert_eq!(out.stdout, b"[1, 3, 6]\n");
    assert!(
        Command::new(env!("CARGO_BIN_EXE_hushc"))
            .arg("verify")
            .arg(root)
            .arg("sum")
            .status()
            .unwrap()
            .success()
    );
}

#[cfg(all(
    any(target_os = "linux", target_os = "macos"),
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
#[test]
fn properties_detect_unwritten_counterexamples_and_bound_conflicts() {
    let d = calculator();
    let p = d.path();
    let rules = p.join("Properties.md");
    fs::write(
        &rules,
        "# Properties\n## add\n- The result must be at least 8.\n- The result must be at most 3.",
    )
    .unwrap();
    assert!(String::from_utf8_lossy(&invoke(p, "emit").stderr).contains("conflicting bounds"));
    fs::write(
        &rules,
        "# Properties\n## subtract\n- Swapping the inputs must not change the result.",
    )
    .unwrap();
    let output = invoke(p, "build");
    let err = String::from_utf8_lossy(&output.stderr);
    assert!(
        !output.status.success() && err.contains("violates commutativity"),
        "{err}"
    );
    assert!(!p.join(".hush/graph.json").exists());
}

#[test]
fn goal_starter_and_spec_help() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("points");
    let cli = || Command::new(env!("CARGO_BIN_EXE_hushc"));
    assert!(
        cli()
            .arg("init")
            .arg(&root)
            .arg("--goal")
            .output()
            .unwrap()
            .status
            .success()
    );
    assert!(!root.join("hushc.lock").exists());
    let goal = root.join("Goal.md");
    let spec = fs::read_to_string(&goal).unwrap();
    let help = cli().args(["help", "spec"]).output().unwrap();
    let starter = include_str!("../templates/Project.md");
    let guide = String::from_utf8_lossy(&help.stdout);
    assert!(guide.contains(&spec) && guide.contains(starter));
    assert!(include_str!("../README.md").contains(starter));
    assert!(include_str!("../REFERENCE.md").contains(&spec));
    let out = invoke(&root, "emit");
    assert!(String::from_utf8_lossy(&out.stderr).contains("--model NAME"));
    fs::write(&goal, spec.replace("gives [25]", "gives 25")).unwrap();
    let out = invoke(&root, "emit");
    assert!(!out.status.success());
    assert!(String::from_utf8_lossy(&out.stderr).contains("Goal.md:9:"));
}

#[cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
#[test]
fn scoreboard_tutorial_runs_offline() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("my scores");
    assert!(invoke(&root, "init").status.success());
    let run = |args: &[&str]| {
        Command::new(env!("CARGO_BIN_EXE_hushc"))
            .arg("run")
            .arg(&root)
            .args(args)
            .output()
            .unwrap()
    };
    for (args, answer) in [
        (&["[8,5,2]"][..], "[15]"),
        (&["--", "[7,-3]"], "[4]"),
        (&[], "[0]"),
    ] {
        let out = run(args);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), answer);
    }
    let checks = root.join("Checks.md");
    fs::write(&checks, "# Verification\n## run\n- [12,-2] -> [10]\n").unwrap();
    assert!(invoke(&root, "test").status.success());
    fs::write(&checks, "# Verification\n## run\n- [12,-2] -> [11]\n").unwrap();
    assert!(!invoke(&root, "test").status.success());
    let verified = invoke(&root, "verify");
    assert!(verified.status.success());
    assert!(String::from_utf8_lossy(&verified.stdout).contains("Verified 4 cases"));
    fs::remove_file(checks).unwrap();
    fs::write(root.join("Project.md"), "Return zero for every game.").unwrap();
    let failure = invoke(&root, "build");
    assert!(!failure.status.success());
    assert!(String::from_utf8_lossy(&failure.stderr).contains("--model NAME"));
    assert!(invoke(&root, "verify").status.success());
}

#[cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
#[test]
fn application_renders_checks_and_keeps_the_last_verified_binary() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for name in ["Application.md", "hushc.lock"] {
        fs::copy(Path::new("examples/fireflies").join(name), root.join(name)).unwrap();
    }
    let out = invoke(root, "build");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let program = root.join("build/program");
    let frame = root.join("sample.ppm");
    let render = Command::new(&program)
        .args(["--frames", "2"])
        .arg(&frame)
        .output()
        .unwrap();
    assert!(render.status.success());
    let pixels = fs::read(&frame).unwrap();
    assert!(pixels.starts_with(b"P6\n1600 900\n255\n"));
    assert!(pixels.windows(3).any(|p| p == [255, 209, 102]));
    let pair = Command::new(&program)
        .args(["--probe", "[-3,0,1,2,0,6,20,10]"])
        .output()
        .unwrap();
    let after: Vec<[f64; 4]> = serde_json::from_slice(&pair.stdout).unwrap();
    assert_eq!(after, [[3., 0., 1., 2.], [0., 6., 20., 10.1]]);
    let before = fs::read(&program).unwrap();
    let lock = root.join("hushc.lock");
    let mut plan: serde_json::Value = serde_json::from_slice(&fs::read(&lock).unwrap()).unwrap();
    plan["plan"]["update"]["x"] = serde_json::json!("x / (x - x)");
    fs::write(&lock, serde_json::to_vec(&plan).unwrap()).unwrap();
    let fail = invoke(root, "build");
    assert!(!fail.status.success());
    assert!(String::from_utf8_lossy(&fail.stderr).contains("verification failed"));
    assert_eq!(before, fs::read(&program).unwrap());
    assert!(invoke(root, "verify").status.success());
}

#[cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
#[test]
fn canvas_callbacks_frames_and_named_state_survive_reload() {
    use std::{io::Write, process::Stdio};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for name in ["Canvas.md", "hushc.lock"] {
        fs::copy(Path::new("examples/meters").join(name), root.join(name)).unwrap();
    }
    let out = invoke(root, "build");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let program = root.join("build/program");
    let run = |args: &[&str]| Command::new(&program).args(args).output().unwrap();
    let frame = run(&["--rgb", "1", "boost"]);
    assert!(frame.status.success());
    assert_eq!(frame.stdout.len(), 320 * 180 * 3);
    for (i, &p) in frame.stdout.as_chunks::<3>().0.iter().enumerate() {
        let (x, y) = (i % 320, i / 320);
        let on = (12..12 + 8 * 36).contains(&x)
            && (x - 12) % 36 < 24
            && (20..41 + 5 * ((x - 12) / 36)).contains(&y);
        assert_eq!(p, if on { [0, 255, 255] } else { [0, 0, 0] }, "{x},{y}");
    }
    assert!(run(&["--budget", "3", "1"]).status.success());
    assert!(!run(&["--budget", "3", "1000000000000"]).status.success());
    assert!(!run(&["--rgb", "1", "missing"]).status.success());
    let lock = root.join("hushc.lock");
    let mut v: serde_json::Value = serde_json::from_slice(&fs::read(&lock).unwrap()).unwrap();
    v["plan"]["init"] = serde_json::json!({"a":"i","b":"i+1"});
    v["plan"]["update"] = serde_json::json!({"a":"b","b":"a"});
    v["plan"]["draw"][0]["h"] = serde_json::json!("b");
    v["plan"]["actions"] = serde_json::json!({"add":{"a":"a+value"}});
    fs::write(&lock, serde_json::to_vec(&v).unwrap()).unwrap();
    let out = invoke(root, "build");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let state = run(&["--state", "1", "add 7"]);
    let rows: serde_json::Value = serde_json::from_slice(&state.stdout).unwrap();
    assert_eq!(rows["rows"][2], serde_json::json!([3.0, 9.0]));
    let mut child = Command::new(program)
        .arg("--session")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    input
        .write_all(b"restore\ncanvas1 42 1 b removed\n")
        .unwrap();
    input.write_all(&99f64.to_le_bytes()).unwrap();
    input.write_all(&88f64.to_le_bytes()).unwrap();
    input.write_all(b"reload\n").unwrap();
    drop(input);
    let out = child.wait_with_output().unwrap();
    assert!(out.status.success());
    let header = b"canvas1 42 8 a b\n";
    assert!(out.stdout.starts_with(header));
    assert_eq!(
        &out.stdout[header.len()..header.len() + 24],
        &[0f64, 99., 1.].map(f64::to_le_bytes).concat()
    );
}

#[cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
#[test]
fn indexed_reductions_match_all_pairs_and_preserve_row_indices() {
    use serde_json::json;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::copy("examples/meters/Canvas.md", root.join("Canvas.md")).unwrap();
    let mut v: serde_json::Value =
        serde_json::from_slice(&fs::read("examples/meters/hushc.lock").unwrap()).unwrap();
    v["plan"] = json!({
        "width":256,"height":256,"count":16384,"background":"000000",
        "init":{"a":[0,256],"b":[0,256],"cost":"i","hits":0,"id":0,"total":0},
        "space":{"axes":["a","b"],"queries":[{"within":4,"count":"hits"},{"within":6,"sum":"cost","into":"total"}]},
        "update":{"id":"i"},"actions":{},"draw":[{"x":"a","y":"b","w":1,"h":1,"color":"ffffff"}]
    });
    let lock = root.join("hushc.lock");
    fs::write(&lock, serde_json::to_vec(&v).unwrap()).unwrap();
    let out = invoke(root, "build");
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let program = root.join("build/program");
    let out = Command::new(&program)
        .args(["--state", "3"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let data: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    let rows: Vec<[f64; 6]> = serde_json::from_value(data["rows"].clone()).unwrap();
    assert_eq!(rows.len(), 16384);
    for (i, row) in rows.iter().enumerate() {
        assert_eq!([row[2], row[4]], [i as f64; 2]);
        if i % 101 != 0 && (row[1] % 60.0) > 1.0 {
            continue;
        }
        let (mut hits, mut sum) = (0., 0.);
        for (j, other) in rows.iter().enumerate() {
            if i == j {
                continue;
            }
            let d = (other[0] - row[0]).powi(2) + (other[1] - row[1]).powi(2);
            if d <= 16. {
                hits += 1.;
            }
            if d <= 36. {
                sum += other[2];
            }
        }
        assert_eq!((row[3], row[5]), (hits, sum));
    }
    let out = Command::new(&program)
        .args([
            "--probe",
            "[0,0,7,0,0,0,0,0,5,0,0,0,4,0,1,0,0,0,10,0,9,0,0,0]",
        ])
        .output()
        .unwrap();
    let check: Vec<[f64; 6]> = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(check[0], [0., 0., 7., 2., 0., 6.]);
    assert_eq!(check[2], [4., 0., 1., 2., 2., 21.]);
    v["plan"]["space"]["queries"][1]["into"] = json!("a");
    fs::write(&lock, serde_json::to_vec(&v).unwrap()).unwrap();
    assert!(!invoke(root, "build").status.success());
}

#[cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
#[test]
fn native_bindings_replay_and_reject_invalid_checkpoints() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for name in ["Application.md", "Features.md", "hushc.lock"] {
        fs::copy(Path::new("examples/fireflies").join(name), root.join(name)).unwrap();
    }
    let build = invoke(root, "build");
    assert!(
        build.status.success(),
        "{}",
        String::from_utf8_lossy(&build.stderr)
    );
    let program = root.join("build/program");
    let run = |args: &[&str]| {
        Command::new(&program)
            .current_dir(root)
            .args(args)
            .output()
            .unwrap()
    };
    assert!(!root.join("state.sqlite").exists());
    let generated = fs::read_to_string(root.join(".hush/native.c")).unwrap();
    for symbol in [
        "SDL_CreateWindow(",
        "sqlite3_open_v2(",
        "png_image_write_to_memory(",
    ] {
        assert!(generated.contains(symbol));
    }
    let licenses = String::from_utf8(run(&["--licenses"]).stdout).unwrap();
    for notice in ["SDL2.txt", "SQLite.txt", "libpng.txt", "zlib.txt"] {
        assert!(licenses.contains(notice));
    }
    assert!(run(&["--do", "screenshot"]).status.success());
    assert!(
        fs::read(root.join("frame.png"))
            .unwrap()
            .starts_with(b"\x89PNG\r\n\x1a\n")
    );
    assert!(!run(&["--do", "screenshot"]).status.success());
    let ops = run(&["--bindings"]);
    let ops: Vec<String> = serde_json::from_slice(&ops.stdout).unwrap();
    assert!(ops.contains(&"libpng.screenshot".to_string()));
    assert!(!run(&["--do", "load"]).status.success());
    assert!(!root.join("state.sqlite").exists());
    let save = run(&["--do", "right", "step 10", "save"]);
    assert!(
        save.status.success(),
        "{}",
        String::from_utf8_lossy(&save.stderr)
    );
    let load = run(&["--do", "step 2", "load"]);
    assert!(load.status.success());
    assert_eq!(save.stdout, load.stdout);
    assert_eq!(
        run(&["--do", "load", "step 3"]).stdout,
        run(&["--do", "right", "step 13"]).stdout
    );
    let mut bytes = fs::read(root.join("state.sqlite")).unwrap();
    assert!(bytes.starts_with(b"SQLite format 3\0"));
    let header = bytes
        .windows(13)
        .position(|b| b == b"hushc-state-1")
        .unwrap();
    bytes[header] = b'X';
    fs::write(root.join("broken.sqlite"), bytes).unwrap();
    let bad = run(&["--do", "load broken.sqlite"]);
    assert!(!bad.status.success());
    assert!(String::from_utf8_lossy(&bad.stderr).contains("incompatible checkpoint"));
    let first = fs::read(&program).unwrap();
    fs::write(root.join("Features.md"), "Only show the window.").unwrap();
    assert!(!invoke(root, "build").status.success());
    assert_eq!(fs::read(&program).unwrap(), first);
    let mut text = fs::read_to_string(root.join("Application.md")).unwrap();
    text.push_str("\n## Features\n");
    text.push_str(&fs::read_to_string("examples/fireflies/Features.md").unwrap());
    fs::write(root.join("Application.md"), text).unwrap();
    fs::remove_file(root.join("Features.md")).unwrap();
    assert!(invoke(root, "build").status.success());
    assert_eq!(run(&["--do", "load"]).stdout, save.stdout);
}

fn compile_events(root: &Path, replies: &[&str]) -> Output {
    use std::{io::Write, process::Stdio};
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg("build")
        .arg(root)
        .arg("--bridge")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    for text in replies {
        writeln!(
            cmd.stdin.as_mut().unwrap(),
            "{}",
            serde_json::to_string(text).unwrap()
        )
        .unwrap();
    }
    cmd.wait_with_output().unwrap()
}

#[test]
fn event_program_reuses_the_canvas_and_rejects_invalid_cached_rules() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let brief = fs::read_to_string("examples/meters/Canvas.md").unwrap();
    fs::write(
        root.join("Canvas.md"),
        format!("{brief}\n## Behavior\nEvery second tick boost instead of updating."),
    )
    .unwrap();
    let cache = root.join(".hush");
    fs::create_dir(&cache).unwrap();
    let lock = cache.join("hushc.lock");
    fs::copy("examples/meters/hushc.lock", &lock).unwrap();
    let compile = |replies: &[&str]| compile_events(root, replies);
    // Synthetic bridge fixture for an unrelated canvas, independent of the live model challenge.
    let out = compile(&[r#"{"rules":[
          {"event":"frame","every":2,"when":"tick < 4","actions":[{"call":"@raise","repeat":2,"value":"i + 1"},{"call":"skip","value":0}]},
          {"event":"raise","every":1,"when":"input >= 2","actions":[{"call":"boost","value":"input"}]}
        ]}"#]);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    assert!(compile(&[]).status.success());
    let state = || {
        let out = Command::new(root.join("build/program"))
            .args(["--state", "3"])
            .output()
            .unwrap();
        let v: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
        v["rows"][0][0].as_f64().unwrap()
    };
    assert_eq!(state(), 22.);
    let ir = fs::read_to_string(cache.join("run.ir")).unwrap();
    assert!(ir.contains("Call(\"Lfn_app_raise\")"));
    let out = Command::new(root.join("build/program"))
        .args(["--state", "5"])
        .output()
        .unwrap();
    let rows: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(rows["rows"][0][0], 24.0);
    let original: serde_json::Value = serde_json::from_slice(&fs::read(&lock).unwrap()).unwrap();
    for (path, value) in [
        ("/every", serde_json::json!(0)),
        ("/actions/0/repeat", serde_json::json!(257)),
        ("/actions/0/value", serde_json::json!("input[9]")),
        ("/when", serde_json::json!("1); hc_word(2); if(1")),
        ("/event", serde_json::json!("reset")),
        ("/actions/0/call", serde_json::json!("frame")),
        ("/when", serde_json::json!("full")),
    ] {
        let mut bad = original.clone();
        *bad["behavior"]["program"]["rules"][0]
            .pointer_mut(path)
            .unwrap() = value;
        fs::write(&lock, serde_json::to_vec(&bad).unwrap()).unwrap();
        assert!(!compile(&[]).status.success());
    }
    fs::write(root.join("Canvas.md"), brief).unwrap();
    assert!(compile(&[]).status.success());
    assert_eq!(state(), 13.);
}

#[test]
fn typed_state_survives_nested_calls_and_reload() {
    use std::{io::Write, process::Stdio};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    let brief = fs::read_to_string("examples/meters/Canvas.md").unwrap();
    fs::write(
        root.join("Canvas.md"),
        format!("{brief}\n## State\nRemember a total, count and flag.\n## Behavior\nThe command \"start\" boosts after two increments."),
    )
    .unwrap();
    let cache = root.join(".hush");
    fs::create_dir(&cache).unwrap();
    let lock = cache.join("hushc.lock");
    fs::copy("examples/meters/hushc.lock", &lock).unwrap();
    let compile = |replies: &[&str]| compile_events(root, replies);
    let out = compile(&[
        r#"{"records":[
        {"name":"stats","fields":[{"name":"n","kind":"int","initial":0},{"name":"total","kind":"real","initial":0.5}]},
        {"name":"mode","fields":[{"name":"ready","kind":"bool","initial":0}]}]}"#,
        r#"{"rules":[{"event":"frame","every":1,"when":"1","actions":[{"call":"boost","value":0}]}]}"#,
        r#"{"rules":[
        {"event":"inc","every":1,"when":"1","actions":[{"call":"set.stats.n","value":"stats.n + 1"},{"call":"set.stats.total","value":"total + input"}]},
        {"event":"start","every":1,"when":"1","actions":[{"call":"@inc","repeat":2,"value":"input + i"},{"call":"set.mode.ready","value":"stats.n >= 2"}]},
        {"event":"frame","every":1,"when":"mode.ready && stats.total > 5 && first.height == 10 && last.height == 45","actions":[{"call":"boost","value":0},{"call":"set.mode.ready","value":"false"}]},
        {"event":"wipe","every":1,"when":"1","actions":[{"call":"clear_all","value":0}]}
    ]}"#,
    ]);
    assert!(
        out.status.success(),
        "{} {}",
        String::from_utf8_lossy(&out.stderr),
        String::from_utf8_lossy(&out.stdout)
    );
    assert!(compile(&[]).status.success());
    let binary = root.join("build/program");
    let run = |args: &[&str]| {
        let o = Command::new(&binary).args(args).output().unwrap();
        assert!(o.status.success(), "{}", String::from_utf8_lossy(&o.stderr));
        serde_json::from_slice::<serde_json::Value>(&o.stdout).unwrap()
    };
    let v = run(&["--state", "2", "start 2"]);
    assert_eq!(v["rows"][0][0], 22.);
    assert_eq!(
        v["state"],
        serde_json::json!({"stats.n":2.,"stats.total":5.5,"mode.ready":0.})
    );
    assert_eq!(
        run(&["--state", "1", "start 2", "wipe"])["state"]["stats.n"],
        0.
    );
    let session = |bytes: &[u8]| {
        let mut child = Command::new(&binary)
            .arg("--session")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        child.stdin.take().unwrap().write_all(bytes).unwrap();
        child.wait_with_output().unwrap()
    };
    let snap = session(b"start\nstart 2\nreload\n");
    assert!(snap.status.success());
    let mut data = [b"restore\n".as_slice(), &snap.stdout, b"reload\n"].concat();
    let out = session(&data);
    assert!(out.status.success());
    assert_eq!(out.stdout, snap.stdout);
    let offset = data[8..].iter().position(|&c| c == b'\n').unwrap() + 9;
    assert_eq!(&data[offset..offset + 8], &2f64.to_le_bytes());
    data[offset..offset + 8].copy_from_slice(&0.5f64.to_le_bytes());
    assert!(!session(&data).status.success());
    let graph = fs::read_to_string(cache.join("graph.json")).unwrap();
    for name in [
        "type/AppState",
        "type/Record_stats",
        "fn/dispatch_events",
        "fn/app_inc",
    ] {
        assert!(graph.contains(name));
    }
    let original: serde_json::Value = serde_json::from_slice(&fs::read(&lock).unwrap()).unwrap();
    for (path, value) in [
        ("/rules/0/actions/0/value", serde_json::json!("input")),
        ("/rules/0/actions/0/value", serde_json::json!("other.x")),
        ("/records/1/fields/0/initial", serde_json::json!(2)),
        ("/records/1/name", serde_json::json!("stats")),
        ("/rules/1/actions/1/value", serde_json::json!("stats.n + 1")),
        ("/rules/2/when", serde_json::json!("first.missing > 0")),
        (
            "/rules/0/actions/1/call",
            serde_json::json!("set.last.height"),
        ),
    ] {
        let mut bad = original.clone();
        *bad["behavior"]["program"].pointer_mut(path).unwrap() = value;
        fs::write(&lock, serde_json::to_vec(&bad).unwrap()).unwrap();
        assert!(!compile(&[]).status.success());
    }
}

#[cfg(all(
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
#[test]
fn named_collections_read_a_snapshot_by_object_index() {
    use serde_json::json;
    use std::{io::Write, process::Stdio};
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    fs::write(
        root.join("Canvas.md"),
        "Two markers follow targets selected by number.",
    )
    .unwrap();
    let plan = json!({"width":64,"height":64,"background":"000000","collections":{
        "anchors":{"count":2,"init":{"x":"10+10*i"},"update":{"x":"x+1"},
            "actions":{"move":{"x":"x+value"}},"draw":[]},
        "markers":{"count":2,"init":{"id":"1-i","y":0},
        "update":{"y":"anchors[id].x+markers[i].y"},"actions":{"move":{"y":"anchors[0].x"},"choose":{"id":"value"}},
        "draw":[{"x":"anchors[id].x","y":"y","w":1,"h":1,"color":"ff0000"}]}
    }});
    let mut child = Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg("build")
        .arg(root)
        .arg("--bridge")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    writeln!(child.stdin.take().unwrap(), "{}", json!(plan.to_string())).unwrap();
    let out = child.wait_with_output().unwrap();
    assert!(
        out.status.success(),
        "{} {}",
        String::from_utf8_lossy(&out.stdout),
        String::from_utf8_lossy(&out.stderr)
    );
    let run = |args: &[&str]| {
        Command::new(root.join("build/program"))
            .args(args)
            .output()
            .unwrap()
    };
    let out = run(&["--state", "1", "move 3"]);
    let state: serde_json::Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(state["fields"], json!(["id", "x", "y"]));
    assert_eq!(
        state["rows"],
        json!([[0., 14., 0.], [0., 24., 0.], [1., 0., 33.], [0., 0., 23.]])
    );
    let rgb = run(&["--rgb", "1", "move 3"]);
    let offset = (33 * 64 + 24) * 3;
    assert_eq!(&rgb.stdout[offset..offset + 3], &[255, 0, 0]);
    for action in ["choose 2", "choose -1", "choose 0.5"] {
        let out = run(&["--state", "1", action]);
        assert!(
            !out.status.success()
                && String::from_utf8_lossy(&out.stderr).contains("invalid object reference")
        );
    }
    assert!(invoke(root, "verify").status.success());
}

#[cfg(all(
    any(target_os = "linux", target_os = "macos"),
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
#[test]
fn grayscale_matches_integer_reference_with_and_without_optimization() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path();
    for file in ["Goal.md", "hushc.lock"] {
        fs::copy(Path::new("examples/grayscale").join(file), root.join(file)).unwrap();
    }
    let mut row = Vec::new();
    let mut expected = Vec::new();
    for r in 0..256u32 {
        let g = 255 - r;
        let b = (r * 73) % 256;
        row.extend([r, g, b]);
        expected.push(((77 * r + 150 * g + 29 * b + 128) / 256) as u8);
    }
    row.extend([255, 1]);
    for optimized in [false, true] {
        let mut build = Command::new(env!("CARGO_BIN_EXE_hushc"));
        build.arg("build").arg(root);
        if !optimized {
            build.arg("--no-opt");
        }
        let out = build.output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let path = root.join(format!("{optimized}.raw"));
        let out = Command::new(root.join("build/program"))
            .arg("--out")
            .arg(&path)
            .arg(serde_json::to_string(&row).unwrap())
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(fs::read(path).unwrap(), expected);
    }
}
