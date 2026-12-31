// Resolved object reads. A target is a bounded range in the stable row
// order. Dynamic indices are local to that range and never native pointers.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Index {
    Constant(usize),
    Current,
    Field(usize),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub struct ObjectRead {
    pub start: usize,
    pub count: usize,
    pub index: Index,
    pub field: usize,
}

impl ObjectRead {
    pub fn resolve(self, row: &[f64], i: usize) -> Result<usize, &'static str> {
        let id = match self.index {
            Index::Constant(n) => n,
            Index::Current => i,
            Index::Field(slot) => {
                let v = row[slot];
                if v.fract() != 0. || v < 0. || v >= self.count as f64 {
                    return Err("invalid object reference index");
                }
                v as usize
            }
        };
        if id >= self.count {
            return Err("object reference out of bounds");
        }
        Ok(self.start + id)
    }
}

pub struct Layout {
    pub ids: std::collections::BTreeMap<String, usize>,
    pub start: usize,
    pub count: usize,
    pub fields: std::collections::BTreeMap<String, usize>,
}

impl Layout {
    pub fn read(
        &self,
        index: Index,
        field: &str,
        source_count: usize,
    ) -> Result<ObjectRead, String> {
        let read = ObjectRead {
            start: self.start,
            count: self.count,
            index,
            field: *self
                .fields
                .get(field)
                .ok_or_else(|| format!("unknown target field {field}"))?,
        };
        if !matches!(index, Index::Field(_)) {
            read.resolve(&[], source_count - 1)?;
        }
        Ok(read)
    }
}

/// A collection owns its row identities. A nonempty column target means the
/// stored number is a local index that must travel as the target's identity.
pub struct Migration<'a> {
    pub name: &'a str,
    pub ids: &'a [&'a str],
    pub columns: &'a [(usize, &'a str)],
}

pub fn check_ids(ids: &[String], count: usize) -> Result<(), String> {
    if ids.is_empty() {
        return Ok(());
    }
    if ids.len() != count {
        return Err(format!("expected {count} object IDs"));
    }
    let mut seen = std::collections::BTreeSet::new();
    for id in ids {
        if id.len() > 32
            || !id.starts_with(|c: char| c.is_ascii_alphabetic())
            || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            || !seen.insert(id)
        {
            return Err(format!("invalid or duplicate object ID {id}"));
        }
    }
    Ok(())
}
