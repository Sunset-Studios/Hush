//! Exercise the full native build with an offline inventory and deterministic
//! planner replies. The library records constructor and destructor order.
use serde_json::{Value, json};
use std::{
    fs,
    io::Write,
    path::Path,
    process::{Command, Stdio},
};

const HEADER: &str = r#"
typedef struct Engine Engine;
typedef struct Job Job;
Engine *start_engine(void);
Job *make_job(Engine *engine, int n);
double execute_job(const Job *job, float factor);
void stop_engine(Engine *engine);
void finish_job(Job *job);
"#;

const SOURCE: &str = r#"
#include "test.h"
#include <stdio.h>
#include <stdlib.h>
#include <math.h>
struct Engine { int active; };
struct Job { Engine *engine; int n; };
static void trace(char event) {
    const char *path=getenv("TEST_TRACE");
    if (!path) return;
    FILE *file=fopen(path,"a");
    fputc(event,file);
    fclose(file);
}
Engine *start_engine(void) {
    trace('A');
    return calloc(1,sizeof(Engine));
}
Job *make_job(Engine *engine,int n) {
    if(n<0) return NULL;
    Job *job=malloc(sizeof(Job));
    job->engine=engine;
    job->n=n;
    engine->active++;
    trace('B');
    return job;
}
double execute_job(const Job *job,float factor) {
    return job->n==99 ? NAN : job->n*factor;
}
void finish_job(Job *job) {
    job->engine->active--;
    trace('b');
    free(job);
}
void stop_engine(Engine *engine) {
    if(engine->active) abort();
    trace('a');
    free(engine);
}
"#;

fn inventory(home: &Path, header: &str, source: &str) {
    let cache = Path::new(&std::env::var_os("HOME").unwrap()).join(".cache/hushc/archives");
    fs::create_dir_all(&cache).unwrap();
    let mut files = json!({});
    for (name, contents) in [("test.h", header), ("test.c", source)] {
        let mut archive = tempfile::NamedTempFile::new_in(&cache).unwrap();
        archive.write_all(contents.as_bytes()).unwrap();
        let out = Command::new("shasum")
            .args(["-a", "256"])
            .arg(archive.path())
            .output()
            .unwrap();
        assert!(out.status.success());
        let text = String::from_utf8(out.stdout).unwrap();
        let hash = text.split_whitespace().next().unwrap();
        if let Err(e) = archive.persist_noclobber(cache.join(hash)) {
            assert_eq!(e.error.kind(), std::io::ErrorKind::AlreadyExists);
            assert_eq!(fs::read_to_string(cache.join(hash)).unwrap(), contents);
        }
        files[name] = json!(hash);
    }
    fs::write(
        home.join("inventory.json"),
        json!({"fixture":{"base":"https://example.invalid/","files":files}}).to_string(),
    )
    .unwrap();
}

#[test]
fn foreign_resource_lifetimes_survive_native_lowering() {
    let temp = tempfile::tempdir().unwrap();
    let home = temp.path();
    inventory(home, HEADER, SOURCE);
    let project = home.join("app");
    fs::create_dir(&project).unwrap();
    fs::write(
        project.join("Canvas.md"),
        "Set level to twice the item index using scale.",
    )
    .unwrap();
    let request = "## scale\nUse fixture to create an engine and run a job.\n- [\"3\",\"2\"] => 6\n- [\"99\",\"1\"] => error\n- [\"-1\",\"2\"] => error\n- [\"1.5\",\"2\"] => error\n";
    let mut build = Command::new(env!("CARGO_BIN_EXE_hushc"));
    build
        .env("HUSHC_SOURCES", home.join("inventory.json"))
        .arg("build")
        .arg(&project)
        .arg("--bridge")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let run = |args: &[&str], events: &str, success: bool| {
        let trace = home.join("trace");
        fs::write(&trace, "").unwrap();
        let output = Command::new(project.join("build/program"))
            .args(args)
            .env("TEST_TRACE", &trace)
            .output()
            .unwrap();
        assert_eq!(output.status.success(), success, "{output:?}");
        assert_eq!(fs::read_to_string(trace).unwrap(), events);
        output.stdout
    };
    for persistent in [false, true] {
        let lifetime = if persistent {
            "Lifetime: application\n"
        } else {
            ""
        };
        fs::write(project.join("Foreign.md"), format!("{request}{lifetime}")).unwrap();
        let mut child = build.spawn().unwrap();
        if !persistent {
            for reply in [
                json!({"calls":["start_engine","make_job","execute_job"],"cleanup":["stop_engine","finish_job"],"success":0,"callback_return":0}),
                json!({"width":64,"height":64,"count":2,"background":"000000","init":{"level":0},"update":{"level":"scale(i,2)"},"actions":{},"draw":[{"x":"i","y":0,"w":1,"h":"level","color":"ffffff"}]}),
            ] {
                writeln!(
                    child.stdin.as_mut().unwrap(),
                    "{}",
                    json!(reply.to_string())
                )
                .unwrap();
            }
        }
        let output = child.wait_with_output().unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
        let graph: Value =
            serde_json::from_slice(&fs::read(project.join(".hush/graph.json")).unwrap()).unwrap();
        let scope = &graph["scopes"]["scale"];
        assert_eq!(scope["releases"][0]["owner"], 1);
        assert_eq!(
            scope["releases"][1]["lifetime"],
            if persistent {
                "Application"
            } else {
                "Invocation"
            }
        );
        let ir = fs::read_to_string(project.join(".hush/run.ir")).unwrap();
        assert!(
            ir.contains("ForeignScope scale")
                && ir.contains("Borrow")
                && ir.contains("hc_scope_scale")
        );
        let state = run(
            &["--state", "2"],
            if persistent {
                "ABbBbBbBba"
            } else {
                "ABbaABbaABbaABba"
            },
            true,
        );
        let state: Value = serde_json::from_slice(&state).unwrap();
        assert_eq!(state["rows"], json!([[0.0], [2.0]]));
        run(&["--call", "scale", "-1", "2"], "Aa", false);
        run(&["--call", "scale", "99", "2"], "ABba", false);
        run(&["--call", "scale", "1.5", "2"], "", false);
    }
}

const TABLE_HEADER: &str = r#"
#ifndef TEST_TABLE_H
#define TEST_TABLE_H
#include <stddef.h>
typedef struct { unsigned char tag; double value; } Row;
typedef struct { unsigned char flags[3]; size_t count; Row *rows; } Table;
Table *new_table(void);
double total(const Table *table);
float amplify(float x);
void free_table(Table *table);
#endif
"#;
const TABLE_SOURCE: &str = r#"
#include "test.h"
#include <stdio.h>
#include <stdlib.h>
Table *new_table(void) {
    Table *t=calloc(1,sizeof(Table));
    t->flags[2]=255;
    t->count=2;
    if(!getenv("TEST_NULL")){
        t->rows=calloc(2,sizeof(Row));
        t->rows[0].value=1;
        t->rows[1].value=2;
        if(getenv("TEST_BAD")) t->rows[1].value=1e300;
        if(getenv("TEST_EMPTY")) t->count=0;
        if(getenv("TEST_HUGE")) t->count=(size_t)-1;
    }
    return t;
}
float amplify(float x) { return x*2; }
double total(const Table *t) { return t->rows[0].value+t->rows[1].value; }
void free_table(Table *t) {
    if(getenv("TEST_TRACE")) fputc('F',stderr);
    free(t->rows);
    free(t);
}
"#;
#[test]
fn native_record_memory_is_bounded_and_shared_between_ticks() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    inventory(dir, TABLE_HEADER, TABLE_SOURCE);
    let app = dir.join("app");
    fs::create_dir(&app).unwrap();
    fs::write(
        app.join("Canvas.md"),
        "Store 4 plus the item index and show the new total.\n## State\nRemember a real result.\n## Behavior\nOn sample read row one into the result.",
    )
    .unwrap();
    fs::write(
        app.join("Foreign.md"),
        r#"## adjust
Use fixture to write a row value then return the total.
Lifetime: application
- ["0","4"] => 6
- ["1","5"] => 6
- ["2","4"] => error
- ["-1","4"] => error
- ["0.5","4"] => error

## lookup
Read the row value from fixture.
- ["1"] => 2
- ["2"] => error

## flag
Read a flag byte from fixture.
- ["0"] => 0
- ["2"] => 255
- ["3"] => error

## transform
Use fixture to tag, amplify and accumulate rows.
Lifetime: application
- ["2"] => 16
- ["0"] => 8
- ["-1"] => error
- ["0.5"] => error
- ["255"] => error
"#,
    )
    .unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_hushc"))
        .args(["build", app.to_str().unwrap(), "--bridge"])
        .env("HUSHC_SOURCES", dir.join("inventory.json"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    for reply in [
        json!({"calls":["new_table","total"],"cleanup":["free_table"],"success":0,"callback_return":0,"memory":{"write":"rows.value"}}),
        json!({"calls":["new_table"],"cleanup":["free_table"],"success":0,"callback_return":0,"memory":{"read":"rows.value"}}),
        json!({"calls":["new_table"],"cleanup":["free_table"],"success":0,"callback_return":0,"memory":{"read":"flags"}}),
        json!({"calls":["new_table"],"cleanup":["free_table"],"success":0,"callback_return":0,
            "kernel":{"over":"rows.value","params":["base"],"updates":[
                {"field":"rows.tag","expr":"base+i"},
                {"field":"rows.value","expr":"amplify(rows.value + rows.tag)"}
            ],"result":"acc + rows.value"}}),
        json!({"width":64,"height":64,"count":2,"background":"000000","init":{"level":0,"sum":0},"update":{"level":"adjust(i,4+i)","sum":"transform(2)"},"actions":{},"draw":[{"x":"i","y":0,"w":1,"h":"level","color":"ffffff"}]}),
        json!({"records":[{"name":"memo","fields":[{"name":"result","kind":"real","initial":0}]}]}),
        json!({"rules":[
            {"event":"sample","every":1,"when":"flag(0) == 0","actions":[{"call":"set.memo.result","value":"lookup(1)"}]}
        ]}),
    ] {
        writeln!(
            child.stdin.as_mut().unwrap(),
            "{}",
            json!(reply.to_string())
        )
        .unwrap();
    }
    let output = child.wait_with_output().unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stderr),
        String::from_utf8_lossy(&output.stdout)
    );
    let graph: Value =
        serde_json::from_slice(&fs::read(app.join(".hush/graph.json")).unwrap()).unwrap();
    let deps = graph["nodes"]["foreign/transform"]["dependencies"]
        .as_array()
        .unwrap();
    assert!(deps.contains(&json!("layout/fixture/Table/rows.tag")));
    assert!(deps.contains(&json!("extern/fixture/amplify")));
    let ir = fs::read_to_string(app.join(".hush/run.ir")).unwrap();
    for op in [
        "MemoryEntry",
        "ForeignLoad(U8)",
        "ForeignStore(F64)",
        "amplify",
    ] {
        assert!(ir.contains(op), "{op}");
    }
    let memory = &graph["scopes"]["adjust"]["memory"];
    let layout = &memory["layout"];
    assert_eq!(layout["offset"], 16);
    assert_eq!(layout["alignment"], 8);
    assert_eq!(layout["stride"], 16);
    assert_eq!(layout["size"], 24);
    assert_eq!(layout["member_offset"], 8);
    assert_eq!(layout["extent"]["Counted"]["offset"], 8);
    assert_eq!(memory["access"]["Store"]["input"], 1);
    assert_eq!(graph["scopes"]["lookup"]["memory"]["access"], "Load");
    for id in ["foreign/lookup", "foreign/adjust"] {
        assert!(
            graph["nodes"][id]["dependencies"]
                .as_array()
                .unwrap()
                .contains(&json!("layout/fixture/Table/rows.value"))
        );
    }
    let exe = app.join("build/program");
    let deps = graph["nodes"]["fn/app_sample"]["dependencies"]
        .as_array()
        .unwrap();
    assert!(deps.contains(&json!("foreign/flag")) && deps.contains(&json!("foreign/lookup")));
    let sample = Command::new(&exe)
        .args(["--state", "1", "sample"])
        .output()
        .unwrap();
    assert!(sample.status.success(), "{sample:?}");
    assert_eq!(
        serde_json::from_slice::<Value>(&sample.stdout).unwrap()["state"]["memo.result"],
        2.
    );
    for (ticks, expected) in [
        ("1", json!([[6.0, 16.0], [9.0, 42.0]])),
        ("2", json!([[9.0, 94.0], [9.0, 198.0]])),
    ] {
        let out = Command::new(&exe)
            .args(["--state", ticks])
            .env("TEST_TRACE", "1")
            .output()
            .unwrap();
        assert!(out.status.success(), "{out:?}");
        assert_eq!(out.stderr, b"FF");
        assert_eq!(
            serde_json::from_slice::<Value>(&out.stdout).unwrap()["rows"],
            expected
        );
    }
    for (var, base, expected) in [
        ("TEST_NULL", "2", None),
        ("TEST_EMPTY", "2", Some("0")),
        ("TEST_HUGE", "2", None),
        ("TEST_BAD", "2", None),
        ("TEST_TRACE", "2", Some("16")),
    ] {
        let out = Command::new(&exe)
            .args(["--call", "transform", base])
            .env("TEST_TRACE", "1")
            .env(var, "1")
            .output()
            .unwrap();
        assert_eq!(out.status.success(), expected.is_some(), "{out:?}");
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            expected.unwrap_or("")
        );
        assert!(out.stderr.ends_with(b"F"));
        assert_eq!(out.stderr.iter().filter(|&&b| b == b'F').count(), 1);
    }
    for (index, null) in [("2", false), ("0", true)] {
        let mut cmd = Command::new(&exe);
        if null {
            cmd.env("TEST_NULL", "1");
        }
        let out = cmd
            .args(["--call", "adjust", index, "4"])
            .env("TEST_TRACE", "1")
            .output()
            .unwrap();
        assert_eq!(out.status.code(), Some(1));
        assert!(
            out.stdout.is_empty() && out.stderr.ends_with(b"F"),
            "{out:?}"
        );
    }
}
