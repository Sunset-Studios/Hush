#![cfg(target_os = "macos")]
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    process::{Command, Output, Stdio},
};

fn run(mut cmd: Command, input: &[u8]) -> Output {
    let mut child = cmd
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child.stdin.take().unwrap().write_all(input).unwrap();
    child.wait_with_output().unwrap()
}

fn build_graph(root: &std::path::Path, plan: Value) {
    fs::write(
        root.join("Canvas.md"),
        "Use a stateful GPU compute graph for particles.",
    )
    .unwrap();
    let mut build = Command::new(env!("CARGO_BIN_EXE_hushc"));
    build.arg("build").arg(root).arg("--bridge");
    let output = run(build, format!("{}\n", json!(plan.to_string())).as_bytes());
    assert!(
        output.status.success(),
        "{} {}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
#[test]
fn metal_atomic_reduction_and_checked_scatter() {
    let dir = tempfile::tempdir().unwrap();
    let plan = json!({"width":64,"height":64,"count":4,"seed":123,"speed":0,"radius":1,"cell":3,"restitution":1,
    "background":"000000","left":"ff0000","right":"0000ff","graph":{"spacing":8,"passes":[
      {"op":"kernel","name":"sum","steps":[["atomic_add",0,1,-0.5]]},
      {"op":"kernel","name":"offset","steps":[["load","u","v","sum",0],
        ["load","px","py","positions","index"],["add","dx","u","px"],["add","dy","v","py"],
        ["add","target","index","vx"],["store","target","dx","dy"]]}
    ]}});
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let snapshot = Command::new(&bin)
        .args(["--snapshot", "0"])
        .output()
        .unwrap();
    assert!(snapshot.status.success());
    let mut bytes = snapshot.stdout;
    let resume = |b: &[u8]| {
        let mut cmd = Command::new(&bin);
        cmd.args(["--resume", "1"]);
        run(cmd, b)
    };
    let out = resume(&bytes);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let state: Value = serde_json::from_slice(&out.stdout).unwrap();
    let base = bytes.len() - 64;
    for i in 0..4 {
        let row = &state["rows"][i];
        for k in 0..2 {
            let start = base + 16 * i + 4 * k;
            let x = f32::from_le_bytes(bytes[start..start + 4].try_into().unwrap());
            let expected = (x + [4., -2.][k]) / 3600.;
            assert!((row[k + 2].as_f64().unwrap() - f64::from(expected)).abs() < 1e-6);
        }
    }
    for speed in [-1f32, 0.01, 1. / 60.] {
        bytes[base + 8..base + 12].copy_from_slice(&speed.to_le_bytes());
        let invalid = resume(&bytes);
        assert!(!invalid.status.success());
        assert!(String::from_utf8_lossy(&invalid.stderr).contains("Metal update failed"));
    }
}

#[test]
fn metal_collectives_cross_three_levels_and_partial_groups() {
    let dir = tempfile::tempdir().unwrap();
    let count = 16641;
    build_graph(
        dir.path(),
        json!({"width":768,"height":768,"count":count,"seed":7,"speed":0,
        "radius":1,"cell":3,"restitution":1,"background":"000000","left":"ffffff","right":"0000ff",
        "graph":{"passes":[
            {"op":"kernel","name":"ones","steps":[["store","index",1,2]]},
            {"op":"scan","name":"prefix","input":"ones"},
            {"op":"reduce","name":"sum","input":"ones"},
            {"op":"kernel","name":"out","steps":[
                ["load","a","b","prefix","index"],["load","s","t","sum",0],
                ["sub","yval","t","b"],["mul","u","a",0.01],["mul","v","yval",0.01],
                ["store","index","u","v"]]}
        ]}}),
    );
    let out = Command::new(dir.path().join("build/program"))
        .args(["--state", "1"])
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let data: Value = serde_json::from_slice(&out.stdout).unwrap();
    let rows = data["rows"].as_array().unwrap();
    assert_eq!(rows.len(), count);
    for (i, row) in rows.iter().enumerate() {
        for (lane, want) in [(2, i), (3, 2 * (count - i))] {
            let got = row[lane].as_f64().unwrap() * 360000.;
            assert!(
                (got - want as f64).abs() < 0.02,
                "index {i} lane {lane} expected {want}, got {got}"
            );
        }
    }
}

fn sparse_plan() -> Value {
    json!({"width":64,"height":64,"count":4,"seed":123,"speed":0,"radius":1,"cell":3,"restitution":1,
    "background":"000000","left":"ff0000","right":"0000ff","graph":{"passes":[
        {"op":"histogram","name":"counts","depth":4},
        {"op":"scan","name":"offsets","input":"counts"},
        {"op":"scatter","name":"order","input":"offsets"},
        {"op":"build_tree","name":"tree","input":"order","split":["population",2,"gt"]},
        {"op":"aggregate","name":"nodes","input":"tree","weight":["x",1,"add"],"value":["x"],"combine":"max"},
        {"op":"traverse","name":"force","input":"nodes","softening":2,
          "accept":["population",1,"gt"],"prune":["dx",-30,"lt"],
          "force":[["scalar"],["weight"]]}
    ]}})
}

#[test]
fn metal_sparse_weighted_max_and_directional_pruning() {
    let dir = tempfile::tempdir().unwrap();
    build_graph(dir.path(), sparse_plan());
    let bin = dir.path().join("build/program");
    let mut bytes = Command::new(&bin)
        .args(["--snapshot", "0"])
        .output()
        .unwrap()
        .stdout;
    let start = bytes.len() - 64;
    for (row, x) in bytes[start..]
        .chunks_exact_mut(16)
        .zip([8f32, 12., 48., 52.])
    {
        row[..4].copy_from_slice(&x.to_le_bytes());
        row[4..8].copy_from_slice(&8f32.to_le_bytes());
    }
    let mut cmd = Command::new(bin);
    cmd.args(["--resume", "1"]);
    let out = run(cmd, &bytes);
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let state: Value = serde_json::from_slice(&out.stdout).unwrap();
    // Two occupied quadrants. Only left targets accept the opposite group.
    assert_eq!(state["sparse_nodes"], 3);
    assert_eq!(state["accepted_nodes"], 2);
    assert_eq!(state["direct_pairs"], 4);
    for (i, (x, y)) in [(64., 115.), (60., 111.), (52., 53.), (48., 49.)]
        .into_iter()
        .enumerate()
    {
        for (k, expected) in [(2, x), (3, y)] {
            assert!((state["rows"][i][k].as_f64().unwrap() * 3600. - expected).abs() < 1e-4);
        }
    }
}

#[test]
fn metal_dynamic_records_handles_and_partial_dispatch() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    plan["graph"]["passes"] = json!([
        {"op":"arena","name":"rows","capacity":192,"filter":["index",0,"gt"],
         "length":["index",61,"add"],"fields":{"amount":["ordinal",1,"add"],"key":["index"]}},
        {"op":"dispatch","name":"totals","input":"rows","steps":[["atomic_add","index","amount","key"]]},
        {"op":"kernel","name":"result","steps":[
            ["length","n","rows","index"],["get","q","rows","amount",3,63],
            ["load","a","b","totals","index"],["add","xsum","a","q"],["add","ysum","b","n"],
            ["mul","small","xsum",0.01],["store","index","small","ysum"]
        ]}
    ]);
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let out = Command::new(&bin).args(["--state", "1"]).output().unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    let state: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(state["allocated_records"], 189);
    assert_eq!(state["indirect_groups"], 2);
    for i in 0..4 {
        let row = &state["rows"][i];
        let expected = if i == 0 {
            [0.64, 0.]
        } else {
            let length = (61 + i) as f64;
            [
                (length * (length + 1.) / 2. + 64.) * 0.01,
                length * (i + 1) as f64,
            ]
        };
        for k in 0..2 {
            assert!((row[2 + k].as_f64().unwrap() * 3600. - expected[k]).abs() < 1e-4);
        }
    }
}

#[test]
fn metal_arena_empty_overflow_and_reset() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    plan["graph"]["passes"] = json!([
        {"op":"arena","name":"jobs","capacity":2,"filter":["x",32,"lt"],"fields":{"amount":[1]}},
        {"op":"dispatch","name":"output","input":"jobs","steps":[["store","index","amount",0]]}
    ]);
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let mut bytes = Command::new(&bin)
        .args(["--snapshot", "0"])
        .output()
        .unwrap()
        .stdout;
    let start = bytes.len() - 64;
    for live in [0, 2, 3] {
        for (i, row) in bytes[start..].chunks_exact_mut(16).enumerate() {
            let x = if i < live { 8f32 } else { 40. } + i as f32 * 4.;
            row[..4].copy_from_slice(&x.to_le_bytes());
            row[4..8].copy_from_slice(&8f32.to_le_bytes());
        }
        let mut cmd = Command::new(&bin);
        cmd.args(["--resume", "2"]);
        let out = run(cmd, &bytes);
        if live > 2 {
            assert!(!out.status.success());
            assert!(String::from_utf8_lossy(&out.stderr).contains("Metal update failed"));
        } else {
            assert!(
                out.status.success(),
                "{}",
                String::from_utf8_lossy(&out.stderr)
            );
            let state: Value = serde_json::from_slice(&out.stdout).unwrap();
            assert_eq!(state["allocated_records"], live);
            assert_eq!(state["indirect_groups"], usize::from(live > 0));
        }
    }
}

#[test]
fn metal_persistent_ring_frontier_and_replay() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    plan["graph"]["passes"] = json!([
        {"op":"heap","name":"history","update":[["hx","index","add",1,"add"],["hy",1,"add"]]},
        {"op":"edges","name":"ring","capacity":8,"degree":[2],"target":["index","ordinal",2,"mul","add",1,"sub"],"wrap":true,"weight":[1]},
        {"op":"iterate","name":"out","heap":"history","input":"ring","rounds":3,"seed":["index",1,"lt"],"enqueue":"neighbors","update":[["sx"],["hy"]],"output":[["hx"],["hy"]]}
    ]);
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let snapshot = |ticks: &str| {
        let out = Command::new(&bin)
            .args(["--snapshot", ticks])
            .output()
            .unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    };
    let mut saved = snapshot("1");
    let offset = saved.len() - 128;
    // Frontiers {0}, {1,3}, {0,2}. Multiple paths to 0 and 2 coalesce.
    for (row, expected) in saved[offset..offset + 64]
        .chunks_exact(16)
        .zip([18., 9., 18., 9.])
    {
        assert_eq!(f32::from_le_bytes(row[..4].try_into().unwrap()), expected);
    }
    let resume = |input: &[u8]| {
        let mut cmd = Command::new(&bin);
        cmd.args(["--resume", "1"]);
        run(cmd, input)
    };
    let restored = resume(&saved);
    let full = Command::new(&bin).args(["--state", "2"]).output().unwrap();
    assert!(restored.status.success() && full.status.success());
    assert_eq!(restored.stdout, full.stdout);
    let state: Value = serde_json::from_slice(&full.stdout).unwrap();
    assert_eq!(state["queue_visits"], 5);
    assert_eq!(state["queue_rounds"], 3);
    assert_eq!(state["allocated_records"], 8);
    assert!((state["rows"][0][2].as_f64().unwrap() * 3600. - 108.).abs() < 0.001);
    saved[offset..offset + 4].copy_from_slice(&f32::NAN.to_le_bytes());
    assert!(!resume(&saved).status.success());
}

#[test]
fn metal_persistent_release_reuse_and_exhaustion() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    // Swap the two live owners after one tick. On tick four try to
    // allocate all four owners into a two-slot pool.
    plan["graph"]["passes"] = json!([
        {"op":"heap","name":"history","capacity":2,
         "live":["index",2,"lt","time",0.01,"lt","and","index",1,"gt","time",0.01,"gt","and","or","time",0.04,"gt","or"],
         "update":[["hx",1,"add"],["index"]]},
        {"op":"edges","name":"links","capacity":4,"degree":[1],"target":["index"],"weight":[1]},
        {"op":"iterate","name":"out","heap":"history","input":"links","rounds":8,
         "seed":["age",1.5,"lt"],"enqueue":"both","keep":["round",1,"lt"],
         "update":[["hx",1,"add"],["sy"]],"output":[["hx"],["hy"]]}
    ]);
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let run = |mode: &str, t: &str| Command::new(&bin).args([mode, t]).output().unwrap();
    for tick in ["1", "2", "3"] {
        let out = run("--state", tick);
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        let state: Value = serde_json::from_slice(&out.stdout).unwrap();
        assert_eq!(state["queue_rounds"], if tick == "3" { 0 } else { 2 });
        assert_eq!(state["queue_visits"], if tick == "3" { 0 } else { 4 });
    }
    let snapshot = run("--snapshot", "2").stdout;
    let heap = &snapshot[snapshot.len() - 128..snapshot.len() - 64];
    assert_eq!(&heap[..32], &[0u8; 32]);
    for row in heap[32..].chunks_exact(16) {
        assert_eq!(f32::from_le_bytes(row[..4].try_into().unwrap()), 3.);
        assert_eq!(f32::from_le_bytes(row[8..12].try_into().unwrap()), 1.);
    }
    let overflow = run("--state", "4");
    assert!(!overflow.status.success());
    assert!(String::from_utf8_lossy(&overflow.stderr).contains("Metal update failed"));
}

#[test]
fn metal_typed_pool_mutations_and_convergence() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    plan["graph"]["passes"] = json!([
        {"op":"records","name":"pool","fields":{"charge":"f32","flag":"bool","label":"i32","ticks":"u32"},
         "allocate":[true],"delete":["index",2,"gt","time",0.03,"gt","and","time",0.05,"lt","and"],
         "update":{"charge":[8],"flag":["flag","not"],"label":[{"i32":-27}],"ticks":["ticks",{"u32":1},"add"]}},
        {"op":"links","name":"ring","records":"pool","degree":1,"target":["index",1,"add","age",1,"sub","add"],
          "weight":[0.5],"wrap":true,"insert":["age",1.5,"lt"],"rewire":["age",1,"gt","age",3,"lt","and"]},
        {"op":"solve","name":"out","input":"ring","limit":6,"tolerance":0.5,
         "update":{"charge":["sum_charge"]},"output":[["charge"],["ticks","float"]]}
    ]);
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let run = |mode: &str, t: &str| {
        let out = Command::new(&bin).args([mode, t]).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    };
    let state: Value = serde_json::from_slice(&run("--state", "1")).unwrap();
    assert_eq!(state["solver_rounds"], 4);
    assert_eq!(state["capped_solves"], 0);
    assert_eq!(state["live_records"], 4);
    assert_eq!(state["live_edges"], 4);
    let first = run("--snapshot", "1");
    let at = first.len() - 4 * (20 + 8 + 16);
    let word =
        |b: &[u8], k: usize| u32::from_le_bytes(b[at + 4 * k..at + 4 * k + 4].try_into().unwrap());
    assert_eq!(word(&first, 1), 0.5f32.to_bits());
    assert_eq!(word(&first, 2), 1);
    assert_eq!(word(&first, 3), (-27i32) as u32);
    assert_eq!(word(&first, 20), 2);
    let second = run("--snapshot", "2");
    assert_eq!(word(&second, 20), 3);
    assert_eq!(word(&second, 2), 0);
    let third = run("--snapshot", "3");
    assert_eq!(word(&third, 20), 3);
    assert_eq!(word(&third, 22), 0);
    assert_eq!(word(&third, 15), 0);
    let fourth = run("--snapshot", "4");
    assert_eq!(word(&fourth, 19), 1);
    assert_eq!(word(&fourth, 4), 4);
    assert_eq!(word(&fourth, 22), 0);
}

#[test]
fn metal_typed_limit_edge_removal_and_checkpoint_guards() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    plan["graph"]["passes"] = json!([
        {"op":"records","name":"pool","fields":{"flag":"bool","k":"u32"},
         "update":{"flag":["flag","not"],"k":[{"u32":4294967295u32}]}},
        {"op":"links","name":"edges","records":"pool","degree":1,"target":["id","float"],
         "weight":[1],"remove":["exists","field_flag","not","and"]},
        {"op":"solve","name":"out","input":"edges","limit":2,"tolerance":1,
         "update":{"k":["k",{"u32":1},"add"]},"output":[["k","float"],[0]]}
    ]);
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let mut snap = Command::new(&bin)
        .args(["--snapshot", "1"])
        .output()
        .unwrap()
        .stdout;
    let off = snap.len() - 4 * (12 + 8 + 16);
    assert_eq!(
        u32::from_le_bytes(snap[off + 8..off + 12].try_into().unwrap()),
        1
    );
    let resume = |input: &[u8]| {
        let mut cmd = Command::new(&bin);
        cmd.args(["--resume", "1"]);
        run(cmd, input)
    };
    let state: Value = serde_json::from_slice(&resume(&snap).stdout).unwrap();
    assert_eq!(state["solver_rounds"], 2);
    assert_eq!(state["capped_solves"], 1);
    assert_eq!(state["live_edges"], 0);
    snap[off + 4] = 2;
    assert!(!resume(&snap).status.success());
    snap[off + 4] = 1;
    snap[off + 48] = 7;
    assert!(!resume(&snap).status.success());
}

#[test]
fn metal_typed_nested_references_growth_and_branches() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    plan["graph"]["passes"] = json!([
        {"op":"records","name":"sources","fields":{"vector":{"gain":"f32"}},
         "delete":["index",3,"eq","age",1,"eq","and"],
         "update":{"vector.gain":{"init":[1],"while":["acc",4,"lt"],"limit":7,"next":["acc",2,"mul"]}}},
        {"op":"records","name":"agents","fields":{"state":{"source":{"ref":"sources"},"value":"f32"}},
         "update":{"state.source":[{"u32":3},"id","sub"],"state.value":[0]}},
        {"op":"links","name":"edges","records":"agents","initial_degree":1,"degree":4,
         "demand":["age",3,"lt","age",4,"select"],"target":["index","ordinal","add"],"weight":["age"],"wrap":true},
        {"op":"solve","name":"out","input":"edges","limit":4,"tolerance":0,
         "update":{"state.value":{"if":["state.source.valid"],"then":["state.source.vector.gain"],"else":[-1]}},
         "output":[["state.value"],["state.source.valid","float"]]}
    ]);
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let run = |mode: &str, t: &str| {
        let out = Command::new(&bin).args([mode, t]).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    };
    let s: Value = serde_json::from_slice(&run("--state", "2")).unwrap();
    assert_eq!(s["live_records"], 7);
    assert_eq!(s["graph_growths"], 1);
    assert_eq!(s["live_edges"], 8);
    assert!((s["rows"][0][2].as_f64().unwrap() * 3600. - 3.).abs() < 0.001);
    let third = run("--snapshot", "3");
    let base = third.len() - 64 - 128 - 4;
    let word = |at| u32::from_le_bytes(third[at..at + 4].try_into().unwrap());
    assert_eq!(word(base), 4);
    for j in 0..4 {
        assert_eq!(word(base + 4 + 8 * j), j as u32 + 1);
        assert_eq!(word(base + 8 + 8 * j), [1f32, 2., 3., 3.][j].to_bits());
    }
    let mut snap = run("--snapshot", "2");
    let resume = |input: &[u8]| {
        let mut cmd = Command::new(&bin);
        cmd.args(["--resume", "1"]);
        self::run(cmd, input)
    };
    let result = resume(&snap);
    assert!(result.status.success());
    let restored: Value = serde_json::from_slice(&result.stdout).unwrap();
    let direct: Value = serde_json::from_slice(&run("--state", "3")).unwrap();
    assert_eq!(restored["rows"], direct["rows"]);
    assert_eq!(direct["graph_growths"], 1);
    assert_eq!(direct, restored);
    assert_eq!(direct["live_edges"], 16);
    let width = snap.len() - 64 - 64 - 4;
    snap[width] = 5;
    assert!(!resume(&snap).status.success());
    snap[width] = 2;
    // Alphabetical owner order puts agents before sources. Source 3 is dead.
    let start = width - 4 * (12 + 8);
    snap[start + 4] = 4;
    assert!(!resume(&snap).status.success());
}

#[test]
fn metal_cyclic_heap_growth_and_function_calls() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    plan["graph"] = json!({"functions":[
      {"name":"double","params":["f32"],"result":"f32","body":["arg0",2,"mul"]},
      {"name":"scale","params":["f32"],"result":"f32","body":["arg0",{"call":"double"},1,"add"]}
    ],"passes":[
      {"op":"records","name":"a","initial_capacity":1,"fields":{"b":{"ref":"b"},"value":"f32"},
       "update":{"b":[{"u32":3},"id","sub"],"value":["index"]}},
      {"op":"records","name":"b","fields":{"a":{"ref":"a"},"answer":"f32"},
       "delete":["id",{"u32":3},"eq","age",1,"eq","and"],
       "update":{"a":["id"],"answer":[0]}},
      {"op":"links","name":"edges","records":"b","degree":1,"target":["index"],"weight":[1]},
      {"op":"solve","name":"out","input":"edges","limit":3,"tolerance":0,
       "update":{"answer":{"if":["a.b.a.valid"],"then":["a.b.a.value",{"call":"scale"}],"else":[-1]}},
       "output":[["answer"],[0]]}
    ]});
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let snap = |t: &str| {
        let r = Command::new(&bin).args(["--snapshot", t]).output().unwrap();
        assert!(r.status.success(), "{}", String::from_utf8_lossy(&r.stderr));
        r.stdout
    };
    let first = snap("1");
    let off = first.len() - 64 - 32 - 96 - 4;
    let word = |bytes: &[u8], k: usize| {
        u32::from_le_bytes(bytes[off + 4 * k..off + 4 * k + 4].try_into().unwrap())
    };
    assert_eq!(word(&snap("0"), 0), 1);
    assert_eq!(word(&first, 0), 4);
    for i in 0..4 {
        assert_eq!(word(&first, 15 + 3 * i), (7.0 - 2.0 * i as f32).to_bits());
    }
    let mut second = snap("2");
    assert_eq!(word(&second, 2), 0);
    assert_eq!(word(&second, 15), (-1f32).to_bits());
    let resume = |s: &[u8]| {
        let mut cmd = Command::new(&bin);
        cmd.args(["--resume", "1"]);
        run(cmd, s)
    };
    assert!(resume(&second).status.success());
    second[off] = 2;
    assert!(!resume(&second).status.success());
}

#[test]
fn metal_collects_unreachable_cycles_after_multiple_expansions() {
    let dir = tempfile::tempdir().unwrap();
    let mut plan = sparse_plan();
    plan["graph"] = json!({"maintenance":{"interval":4,"roots":["nodes.keep"],"compact":true},"passes":[
        {"op":"records","name":"nodes","initial_capacity":1,
         "fields":{"keep":"bool","peer":{"ref":"nodes"},"total":"f32"},
         "allocate":["index","time",60,"mul",1.5,"add","lt"],
         "update":{"keep":["index",0,"eq"],"peer":[{"u32":3},"id","sub"],"total":["index"]}},
        {"op":"links","name":"edges","records":"nodes","degree":1,"target":["index"],"weight":[1]},
        {"op":"solve","name":"out","input":"edges","limit":2,"tolerance":0,"update":{"total":["index"]},"output":[["peer.total"],[0]]}
    ]});
    build_graph(dir.path(), plan);
    let bin = dir.path().join("build/program");
    let exec = |flag: &str, t: &str| {
        let out = Command::new(&bin).args([flag, t]).output().unwrap();
        assert!(
            out.status.success(),
            "{}",
            String::from_utf8_lossy(&out.stderr)
        );
        out.stdout
    };
    let state = |t| serde_json::from_slice::<Value>(&exec("--state", t)).unwrap();
    assert_eq!(state("1")["heap_expansions"], 1);
    assert_eq!(state("2")["heap_expansions"], 1);
    let gc = state("4");
    for key in [
        "collected_records",
        "compacted_records",
        "live_records",
        "live_edges",
    ] {
        assert_eq!(gc[key], 2, "{key}");
    }
    let snap = exec("--snapshot", "4");
    let start = snap.len() - 64 - 32 - 64 - 4;
    let word =
        |i: usize| u32::from_le_bytes(snap[start + 4 * i..start + 4 * i + 4].try_into().unwrap());
    assert_eq!(word(0), 4);
    assert_eq!(word(3), 4);
    assert_eq!(word(15), 1);
    assert!((5..13).all(|i| word(i) == 0));
    let mut cmd = Command::new(&bin);
    cmd.args(["--resume", "1"]);
    let resumed = run(cmd, &snap);
    assert_eq!(resumed.stdout, exec("--state", "5"));
}
