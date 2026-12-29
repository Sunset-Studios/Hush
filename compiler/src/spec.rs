use crate::arrays::ArrayOp;
use anyhow::{Context, Result, bail, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
};

pub type Documents = BTreeMap<String, String>;
pub type Case = (i64, i64, i64, u8);

#[derive(Default, Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Program {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pointer: Option<crate::pointers::Source>,
    pub name: String,
    pub invariants: Vec<String>,
    pub operations: Vec<Operation>,
    #[serde(default)]
    pub arrays: Vec<ArrayOp>,
    #[serde(default)]
    pub structures: Vec<crate::records::Structure>,
    #[serde(default)]
    pub indexes: Vec<crate::records::Index>,
    pub conflicts: Vec<String>,
    pub assumptions: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Operation {
    pub id: String,
    pub description: String,
    pub source: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub calls: Vec<String>,
    pub tests: Vec<Case>,
}

pub fn identifier(s: &str) -> bool {
    (1..=48).contains(&s.len())
        && s.as_bytes()[0].is_ascii_lowercase()
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

pub fn documents(root: &Path) -> Result<Documents> {
    fn visit(root: &Path, path: &Path, docs: &mut Documents, remaining: &mut usize) -> Result<()> {
        for entry in fs::read_dir(path)? {
            let entry = entry?;
            let path = entry.path();
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if name.starts_with('.')
                || matches!(&*name, "build" | "node_modules" | "target" | "dist")
            {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_dir() {
                visit(root, &path, docs, remaining)?
            } else if kind.is_file() && path.extension().is_some_and(|e| e == "md") {
                let key = path
                    .strip_prefix(root)?
                    .to_str()
                    .context("invalid document path")?
                    .to_owned();
                ensure!(
                    docs.len() < 64 && entry.metadata()?.len() <= *remaining as u64,
                    "use a dedicated spec folder (64 files / 64 KiB maximum)"
                );
                let text = fs::read_to_string(&path)?;
                *remaining = remaining
                    .checked_sub(text.len())
                    .context("specs too large")?;
                docs.insert(key, text);
            }
        }
        Ok(())
    }
    let mut docs = Documents::new();
    visit(root, root, &mut docs, &mut 65536)?;
    ensure!(!docs.is_empty(), "no Markdown specifications found");
    Ok(docs)
}

impl Program {
    pub fn validate(&self, docs: &Documents) -> Result<()> {
        ensure!(
            self.conflicts.is_empty(),
            "specification conflicts: {:?}",
            self.conflicts
        );
        ensure!(
            identifier(&self.name)
                && (1..=32).contains(
                    &(self.operations.len()
                        + self.arrays.len()
                        + self.indexes.len()
                        + usize::from(self.pointer.is_some()))
                ),
            "invalid program name or operation count"
        );
        if let Some(p) = &self.pointer {
            ensure!(
                self.operations.is_empty()
                    && self.arrays.is_empty()
                    && self.indexes.is_empty()
                    && self.structures.is_empty(),
                "pointer programs require a dedicated project"
            );
            p.validate(docs)?;
        }
        let mut ids = BTreeSet::new();
        for op in &self.operations {
            ensure!(
                identifier(&op.id) && ids.insert(&op.id),
                "invalid or duplicate operation {}",
                op.id
            );
            ensure!(
                docs.contains_key(&op.source) && !op.description.trim().is_empty(),
                "missing source or description for {}",
                op.id
            );
            ensure!(
                (1..=128).contains(&op.tests.len()),
                "supply 1–128 tests for {}",
                op.id
            );
            let mut seen = BTreeMap::new();
            for &(a, b, v, s) in &op.tests {
                ensure!(s <= 2 && (s == 0 || v == 0), "bad outcome for {}", op.id);
                ensure!(
                    seen.insert((a, b), (v, s)).is_none_or(|old| old == (v, s)),
                    "conflicting tests for {}",
                    op.id
                );
                if let Some(expected) = oracle(&op.id, a, b) {
                    ensure!(
                        expected == (v, s),
                        "{}({a},{b}) violates checked arithmetic",
                        op.id
                    );
                }
            }
        }
        self.order()?;
        self.validate_records(docs)?;
        let scalars = ids.clone();
        for array in &self.arrays {
            ensure!(ids.insert(&array.id), "duplicate operation {}", array.id);
            array.validate(docs, &scalars)?;
            if let Some(ty) = &array.scratch {
                ensure!(
                    array.mode == crate::arrays::Mode::Custom
                        && self.structures.iter().any(|s| &s.id == ty),
                    "unknown or unsupported scratch type {ty}"
                );
            }
        }
        Ok(())
    }

    /// Resolve forward references once. No recursive call can reach the emitter.
    pub fn order(&self) -> Result<Vec<&Operation>> {
        let mut done = BTreeSet::new();
        let mut order = vec![];
        for op in &self.operations {
            let mut seen = BTreeSet::new();
            for dep in &op.calls {
                ensure!(
                    seen.insert(dep) && self.operations.iter().any(|d| &d.id == dep),
                    "{}: missing or repeated dependency {dep}",
                    op.id
                );
            }
        }
        while order.len() < self.operations.len() {
            let next = self
                .operations
                .iter()
                .find(|op| !done.contains(&op.id) && op.calls.iter().all(|id| done.contains(id)))
                .context("cyclic function dependencies")?;
            done.insert(&next.id);
            order.push(next);
        }
        Ok(order)
    }

    pub fn dependencies(&self, roots: &[&str]) -> Result<Vec<&str>> {
        let mut ids = BTreeSet::new();
        for &root in roots {
            ids.insert(root);
        }
        let order = self.order()?;
        for op in order.iter().rev() {
            if ids.contains(op.id.as_str()) {
                ids.extend(op.calls.iter().map(String::as_str));
            }
        }
        Ok(order
            .into_iter()
            .map(|op| op.id.as_str())
            .filter(|id| ids.contains(id))
            .collect())
    }

    pub fn retain_tests(&mut self, previous: &Program) -> Result<()> {
        if let (Some(p), Some(old)) = (&mut self.pointer, &previous.pointer) {
            for case in &old.tests {
                if !p.tests.contains(case) {
                    p.tests.push(case.clone())
                }
            }
        }
        for index in &mut self.indexes {
            if let Some(old) = previous.indexes.iter().find(|i| i.id == index.id) {
                for test in &old.tests {
                    if !index.tests.contains(test) {
                        index.tests.push(test.clone());
                    }
                }
            }
        }
        for array in &mut self.arrays {
            if let Some(old) = previous.arrays.iter().find(|item| item.id == array.id) {
                for case in &old.tests {
                    if !array.tests.contains(case) {
                        array.tests.push(case.clone());
                    }
                }
            }
        }
        for op in &mut self.operations {
            if let Some(old) = previous.operations.iter().find(|item| item.id == op.id) {
                for test in &old.tests {
                    if !op.tests.contains(test) {
                        op.tests.push(*test)
                    }
                }
            }
        }
        Ok(())
    }
}

fn oracle(id: &str, a: i64, b: i64) -> Option<(i64, u8)> {
    let value = match id {
        "add" => a.checked_add(b),
        "subtract" => a.checked_sub(b),
        "multiply" => a.checked_mul(b),
        "divide" if b == 0 => return Some((0, 1)),
        "divide" => a.checked_div(b),
        "modulus" if b == 0 => return Some((0, 1)),
        "modulus" => a.checked_rem(b),
        _ => return None,
    };
    Some(value.map_or((0, 2), |v| (v, 0)))
}

pub fn cases(op: &Operation) -> String {
    use std::fmt::Write;
    let mut rows = String::new();
    let mut add = |a, b, v, s| writeln!(rows, "{} {a} {b} {v} {s}", op.id).unwrap();
    for &(a, b, v, s) in &op.tests {
        add(a, b, v, s)
    }
    rows += &oracle_cases(&op.id, &op.id);
    rows
}

pub fn oracle_cases(original: &str, target: &str) -> String {
    use std::fmt::Write;
    let mut rows = String::new();
    if oracle(original, 0, 0).is_some() {
        let mut seed = 123456789u64;
        let mut next = || {
            seed ^= seed << 13;
            seed ^= seed >> 7;
            seed ^= seed << 17;
            seed as i64
        };
        let edges = [i64::MIN, i64::MAX, -1, 0, 1, 2, -2];
        for i in 0..10000 {
            let (a, b) = match i {
                0..49 => (edges[i / 7], edges[i % 7]),
                49..5000 => (next() >> 34, next() >> 34),
                _ => (next(), next()),
            };
            let (v, s) = oracle(original, a, b).unwrap();
            writeln!(rows, "{target} {a} {b} {v} {s}").unwrap();
        }
    }
    rows
}

/// The offline dialect is deliberately closed. Unknown prose must go through analysis.
pub fn offline(docs: &Documents) -> Result<Program> {
    let mut program = Program {
        pointer: None,
        name: String::new(),
        operations: vec![],
        arrays: vec![],
        invariants: vec![],
        assumptions: vec![],
        structures: vec![],
        indexes: vec![],
        conflicts: vec![],
    };
    for (source, text) in docs {
        let mut in_array = false;
        for line in text.lines().map(str::trim).filter(|l| !l.is_empty()) {
            if let Some(name) = line.strip_prefix("# Program ") {
                ensure!(program.name.is_empty(), "multiple programs");
                program.name = name.into();
            } else if matches!(
                line,
                "# Operations" | "# Invariants" | "Print the result of OP LEFT RIGHT."
            ) {
                continue;
            } else if matches!(
                line,
                "- Use checked signed 64-bit integers."
                    | "- Report division by zero."
                    | "- Truncate division toward zero."
            ) {
                program.invariants.push(line.into());
            } else if let Some(id) = line.strip_prefix("## ") {
                if let Some((name, params)) = id.split_once(" = ") {
                    let (mode, helper) = params
                        .split_once(' ')
                        .context("expected scan or adjacent followed by helper")?;
                    let mode = match mode {
                        "scan" => crate::arrays::Mode::Scan,
                        "adjacent" => crate::arrays::Mode::Adjacent,
                        _ => bail!("unsupported offline array mode"),
                    };
                    program.arrays.push(ArrayOp {
                        helpers: vec![],
                        scratch: None,
                        id: name.into(),
                        mode,
                        helper: helper.into(),
                        description: String::new(),
                        source: source.clone(),
                        tests: vec![],
                    });
                    in_array = true;
                    continue;
                }
                in_array = false;
                ensure!(
                    oracle(id, 1, 1).is_some(),
                    "unknown offline operation: {id}"
                );
                program.operations.push(Operation {
                    id: id.into(),
                    calls: vec![],
                    description: format!("checked {id}"),
                    source: source.clone(),
                    tests: vec![],
                });
            } else if let Some(example) = line.strip_prefix("- ") {
                if in_array {
                    let (input, output) = example
                        .split_once("->")
                        .context("expected input -> output")?;
                    program
                        .arrays
                        .last_mut()
                        .unwrap()
                        .tests
                        .push((serde_json::from_str(input)?, serde_json::from_str(output)?));
                    continue;
                }
                let op = program
                    .operations
                    .last_mut()
                    .filter(|o| &o.source == source)
                    .context("example outside operation")?;
                let parts: Vec<_> = example.split_whitespace().collect();
                let [a, b, "->", result] = parts.as_slice() else {
                    bail!("invalid example {line}")
                };
                let (v, s) = match *result {
                    "overflow" => (0, 2),
                    "division_by_zero" => (0, 1),
                    v => (v.parse()?, 0),
                };
                op.tests.push((a.parse()?, b.parse()?, v, s));
            } else {
                bail!("unsupported offline line in {source}: {line}. Use Hush for free-form prose")
            }
        }
    }
    Ok(program)
}

pub fn builtin(id: &str) -> Result<Vec<String>> {
    let body = match id {
        "add" => "adds r0, r0, r1\nb.vs Loverflow",
        "subtract" => "subs r0, r0, r1\nb.vs Loverflow",
        "multiply" => {
            "smulh r9, r0, r1\nmul r0, r0, r1\nasr r10, r0, #63\ncmp r9, r10\nb.ne Loverflow"
        }
        "divide" | "modulus" => {
            "cbz r1, Lzero\nmov r9, #0x8000000000000000\ncmp r0, r9\nb.ne Lsafe\ncmn r1, #1\nb.eq Loverflow\nLsafe:\nsdiv r9, r0, r1"
        }
        _ => bail!("unknown operation"),
    };
    let result = match id {
        "divide" => "mov r0, r9\n",
        "modulus" => "msub r0, r9, r1, r0\n",
        _ => "",
    };
    Ok(
        format!("{body}\n{result}ret\nLoverflow:\nret_overflow\nLzero:\nret_zero_divisor")
            .lines()
            .map(String::from)
            .collect(),
    )
}
