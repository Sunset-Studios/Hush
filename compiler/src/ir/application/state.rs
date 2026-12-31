//! Model-defined singleton records shared by all event functions. Only scalar
//! values cross the host boundary. References live for exactly one dispatch.
use super::*;
use std::collections::BTreeSet;

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Record {
    name: String,
    fields: Vec<Field>,
}

#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Field {
    name: String,
    kind: Kind,
    initial: f64,
    #[serde(default)]
    access: Access,
}

#[derive(Default, Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
enum Access {
    #[default]
    Mutable,
    Constant,
}

#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Kind {
    Int,
    Real,
    Bool,
}

impl Kind {
    fn native(self) -> &'static str {
        match self {
            Self::Real => "double",
            Self::Int | Self::Bool => "int",
        }
    }
    fn valid(self, n: f64) -> bool {
        n.is_finite()
            && match self {
                Self::Int => n.fract() == 0. && n.abs() < 9007199254740992.,
                Self::Bool => n == 0. || n == 1.,
                Self::Real => true,
            }
    }
}

#[derive(Default)]
pub(crate) struct Layout<'a> {
    records: &'a [Record],
    slots: Vec<(String, &'a Field)>,
}

impl<'a> Layout<'a> {
    pub(super) fn len(&self) -> usize {
        self.slots.len()
    }
    pub fn new(records: &'a [Record]) -> Result<Self> {
        ensure!(records.len() <= 8, "too many state records");
        let mut names = BTreeSet::new();
        let mut slots = vec![];
        for record in records {
            ensure!(
                crate::identifier(&record.name)
                    && !matches!(record.name.as_str(), "first" | "last")
                    && record.name.len() <= 32
                    && names.insert(&record.name),
                "invalid or duplicate record {}",
                record.name
            );
            ensure!(
                (1..=8).contains(&record.fields.len()),
                "expected 1–8 fields"
            );
            let mut fields = BTreeSet::new();
            for f in &record.fields {
                ensure!(
                    crate::identifier(&f.name) && fields.insert(&f.name),
                    "invalid or duplicate field {}",
                    f.name
                );
                ensure!(
                    f.kind.valid(f.initial),
                    "invalid initial value for {}.{}",
                    record.name,
                    f.name
                );
                slots.push((format!("{}.{}", record.name, f.name), f));
            }
        }
        Ok(Self { records, slots })
    }

    pub(super) fn member(&self, path: &str) -> Result<Scalar> {
        let (_, f) = self
            .slots
            .iter()
            .find(|(p, _)| p == path)
            .with_context(|| format!("unknown state field {path}"))?;
        Ok(Scalar::member(f.kind, path))
    }

    pub(crate) fn paths(&self) -> impl Iterator<Item = &str> {
        self.slots.iter().map(|(path, _)| path.as_str())
    }

    pub(crate) fn writable(&self) -> impl Iterator<Item = &str> {
        self.slots
            .iter()
            .filter(|(_, f)| f.access == Access::Mutable)
            .map(|(path, _)| path.as_str())
    }

    pub(super) fn check_writes(&self, writes: &BTreeSet<&str>) -> Result<()> {
        for (path, field) in &self.slots {
            let written = writes.contains(path.as_str());
            match field.access {
                Access::Mutable => ensure!(
                    written,
                    "missing update for {path}. Keep the existing actions and add a separate action with call set.{path} and the new value expression in the appropriate rule"
                ),
                Access::Constant => ensure!(!written, "cannot modify constant {path}"),
            }
        }
        Ok(())
    }

    pub(super) fn read(&self, name: &str) -> Result<Scalar> {
        if name.contains('.') {
            return self.member(name);
        }
        let mut candidates = self.slots.iter().filter(|(_, f)| f.name == name);
        let (path, _) = candidates
            .next()
            .with_context(|| format!("unknown state field {name}"))?;
        ensure!(
            candidates.next().is_none(),
            "ambiguous field {name}, qualify with its record name"
        );
        self.member(path)
    }

    pub(super) fn store(&self, path: &str, value: Scalar) -> Result<Operation> {
        let dst = self.member(path)?;
        let valid = match dst.kind {
            Kind::Real => true,
            Kind::Int => value.kind == Kind::Int,
            Kind::Bool => value.kind == Kind::Bool || value.boolean_literal(),
        };
        ensure!(
            valid,
            "expected {:?} for {path}, got {:?}",
            dst.kind,
            value.kind
        );
        Ok(Operation::Store(dst, value))
    }

    pub fn reset(&self) -> String {
        self.slots
            .iter()
            .map(|(path, f)| {
                let n = if f.kind == Kind::Real {
                    format!("{:?}", f.initial)
                } else {
                    (f.initial as i64).to_string()
                };
                format!("state->{}={n};", path.replace('.', "->"))
            })
            .collect()
    }

    pub fn define(&self, source: &mut pointers::Source, events: &[&str]) {
        let mut root = String::from("struct AppState {");
        let mut code = String::from("int dispatch_events(){AppState *state=alloc(AppState);");
        for r in self.records {
            let name = format!("Record_{}", r.name);
            let mut def = format!("struct {name} {{");
            for field in &r.fields {
                def += &format!("{} {};", field.kind.native(), field.name);
            }
            source.definitions.insert(name.clone(), def + "};");
            root += &format!("{name} *{};", r.name);
            code += &format!("state->{}=alloc({name});", r.name);
        }
        source.definitions.insert("AppState".into(), root + "};");
        let mut output = String::new();
        for (i, (path, f)) in self.slots.iter().enumerate() {
            let field = path.replace('.', "->");
            let cast = if f.kind == Kind::Real {
                ""
            } else {
                "hc_integer"
            };
            code += &format!("state->{field}={cast}(input[{}]);", 7 + i);
            output += &format!("hc_word(state->{field});");
        }
        code += "int result=hc_integer(input[2]);";
        for (i, event) in events.iter().enumerate() {
            code += &format!(
                "if(input[0]==-{}){{result=app_{event}(result,input[4],state);}}",
                i + 1
            );
        }
        source
            .definitions
            .insert("dispatch_events".into(), code + &output + "return result;}");
        let run = source.definitions.get_mut("run").unwrap();
        run.insert_str(
            run.find('{').unwrap() + 1,
            "if(input[0]<0 && input[0]>-100){return dispatch_events();}",
        );
    }

    pub fn runtime(&self) -> String {
        let keys = self.slots.iter().map(|(k, _)| k).collect::<Vec<_>>();
        let initial = self
            .slots
            .iter()
            .map(|(_, f)| f.initial)
            .collect::<Vec<_>>();
        let kinds = self
            .slots
            .iter()
            .map(|(_, f)| format!("{:?}", f.kind))
            .collect::<Vec<_>>();
        // The pointer backend uses one uniform stride for every record.
        let stride = self
            .records
            .iter()
            .map(|r| r.fields.len())
            .fold(self.records.len(), usize::max);
        let arena = stride * (1 + self.records.len());
        format!(
            "const S:usize={};const ARENA:usize={arena};const KEYS:[&str;S]={keys:?};const INITIAL:[f64;S]={initial:?};const KINDS:[&str;S]={kinds:?};",
            keys.len()
        )
    }
}
