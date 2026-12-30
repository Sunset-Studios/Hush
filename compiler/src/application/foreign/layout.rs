//! Resolve symbolic selections against the public header. Native C measures the
//! actual ABI, including padding. The planner supplies no addresses or offsets.
use super::{
    abi::{ident, split_name},
    *,
};
use crate::ir::foreign::*;

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "lowercase")]
pub(super) enum Selection {
    Read(String),
    Write(String),
}

pub(super) type Records = BTreeMap<String, String>;

/// Keep complete, flat public typedef records. Treat opaque and unsupported
/// definitions as handles, without attempting to infer a hidden representation.
pub(super) fn records(text: &str) -> Records {
    let mut records = Records::new();
    let mut tags = BTreeMap::new();
    let mut aliases = vec![];
    let mut start = 0;
    let mut depth = 0usize;
    for (i, c) in text.char_indices() {
        match c {
            '{' => depth += 1,
            '}' => depth = depth.saturating_sub(1),
            ';' if depth == 0 => {
                let decl = text[start..i].trim();
                start = i + 1;
                let Some((prefix, body)) = decl.split_once('{') else {
                    if let ["typedef", "struct", tag, name] =
                        decl.split_whitespace().collect::<Vec<_>>().as_slice()
                        && ident(tag)
                        && ident(name)
                    {
                        aliases.push((*tag, *name));
                    }
                    continue;
                };
                let Some((body, alias)) = body.split_once('}') else {
                    continue;
                };
                let words = prefix.split_whitespace().collect::<Vec<_>>();
                if let ["struct", tag] = words.as_slice()
                    && ident(tag)
                    && alias.trim().is_empty()
                    && !body.contains('{')
                {
                    tags.insert(*tag, body);
                }
                if matches!(
                    words.as_slice(),
                    ["typedef", "struct"] | ["typedef", "struct", _]
                ) && ident(alias.trim())
                    && !body.contains('{')
                {
                    records.insert(alias.trim().to_string(), body.to_string());
                }
            }
            _ => (),
        }
    }
    for (tag, name) in aliases {
        if let Some(body) = tags.get(tag) {
            records.insert(name.to_string(), body.to_string());
        }
    }
    records
}

pub(super) struct Field {
    pub(super) name: String,
    pub(super) ty: String,
    pub(super) array: bool,
}

pub(super) fn fields(records: &Records, record: &str) -> Result<Vec<Field>> {
    let body = records
        .get(record)
        .with_context(|| format!("missing public layout for {record}"))?;
    body.split(';')
        .map(str::trim)
        .filter(|d| !d.is_empty())
        .map(|decl| {
            ensure!(
                !decl.contains([',', ':', '(', ')']),
                "unsupported field declaration in {record}"
            );
            let base = if let Some((base, dim)) = decl.split_once('[') {
                ensure!(
                    dim.ends_with(']') && !dim.contains('[') && !base.contains('*'),
                    "expected one inline dimension"
                );
                base.trim()
            } else {
                decl
            };
            let (ty, name) = split_name(base).context("unsupported record field")?;
            Ok(Field {
                name,
                ty,
                array: base != decl,
            })
        })
        .collect()
}

fn find<'a>(fields: &'a [Field], name: &str) -> Result<&'a Field> {
    fields
        .iter()
        .find(|f| f.name == name)
        .with_context(|| format!("unknown public field {name}"))
}

fn count_for<'a>(fields: &'a [Field], field: &Field) -> Result<&'a str> {
    let unique = fields.iter().filter(|f| f.ty.ends_with('*')).count() == 1;
    let mut counts = fields.iter().filter(|f| {
        let name = f
            .name
            .strip_prefix(&field.name)
            .and_then(|n| n.strip_prefix('_'))
            .or_else(|| unique.then_some(f.name.as_str()));
        !f.array && f.ty == "size_t" && matches!(name, Some("len" | "length" | "count"))
    });
    let count = counts
        .next()
        .context("pointer field needs an unambiguous size_t element count")?;
    ensure!(counts.next().is_none(), "ambiguous element count");
    Ok(&count.name)
}

pub(super) fn paths(records: &Records, record: &str) -> Vec<String> {
    let Ok(root) = fields(records, record) else {
        return vec![];
    };
    let mut paths = vec![];
    for field in &root {
        if field.ty.ends_with('*') && count_for(&root, field).is_err() {
            continue;
        }
        let ty = field.ty.trim_start_matches("const ").trim_end_matches('*');
        if let Ok(members) = fields(records, ty) {
            for member in members {
                if !member.array && !member.ty.contains('*') {
                    paths.push(format!("{}.{}", field.name, member.name));
                }
            }
        } else if !records.contains_key(ty) {
            paths.push(field.name.clone());
        }
    }
    paths
}

impl Selection {
    pub(super) fn measure(&self, header: &Path, records: &Records, record: &str) -> Result<Layout> {
        let path = match self {
            Self::Read(p) | Self::Write(p) => p,
        };
        let (name, member) = path
            .split_once('.')
            .map_or((path.as_str(), None), |(a, b)| (a, Some(b)));
        let root = fields(records, record)?;
        let field = find(&root, name)?;
        let pointer = field.ty.ends_with('*');
        let count = if pointer {
            Some(count_for(&root, field)?)
        } else {
            None
        };
        let mut read_only = field.ty.starts_with("const ");
        let element = field.ty.trim_start_matches("const ").trim_end_matches('*');
        ensure!(
            ident(element) || element == "unsigned int" || element == "unsigned char",
            "unsupported element type"
        );
        let mut expr = format!("(({record}*)0)->{name}");
        let count_offset = count.map_or("0".into(), |n| format!("offsetof({record},{n})"));
        let length = if field.array {
            format!("sizeof({expr})/sizeof({expr}[0])")
        } else {
            "0".into()
        };
        if field.array || pointer {
            expr += "[0]";
        }
        let stride = format!("sizeof({expr})");
        let mut member_offset = "0".to_string();
        if let Some(m) = member {
            let inner = fields(records, element)?;
            let target = find(&inner, m)?;
            ensure!(
                !target.array && !target.ty.contains('*'),
                "expected a scalar member"
            );
            read_only |= target.ty.starts_with("const ");
            member_offset = format!("offsetof({element},{m})");
            expr += &format!(".{m}");
        } else if matches!(self, Self::Write(_)) && root.iter().any(|f| f.ty.ends_with('*')) {
            ensure!(
                !matches!(name, "len" | "length" | "count")
                    && !["_len", "_length", "_count"]
                        .iter()
                        .any(|s| name.ends_with(s)),
                "cannot mutate a buffer extent"
            );
        }
        ensure!(
            !read_only || matches!(self, Self::Read(_)),
            "write to const storage"
        );
        let program = format!(
            r#"
#include <stddef.h>
#include <stdio.h>
int main(void) {{
    printf("%zu %zu %zu %zu %zu %zu %zu %s",
        sizeof({record}),_Alignof({record}),offsetof({record},{name}),
        (size_t)({count_offset}),(size_t)({length}),{stride},(size_t)({member_offset}),
        _Generic(({expr}), unsigned char:"u8", int:"i32", unsigned int:"u32",
            size_t:"size", float:"float",double:"double",default:"unsupported"));
}}
"#
        );
        let temp = tempfile::tempdir()?;
        let source = temp.path().join("layout.c");
        let binary = temp.path().join("layout");
        fs::write(&source, program)?;
        native::command(
            Command::new("cc")
                .args(["-std=c11", "-include"])
                .arg(header)
                .arg(&source)
                .arg("-o")
                .arg(&binary),
        )?;
        let text = native::command(&mut Command::new(binary))?;
        let mut words = text.split_whitespace();
        let mut number =
            || -> Result<usize> { Ok(words.next().context("missing ABI measurement")?.parse()?) };
        let size = number()?;
        let alignment = number()?;
        let offset = number()?;
        let count_offset = number()?;
        let length = number()?;
        let stride = number()?;
        let member_offset = number()?;
        let scalar = match words.next() {
            Some("u8") => Scalar::U8,
            Some("i32") => Scalar::I32,
            Some("u32") => Scalar::U32,
            Some("size") => Scalar::Size,
            Some("float") => Scalar::F32,
            Some("double") => Scalar::F64,
            _ => anyhow::bail!("unsupported scalar field {path}"),
        };
        let extent = if let Some(field) = count {
            Extent::Counted {
                field: field.into(),
                offset: count_offset,
            }
        } else if field.array {
            ensure!(length > 0, "empty inline array");
            Extent::Inline(length)
        } else {
            Extent::Single
        };
        Ok(Layout {
            record: record.into(),
            field: name.into(),
            size,
            alignment,
            offset,
            extent,
            stride,
            member: member.map(String::from),
            member_offset,
            scalar,
            read_only,
        })
    }

    pub(super) fn bind(&self, scope: &mut Scope, owner: usize, layout: Layout) -> Result<Memory> {
        let index = if layout.extent == Extent::Single {
            None
        } else {
            scope.inputs.push(Type::Number(Scalar::Size));
            Some(scope.inputs.len() - 1)
        };
        let access = if matches!(self, Self::Write(_)) {
            scope.inputs.push(Type::Number(layout.scalar));
            Access::Store {
                input: scope.inputs.len() - 1,
            }
        } else {
            Access::Load
        };
        ensure!(
            scope.inputs.len() <= 8 && scope.inputs.iter().all(|t| matches!(t, Type::Number(_))),
            "memory operations require at most eight numeric inputs"
        );
        Ok(Memory {
            owner,
            layout,
            index,
            access,
        })
    }
}

impl Memory {
    pub(super) fn emit(&self, output: usize) -> String {
        let l = &self.layout;
        let mut field = format!("v{}->{}", self.owner, l.field);
        let mut code = format!(
            "_Static_assert(sizeof({0})=={1} && _Alignof({0})=={2} && offsetof({0},{3})=={4}, \"record layout changed\");\n",
            l.record, l.size, l.alignment, l.field, l.offset
        );
        if let Some(i) = self.index {
            match &l.extent {
                Extent::Inline(n) => code += &format!("if(input{i}>={n}) goto done;\n"),
                Extent::Counted { field: count, .. } => {
                    code += &format!(
                        "if(!{field} || input{i}>=v{}->{count} || v{}->{count} > PTRDIFF_MAX / {}) goto done;\n",
                        self.owner, self.owner, l.stride
                    )
                }
                Extent::Single => unreachable!(),
            }
            code += &format!(
                "_Static_assert(sizeof({field}[0])=={}, \"stride changed\");\n",
                l.stride
            );
            field += &format!("[input{i}]");
        }
        if let Some(member) = &l.member {
            field += &format!(".{member}");
        }
        if let Access::Store { input } = self.access {
            code += &format!("{field}=input{input};\n");
        }
        if self.owner != output {
            return code;
        }
        if l.scalar == Scalar::Size {
            code += &format!("if({field}>9007199254740991ULL) goto done;\n");
        }
        code += &format!("result=(double){field};\n");
        code
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use Selection::*;

    #[test]
    fn reject_unbounded_ambiguous_and_readonly_views() {
        let types = records(
            "typedef struct { double *data; } Missing;
            typedef struct { size_t count; size_t length; double *data; } Ambiguous;
            typedef struct { size_t count; const float *data; } View;
            typedef struct { size_t count; float *data; float *other; } Multiple;",
        );
        for (record, selection) in [
            ("Missing", Read("data".into())),
            ("Ambiguous", Read("data".into())),
            ("Multiple", Read("data".into())),
            ("View", Write("data".into())),
            ("View", Write("count".into())),
            ("View", Read("data[0]".into())),
            ("View", Read("data;exit(0)".into())),
            ("View", Read("unknown".into())),
        ] {
            let err = selection
                .measure(Path::new("unused"), &types, record)
                .unwrap_err();
            assert!(
                err.to_string().contains("field")
                    || err.to_string().contains("count")
                    || err.to_string().contains("const")
                    || err.to_string().contains("extent"),
                "{err}"
            );
        }
    }

    #[test]
    fn packed_abi_and_fixed_byte_storage() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("layout.h");
        let text = "typedef struct Data Data;
            struct Data { unsigned char tag; double weight; unsigned char bytes[5]; };";
        fs::write(
            &path,
            format!("#pragma pack(push,1)\n{text}\n#pragma pack(pop)\n"),
        )?;
        let types = records(text);
        let weight = Read("weight".into()).measure(&path, &types, "Data")?;
        assert_eq!((weight.alignment, weight.offset, weight.size), (1, 1, 14));
        assert_eq!(weight.extent, Extent::Single);
        let bytes = Write("bytes".into()).measure(&path, &types, "Data")?;
        assert_eq!(bytes.extent, Extent::Inline(5));
        assert_eq!(bytes.scalar, Scalar::U8);
        assert_eq!(bytes.offset, 9);
        Ok(())
    }
}
