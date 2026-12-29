use crate::spec::{Documents, identifier};
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum Mode {
    Scan,
    Adjacent,
    Custom,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ArrayOp {
    pub id: String,
    pub source: String,
    pub mode: Mode,
    #[serde(default)]
    pub helper: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub helpers: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scratch: Option<String>,
    #[serde(default)]
    pub description: String,
    pub tests: Vec<(Vec<i64>, Vec<i64>)>,
}

impl ArrayOp {
    pub fn dependencies(&self) -> Vec<&str> {
        std::iter::once(self.helper.as_str())
            .filter(|s| !s.is_empty())
            .chain(self.helpers.iter().map(String::as_str))
            .collect()
    }

    pub fn validate(&self, docs: &Documents, scalars: &BTreeSet<&String>) -> Result<()> {
        ensure!(
            identifier(&self.id) && docs.contains_key(&self.source),
            "bad array operation or source: {}",
            self.id
        );
        ensure!(
            scalars.contains(&self.helper) || (self.mode == Mode::Custom && self.helper.is_empty()),
            "{} needs a declared scalar helper, got {:?}",
            self.id,
            self.helper
        );
        ensure!(
            self.helpers.is_empty() || self.mode == Mode::Custom,
            "extra helpers require a custom kernel"
        );
        let mut unique = BTreeSet::new();
        for helper in self.dependencies() {
            ensure!(
                unique.insert(helper) && scalars.iter().any(|v| v.as_str() == helper),
                "missing or duplicate helper {helper}"
            );
        }
        ensure!(
            self.mode != Mode::Custom || !self.description.trim().is_empty(),
            "custom kernel needs a description"
        );
        ensure!(
            (1..=128).contains(&self.tests.len()),
            "supply 1–128 array tests for {}",
            self.id
        );
        let mut seen = BTreeMap::new();
        for (input, expected) in &self.tests {
            ensure!(
                input.len() == expected.len() && input.len() <= 16384,
                "{} must preserve array length (maximum 16384)",
                self.id
            );
            ensure!(
                seen.insert(input, expected)
                    .is_none_or(|old| old == expected),
                "conflicting array tests for {}",
                self.id
            );
        }
        Ok(())
    }

    pub fn cases(&self) -> Result<String> {
        let mut rows = String::new();
        for (input, expected) in &self.tests {
            rows += &format!(
                "{} {} {}\n",
                self.id,
                serde_json::to_string(input)?,
                serde_json::to_string(expected)?
            );
        }
        Ok(rows)
    }

    /// A scan carries the helper result. Adjacent pairs carry the original right operand.
    pub fn lower(&self) -> Vec<String> {
        let mut lines = vec![
            "len x9",
            "cbz x9, Ldone",
            "mov x10, #0",
            "load x0, x10",
            "Lnext:",
            "add x10, x10, #1",
            "cmp x10, x9",
            "b.hs Ldone",
            "load x1, x10",
        ];
        if self.mode == Mode::Adjacent {
            lines.push("mov x11, x1");
        }
        let call = format!("call {}", self.helper);
        lines.extend([&call, "store x0, x10"]);
        if self.mode == Mode::Adjacent {
            lines.push("mov x0, x11");
        }
        lines.extend(["b Lnext", "Ldone:", "ret"]);
        lines.into_iter().map(String::from).collect()
    }
}

/// Treat a written pair of arrays on a single example line as acceptance data.
pub fn examples(doc: &str) -> Vec<(Vec<i64>, Vec<i64>)> {
    number_examples(doc)
}

pub fn number_examples<T: serde::de::DeserializeOwned>(doc: &str) -> Vec<(Vec<T>, Vec<T>)> {
    doc.lines()
        .filter_map(|line| {
            let mut lists = line.split('[').skip(1).filter_map(|part| {
                let (body, _) = part.split_once(']')?;
                serde_json::from_str::<Vec<T>>(&format!("[{body}]")).ok()
            });
            let pair = (lists.next()?, lists.next()?);
            lists.next().is_none().then_some(pair)
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use crate::arm64::function;
    #[test]
    fn rejects_raw_addresses_and_undeclared_calls() {
        for line in [
            "load x0, x2",
            "store x1, sp",
            "len x3",
            "ldr x0, [x2]",
            "str x9, [x2]",
            "call other",
            "call main",
            "bl _hush_add",
            "L_hush_bounds:",
        ] {
            let body = [line.to_string(), "ret".to_string()];
            assert!(function("main", &body, Some("add")).is_err(), "{line}");
        }
        for line in ["call add", "load x1, x9", "store x0, x9", "len x10"] {
            let body = [line.to_string(), "ret".to_string()];
            assert!(function("main", &body, None).is_err());
            assert!(function("main", &body, Some("add")).is_ok());
        }
    }

    #[cfg(all(
        any(target_os = "macos", target_os = "linux"),
        any(target_arch = "aarch64", target_arch = "x86_64")
    ))]
    #[test]
    fn checks_each_access_on_hardware() {
        use crate::native;
        use std::{fs, process::Command};
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path();
        let operations = [
            ("past", ["len x9", "store x0, x9", "ret"]),
            ("negative", ["mov x9, #-1", "load x0, x9", "ret"]),
            ("copy", ["load x0, x9", "store x0, x1", "ret"]),
        ];
        for (name, lines) in operations {
            let text = function(name, &lines.map(String::from), Some("")).unwrap();
            fs::write(path.join(format!("{name}.s")), text).unwrap();
            native::assemble(path, name).unwrap();
        }
        native::link(path, &[], &["past", "negative", "copy"]).unwrap();
        for (op, input) in [("negative", "[42]"), ("past", "[1,2]"), ("copy", "[]")] {
            let out = Command::new(path.join("candidate"))
                .args([op, input])
                .output()
                .unwrap();
            assert_eq!(out.status.code(), Some(1));
            assert!(String::from_utf8_lossy(&out.stderr).contains("out of bounds"));
        }
    }
}
