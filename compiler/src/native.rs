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

pub fn version() -> Result<String> {
    ensure!(
        cfg!(all(target_os = "macos", target_arch = "aarch64")),
        "native builds require Apple Silicon macOS. Use emit to inspect assembly on this host"
    );
    Ok(command(Command::new("xcrun").args(["clang", "--version"]))?
        + &command(Command::new("rustc").arg("-Vv"))?)
}

pub fn assemble(dir: &Path, name: &str) -> Result<()> {
    command(Command::new("xcrun").current_dir(dir).args([
        "clang",
        "-arch",
        "arm64",
        "-c",
        &format!("{name}.s"),
        "-o",
        &format!("{name}.o"),
    ]))?;
    Ok(())
}

pub fn runtime(names: &[&str], arrays: &[&str], records: &str) -> String {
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
    fs::write(dir.join("main.rs"), runtime(names, arrays, records))?;
    let mut cmd = Command::new("rustc");
    cmd.current_dir(dir).args([
        "main.rs",
        "--edition=2024",
        "--target=aarch64-apple-darwin",
        "-o",
        "candidate",
    ]);
    if pointer {
        cmd.arg("-Clink-arg=run.o");
    }
    for name in names.iter().chain(arrays) {
        cmd.arg(format!("-Clink-arg={name}.o"));
    }
    command(&mut cmd)?;
    Ok(())
}

pub fn check(dir: &Path, cases: &str) -> Result<()> {
    let input = dir.join("cases");
    fs::write(&input, cases)?;
    let mut child = Command::new(dir.join("candidate"))
        .arg("--hush-check")
        .env_clear()
        .stdin(fs::File::open(input)?)
        .stderr(Stdio::piped())
        .spawn()?;
    if child.wait_timeout(Duration::from_secs(5))?.is_none() {
        child.kill()?;
        child.wait()?;
        anyhow::bail!("native verification timed out")
    }
    let out = child.wait_with_output()?;
    ensure!(
        out.status.success(),
        "verification failed ({}): {}",
        out.status,
        String::from_utf8_lossy(&out.stderr)
    );
    Ok(())
}
