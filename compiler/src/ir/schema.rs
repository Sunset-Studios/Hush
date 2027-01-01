//! Nested fields have a canonical path order, independent of JSON key order.
//! A reference stores a one-based logical owner, never a physical GPU slot.
use super::*;
#[derive(Clone, Serialize, Deserialize)]
#[serde(transparent)]
pub struct Schema(BTreeMap<String, Field>);
#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Field {
    Leaf(Scalar),
    Reference {
        #[serde(rename = "ref")]
        target: String,
    },
    Nested(Schema),
}
#[derive(Default)]
pub struct Layout {
    pub fields: BTreeMap<String, Scalar>,
    pub refs: BTreeMap<String, String>,
}
impl Schema {
    pub fn flatten(&self) -> Result<Layout> {
        let mut result = Layout::default();
        self.collect("", 0, &mut result)?;
        Ok(result)
    }
    fn collect(&self, prefix: &str, depth: u32, out: &mut Layout) -> Result<()> {
        ensure!(
            depth < 5 && !self.0.is_empty(),
            "empty or excessively nested GPU record"
        );
        for (name, field) in &self.0 {
            ensure!(
                crate::spec::identifier(name),
                "invalid record member {name}"
            );
            let path = format!("{prefix}{name}");
            match field {
                Field::Leaf(ty) => {
                    out.fields.insert(path, *ty);
                }
                Field::Nested(nested) => nested.collect(&format!("{path}."), depth + 1, out)?,
                Field::Reference { target } => {
                    out.refs.insert(path.clone(), target.clone());
                    out.fields.insert(path, U32);
                }
            }
            ensure!(out.fields.len() <= 16, "too many record leaves");
        }
        Ok(())
    }
}
impl Layout {
    // Walk only paths requested by the program. Cycles in the schema
    // never cause unbounded expansion of the generated shader.
    pub(super) fn bind(
        &self,
        passes: &[Pass],
        slot: usize,
        stage: &mut Stage,
        env: &mut Env,
        code: &mut String,
        usage: &BTreeSet<String>,
    ) -> Result<BTreeMap<String, String>> {
        let mut refs = BTreeMap::new();
        env.insert("null".into(), (U32, "0xffffffffu".into()));
        let mut pending = vec![];
        for (j, key) in self.fields.keys().enumerate() {
            if let Some(target) = self.refs.get(key) {
                env.remove(key);
                pending.push((key.clone(), target.clone(), format!("f{j}"), 1));
            }
        }
        let mut index = 0;
        while let Some((path, target, id, depth)) = pending.pop() {
            index += 1;
            ensure!(depth <= 8 && index <= 128, "reference path budget exceeded");
            let peer = passes
                .iter()
                .position(|p| p.name() == target)
                .with_context(|| format!("unknown pool {target}"))?;
            let Pass::Records { fields, .. } = &passes[peer] else {
                anyhow::bail!("invalid pool {target}")
            };
            ensure!(
                peer < slot || matches!(passes[slot], Pass::Records { .. }),
                "solve requires published pool {target}"
            );
            let layout = fields.flatten()?;
            let stride = layout.fields.len() + 1;
            let offset = format!("((widths[{}]+1u)*{stride}u)", 12 + peer);
            let bank = if peer == slot {
                "previous".into()
            } else {
                stage.reads.insert(peer);
                format!("b{peer}")
            };
            let handles = format!("refHandles{index}");
            let row = format!("refSlot{index}");
            writeln!(
                code,
                "device const uint *{handles}={bank}+{offset};
                uint {row}=({id})?{handles}[({id})-1u]:0u;"
            )?;
            if depth == 1 {
                // Forward and self links are fixed up when the target's
                // allocation completes, even for simultaneous creation.
                refs.insert(
                    path.clone(),
                    if peer >= slot { String::new() } else { handles },
                );
            }
            env.insert(format!("{path}.valid"), (Bool, format!("({row}!=0)")));
            env.insert(
                format!("{path}.id"),
                (U32, format!("({row}?({id})-1u:0xffffffffu)")),
            );
            for (k, (key, ty)) in layout.fields.iter().enumerate() {
                let next = format!("{path}.{key}");
                ensure!(!env.contains_key(&next), "reserved reference path {next}");
                let word = format!("{bank}[{row}*{stride}u+{}u]", k + 1);
                if let Some(target) = layout.refs.get(key) {
                    if usage.contains(&next) {
                        pending.push((next, target.clone(), word, depth + 1));
                    }
                } else {
                    env.insert(next, (*ty, ty.load(word)));
                }
            }
        }
        Ok(refs)
    }
}

// A separate dispatch sees a complete handle table. Each lane owns the
// incoming fields of one logical owner, including in self-referential pools.
pub(super) fn fixups(passes: &[Pass], slot: usize, stage: &mut Stage) -> Result<String> {
    let mut code = String::new();
    for (i, p) in passes[..=slot].iter().enumerate() {
        let Pass::Records { fields, .. } = p else {
            continue;
        };
        let layout = fields.flatten()?;
        let stride = layout.fields.len() + 1;
        let end = format!("((widths[{}]+1u)*{stride}u)", 12 + i);
        for (j, key) in layout.fields.keys().enumerate() {
            if layout.refs.get(key) != Some(&stage.name) {
                continue;
            }
            if i != slot {
                stage.reads.insert(i);
            }
            writeln!(
                code,
                "{{uint h=b{i}[{end}+i]; if(h){{device uint *link=b{i}+h*{stride}u+{}u;if(*link && !handles[*link-1u])*link=0u;}}}}",
                j + 1
            )?;
        }
    }
    if !code.is_empty() {
        stage.dispatches.push(stage.threads);
        code = format!("if(phase==3){{{code}return;}}");
    }
    Ok(code)
}
