use anyhow::{Context, Result, ensure};
use std::{
    fs,
    path::Path,
    process::{Command, Stdio},
    time::Duration,
};
use wait_timeout::ChildExt;

pub fn command(cmd: &mut Command) -> Result<String> {
    let output = cmd
        .output()
        .with_context(|| format!("starting {:?}", cmd.get_program()))?;
    ensure!(
        output.status.success(),
        "{:?}: {}",
        cmd.get_program(),
        String::from_utf8_lossy(&output.stderr)
    );
    Ok(String::from_utf8_lossy(&output.stdout).into_owned())
}

#[cfg(all(
    test,
    any(target_os = "macos", target_os = "linux"),
    any(target_arch = "aarch64", target_arch = "x86_64")
))]
pub fn assemble(dir: &Path, name: &str, code: &crate::ir::Code) -> Result<()> {
    let target = crate::target::Target::select("host", true)?;
    let file = dir.join(format!("{name}.s"));
    fs::write(&file, target.lower(code)?)?;
    target.assemble(dir, name)
}

pub fn runtime(
    names: &[&str],
    arrays: &[&str],
    records: &str,
    aliases: &std::collections::BTreeMap<String, String>,
) -> String {
    let mut redirects = String::new();
    for (old, new) in aliases {
        if crate::identifier(old) && crate::identifier(new) {
            redirects += &format!("{old:?} => {new:?},\n");
        }
    }
    let mut arms = String::new();
    for name in names {
        assert!(super::identifier(name));
        arms += &format!(
            r#""{name}" => {{
            unsafe extern "C" {{ fn hush_{name}(a:i64,b:i64)->Outcome; }}
            Ok(unsafe {{ hush_{name}(a,b) }})
        }},
"#
        );
    }
    let mut kernels = String::new();
    for name in arrays {
        assert!(super::identifier(name));
        kernels += &format!(
            r#""{name}" => {{
            unsafe extern "C" {{ fn hush_{name}(ptr:*mut i64,len:usize,heap:*mut std::ffi::c_void)->Outcome; }}
            Ok(unsafe {{ hush_{name}(data.as_mut_ptr(),data.len(),std::ptr::from_mut(&mut Heap::default()).cast()) }})
        }},
"#
        );
    }
    let defaults = if records.contains("const REAL_INPUT:") {
        ""
    } else {
        "const REAL_INPUT: bool = false;\nconst REAL_OUTPUT: bool = false;\nfn export(_: &[i64],_:&str)->Result<(),String>{Err(\"this project does not emit bytes\".into())}\n"
    };
    include_str!("runtime.rs.in")
        .replace("/* application commands */", if records.contains("mod application {") {
            r#"if args.first().is_some_and(|a| a == "--hush-check") {
                application::verify()?;
            } else if args.is_empty() || args[0].starts_with("--") {
                return application::start(&args);
            }"#
        } else {""})
        .replace("/* numeric defaults */", defaults)
        .replace(
            "/* record store */",
            if records.is_empty() {
                "fn indexed(_: &str, _: &[i64]) -> Option<Result<Vec<i64>,String>> {None}"
            } else {
                records
            },
        )
        .replace("/* byte probes */", if records.contains("const REAL_INPUT:") {
            r#"[ "probe", input, offset, expected ] => {
                let (_, bytes) = execute(&parse_array(input, REAL_INPUT)?)?;
                let i = offset.parse::<usize>().map_err(|_| "invalid offset")?;
                let expected = expected.parse::<u8>().map_err(|_| "invalid expected byte")?;
                if bytes.get(i) != Some(&expected) {
                    return Err(format!("byte mismatch for {input} at {i}, expected {expected}, got {:?}",bytes.get(i)));
                }
            }"#
        } else {""})
        .replace("/* aliases */", &redirects)
        .replace("/* operations */", &arms)
        .replace("/* arrays */", &kernels)
}

pub fn link(dir: &Path, names: &[&str], arrays: &[&str]) -> Result<()> {
    link_program(dir, names, arrays, "", false)
}

pub fn link_program(
    dir: &Path,
    names: &[&str],
    arrays: &[&str],
    records: &str,
    pointer: bool,
) -> Result<()> {
    let units = if pointer {
        vec!["run".to_string()]
    } else {
        vec![]
    };
    link_units(
        dir,
        names,
        arrays,
        records,
        &units,
        &Default::default(),
        &[],
    )
}

pub fn link_units(
    dir: &Path,
    names: &[&str],
    arrays: &[&str],
    records: &str,
    units: &[String],
    aliases: &std::collections::BTreeMap<String, String>,
    libraries: &[String],
) -> Result<()> {
    fs::write(
        dir.join("main.rs"),
        runtime(names, arrays, records, aliases),
    )?;
    let mut cmd = Command::new("rustc");
    cmd.current_dir(dir)
        .args(["main.rs", "--edition=2024", "-o", "candidate"]);
    for unit in units {
        cmd.arg(format!("-Clink-arg={unit}.o"));
    }
    if records.contains("mod application {") {
        cmd.arg("-Copt-level=3");
        for arg in libraries {
            cmd.arg(format!("-Clink-arg={arg}"));
        }
    }
    for name in names.iter().chain(arrays) {
        cmd.arg(format!("-Clink-arg={name}.o"));
    }
    // Retain the exact object code and static libraries passed to the
    // linker. Recompilation must never consult mutable project link flags.
    if records.contains("mod application {") {
        let mut recipe = Vec::new();
        for arg in cmd
            .get_args()
            .filter_map(|arg| arg.to_str()?.strip_prefix("-Clink-arg="))
        {
            if arg.ends_with(".o") || arg.ends_with(".a") {
                let file = format!(
                    "relink-{}.{}",
                    recipe.len(),
                    if arg.ends_with(".o") { "o" } else { "a" }
                );
                fs::copy(dir.join(arg), dir.join(&file))?;
                recipe.push(file);
            } else {
                recipe.push(arg.to_owned());
            }
        }
        fs::write(dir.join("relink.json"), serde_json::to_vec(&recipe)?)?;
    }
    command(&mut cmd)?;
    Ok(())
}

pub fn check(dir: &Path, cases: &str) -> Result<()> {
    let input = dir.join("cases");
    fs::write(&input, cases)?;
    let child = Command::new(dir.join("candidate"))
        .arg("--hush-check")
        .env_clear()
        .stdin(fs::File::open(input)?)
        .stderr(Stdio::piped())
        .spawn()?;
    // A retained example and its property check each execute the full
    // program. Keep a bounded budget when several renders share a suite.
    let runs = cases
        .lines()
        .filter(|line| line.starts_with("run ") || line.starts_with("probe "))
        .count()
        .clamp(1, 12) as u64;
    let timeout = if cfg!(target_arch = "x86_64") {
        60
    } else {
        5 * runs
    };
    finish(child, timeout)
}

pub fn output_digest(dir: &Path, args: &str) -> Result<String> {
    let tmp = tempfile::tempdir_in(dir)?;
    let output = tmp.path().join("output");
    let child = Command::new(dir.join("candidate"))
        .arg("--out")
        .arg(&output)
        .arg(args)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()?;
    finish(child, 60)?;
    let mut hasher = blake3::Hasher::new();
    std::io::copy(&mut fs::File::open(output)?, &mut hasher)?;
    Ok(hasher.finalize().to_hex().to_string())
}

pub(crate) fn finish(mut child: std::process::Child, timeout: u64) -> Result<()> {
    use std::io::Read;
    // A shader diagnostic can exceed the OS pipe buffer. Drain while waiting,
    // keeping only its prefix. A descendant may hold the write end after exit.
    let stderr = child.stderr.take().map(|mut pipe| {
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            let mut diagnostic = Vec::new();
            let _ = pipe.by_ref().take(65536).read_to_end(&mut diagnostic);
            let _ = tx.send(diagnostic);
            let _ = std::io::copy(&mut pipe, &mut std::io::sink());
        });
        rx
    });
    if child.wait_timeout(Duration::from_secs(timeout))?.is_none() {
        child.kill()?;
        child.wait()?;
        anyhow::bail!("native verification timed out")
    }
    let status = child.wait()?;
    if !status.success() {
        let diagnostic = stderr
            .and_then(|rx| rx.recv_timeout(Duration::from_secs(1)).ok())
            .unwrap_or_default();
        anyhow::bail!(
            "verification failed ({}): {}",
            status,
            String::from_utf8_lossy(&diagnostic)
        );
    }
    Ok(())
}

#[cfg(all(test, unix))]
#[test]
fn oversized_diagnostic_preserves_failure_instead_of_timing_out() {
    let child = Command::new("sh")
        .args([
            "-c",
            "echo shader_error >&2; head -c 1048576 /dev/zero >&2; exit 1",
        ])
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    let message = finish(child, 5).unwrap_err().to_string();
    assert!(message.contains("shader_error") && message.len() < 66000);
}
