use crate::spec::{Documents, Program, identifier};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;
use std::fmt::Write;

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Structure {
    pub id: String,
    pub fields: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Key {
    pub field: String,
    #[serde(default)]
    pub helper: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Index {
    pub id: String,
    pub structure: String,
    pub keys: Vec<Key>,
    pub value: String,
    pub source: String,
    #[serde(default)]
    pub tests: Vec<(Vec<i64>, Vec<i64>)>,
}

impl Program {
    pub fn validate_records(&self, docs: &Documents) -> Result<()> {
        ensure!(self.structures.len() <= 32, "too many structures");
        let mut types = BTreeSet::new();
        for ty in &self.structures {
            let mut fields = BTreeSet::new();
            ensure!(
                identifier(&ty.id) && types.insert(&ty.id),
                "invalid or repeated structure {}",
                ty.id
            );
            ensure!(
                (1..=32).contains(&ty.fields.len())
                    && ty.fields.iter().all(|f| identifier(f) && fields.insert(f)),
                "invalid or duplicate fields on {}",
                ty.id
            );
        }
        let mut names: BTreeSet<_> = self
            .operations
            .iter()
            .map(|o| &o.id)
            .chain(self.arrays.iter().map(|o| &o.id))
            .collect();
        for index in &self.indexes {
            ensure!(
                identifier(&index.id)
                    && names.insert(&index.id)
                    && docs.contains_key(&index.source),
                "invalid index, source or duplicate operation {}",
                index.id
            );
            let ty = self
                .structures
                .iter()
                .find(|t| t.id == index.structure)
                .context("unknown index structure")?;
            ensure!(
                ty.fields.contains(&index.value) && !index.keys.is_empty(),
                "missing key or unknown result field on {}",
                index.id
            );
            let mut keys = BTreeSet::new();
            for key in &index.keys {
                ensure!(
                    ty.fields.contains(&key.field) && keys.insert(&key.field),
                    "invalid index key {}",
                    key.field
                );
                if let Some(helper) = &key.helper {
                    ensure!(
                        self.operations.iter().any(|op| &op.id == helper),
                        "unknown key helper {helper}"
                    );
                }
            }
            ensure!(
                (1..=128).contains(&index.tests.len()),
                "{} requires an example command stream and expected output on one line in {}",
                index.id,
                index.source
            );
            let mut seen = std::collections::BTreeMap::new();
            for (input, output) in &index.tests {
                ensure!(
                    input.len() <= 16384
                        && output.len() <= 16384
                        && seen.insert(input, output).is_none_or(|old| old == output),
                    "invalid or conflicting index examples"
                );
            }
        }
        Ok(())
    }

    /// Only validated identifiers and numeric offsets enter generated source.
    pub fn record_code(&self) -> String {
        if self.indexes.is_empty() && self.structures.is_empty() {
            return String::new();
        }
        let mut types = String::new();
        let mut arms = String::new();
        for ty in &self.structures {
            writeln!(types, "#[repr(C)]\nstruct Record_{} {{", ty.id).unwrap();
            for field in &ty.fields {
                writeln!(types, "    f_{field}: i64,").unwrap();
            }
            types += "}\n";
        }
        for index in &self.indexes {
            let ty = self
                .structures
                .iter()
                .find(|t| t.id == index.structure)
                .unwrap();
            let mut fields = String::new();
            for (i, field) in ty.fields.iter().enumerate() {
                writeln!(fields, "                f_{field}: values[{i}],").unwrap();
            }
            let mut projection = String::new();
            let mut keys = String::new();
            for (i, key) in index.keys.iter().enumerate() {
                writeln!(keys, "                record.f_{},", key.field).unwrap();
                if let Some(helper) = &key.helper {
                    writeln!(
                        projection,
                        "                check(scalar(\"{helper}\", raw[{i}], 0)?)?,"
                    )
                    .unwrap();
                } else {
                    writeln!(projection, "                raw[{i}],").unwrap();
                }
            }
            writeln!(
                arms,
                r#"        "{}" => Some(grouped::<Record_{}, {}>(
            input, {},
            |values| Record_{} {{
{fields}            }},
            |record| [
{keys}            ],
            |raw| Ok([
{projection}            ]),
            |record| record.f_{},
        )),"#,
                index.id,
                ty.id,
                index.keys.len(),
                ty.fields.len(),
                ty.id,
                index.value
            )
            .unwrap();
        }
        include_str!("store.rs.in")
            .replace("/* structures */", &types)
            .replace("/* indexes */", &arms)
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Plan {
    name: String,
    structure: String,
    fields: Vec<String>,
    index: String,
    value: String,
    keys: Vec<(String, String, String, i64, i64)>,
}

impl crate::Compiler {
    pub fn index_program(&self, docs: &Documents) -> Result<Program> {
        let prose = docs.values().cloned().collect::<Vec<_>>().join("\n");
        let plan: Plan =
            serde_json::from_str(&self.request(crate::INDEXES, serde_json::Value::String(prose))?)
                .context("invalid record index plan")?;
        let mut operations: Vec<crate::spec::Operation> = vec![];
        let mut keys = vec![];
        for (field, id, description, input, result) in plan.keys {
            let case = (input, 0, result, 0);
            if let Some(old) = operations.iter_mut().find(|op| op.id == id) {
                ensure!(
                    old.description == description,
                    "conflicting definitions for {id}"
                );
                if !old.tests.contains(&case) {
                    old.tests.push(case);
                }
            } else {
                let source = docs
                    .iter()
                    .find(|(_, doc)| doc.to_lowercase().contains(&id))
                    .context("helper name must occur in the specification")?
                    .0
                    .clone();
                operations.push(crate::spec::Operation {
                    id: id.clone(),
                    description,
                    source,
                    calls: vec![],
                    tests: vec![case],
                });
            }
            keys.push(Key {
                field,
                helper: Some(id),
            });
        }
        let mut tests = vec![];
        let mut source = None;
        for (path, text) in docs {
            let written = crate::arrays::examples(text);
            if !written.is_empty() {
                source.get_or_insert(path.clone());
                tests.extend(written);
            }
        }
        let index = Index {
            id: plan.index,
            structure: plan.structure.clone(),
            value: plan.value,
            keys,
            source: source.context(
                "include an index command stream and expected array together on one line",
            )?,
            tests,
        };
        Ok(Program {
            pointer: None,
            name: plan.name,
            structures: vec![Structure {
                id: plan.structure,
                fields: plan.fields,
            }],
            indexes: vec![index],
            operations,
            arrays: vec![],
            invariants: vec![],
            assumptions: vec![],
            conflicts: vec![],
        })
    }
}
