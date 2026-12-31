//! Build pinned SDKs outside the project and publish each only after success.
use super::*;
use std::{fs, process::Command};

const BUILD: &str = include_str!("../../libraries/build.sh");

pub(super) fn sdk(package: &str) -> Result<PathBuf> {
    prepare(package, &[package])
}

pub(super) fn prepare(package: &str, args: &[&str]) -> Result<PathBuf> {
    let cache = PathBuf::from(std::env::var_os("HOME").context("native builds require HOME")?)
        .join(".cache/hushc");
    let base =
        cache
            .join("native")
            .join(hash((BUILD, std::env::consts::OS, std::env::consts::ARCH))?);
    fs::create_dir_all(&base)?;
    let base = base.canonicalize()?;
    let target = base.join(package);
    let lock = fs::File::options()
        .create(true)
        .truncate(false)
        .write(true)
        .open(base.join(format!("{package}.lock")))?;
    lock.lock()?;
    if !target.is_dir() {
        eprintln!("Preparing static native package {package}");
        let stage = tempfile::tempdir_in(&base)?;
        let result = Command::new("sh")
            .args(["-c", BUILD, "hushc"])
            .arg(cache.join("archives"))
            .args(args)
            .current_dir(stage.path())
            .output()?;
        ensure!(
            result.status.success(),
            "building {package}: {}",
            String::from_utf8_lossy(&result.stderr)
        );
        let release = stage.path().join("release");
        fs::create_dir(&release)?;
        for part in ["include", "lib", "notices", "sources.txt", "link.txt"] {
            let src = stage.path().join(part);
            if part != "link.txt" || src.exists() {
                fs::rename(src, release.join(part))?;
            }
        }
        fs::rename(release, &target)?;
    }
    Ok(target)
}

pub(super) fn link(
    sdk: &Path,
    archives: &[String],
    args: &mut Vec<String>,
    notices: &mut String,
) -> Result<()> {
    for name in archives {
        let path = sdk.join(format!("lib/lib{name}.a"));
        args.push(path.to_str().context("non-UTF8 library path")?.into());
    }
    // Keep system frameworks and flags, discarding staging paths from *-config.
    if sdk.join("link.txt").exists() {
        for flag in fs::read_to_string(sdk.join("link.txt"))?.split_whitespace() {
            if !flag.starts_with("-L")
                && !flag.ends_with(".a")
                && !archives.iter().any(|name| flag == format!("-l{name}"))
            {
                args.push(flag.into());
            }
        }
    }
    *notices += &fs::read_to_string(sdk.join("sources.txt"))?;
    let mut files = fs::read_dir(sdk.join("notices"))?.collect::<std::io::Result<Vec<_>>>()?;
    files.sort_by_key(|f| f.file_name());
    for file in files {
        *notices += &format!(
            "\n{}\n{}\n",
            file.file_name().to_string_lossy(),
            fs::read_to_string(file.path())?
        );
    }
    Ok(())
}
