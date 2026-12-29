//! Target boundary. Backends consume only the validated register instruction
//! stream. Object format and runtime linkage follow the native host.
mod x86;
use crate::native::command;
use anyhow::{Result, bail, ensure};
use std::{env::consts, path::Path, process::Command};

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Target {
    Arm64,
    X86_64,
}
impl Target {
    pub fn select(name: &str, native: bool) -> Result<Self> {
        let arch = match name {
            "arm64" | "aarch64" => Self::Arm64,
            "x86_64" | "x86-64" | "amd64" => Self::X86_64,
            "host" => return Self::select(consts::ARCH, native),
            _ => bail!("unsupported architecture {name}"),
        };
        if native {
            ensure!(
                matches!(
                    (arch, consts::ARCH, consts::OS),
                    (Self::X86_64, "x86_64", "linux" | "macos")
                        | (Self::Arm64, "aarch64", "macos" | "linux")
                ),
                "native builds require a matching host. Use emit --target for cross-assembly"
            );
        }
        Ok(arch)
    }
    pub fn lower(self, code: &str) -> Result<String> {
        match self {
            Self::X86_64 => x86::lower(code, cfg!(target_os = "macos")),
            Self::Arm64 if cfg!(all(target_os = "linux", target_arch = "aarch64")) => Ok(code
                .replace(".globl _", ".globl ")
                .replace("bl _", "bl ")
                .replace("\n_", "\n")),
            Self::Arm64 => Ok(code.into()),
        }
    }
    pub fn version(self) -> Result<String> {
        Ok(format!(
            "{self:?}:{}:{}:{}",
            consts::OS,
            command(Command::new("cc").arg("--version"))?,
            command(Command::new("rustc").arg("-Vv"))?
        ))
    }
    pub fn assemble(self, dir: &Path, name: &str) -> Result<()> {
        let mut cc = Command::new("cc");
        if cfg!(target_os = "macos") {
            cc.args([
                "-arch",
                match self {
                    Self::Arm64 => "arm64",
                    Self::X86_64 => "x86_64",
                },
            ]);
        }
        command(cc.current_dir(dir).args([
            "-c",
            &format!("{name}.s"),
            "-o",
            &format!("{name}.o"),
        ]))?;
        Ok(())
    }
}
