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

fn inventory(home: &Path) {
    let cache = Path::new(&std::env::var_os("HOME").unwrap()).join(".cache/hushc/archives");
    fs::create_dir_all(&cache).unwrap();
    let mut files = json!({});
    for (name, contents) in [("test.h", HEADER), ("test.c", SOURCE)] {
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
    inventory(home);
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
