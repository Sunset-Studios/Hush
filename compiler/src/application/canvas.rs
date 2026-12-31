//! Lower validated callbacks to typed numeric functions. The Rust
//! runtime receives only descriptors, never expressions or executable text.
use super::*;
use crate::ir::collection::{Index, ObjectRead};
use std::collections::BTreeMap;
use std::collections::BTreeSet;

pub(super) type Assignments = BTreeMap<String, Expr>;
const CONTEXT: [&str; 4] = ["i", "tick", "dt", "value"];

#[derive(Serialize, Deserialize)]
#[serde(untagged)]
pub(super) enum Expr {
    Uniform([f64; 2]),
    Text(String),
    Number(Number),
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Rect {
    x: Expr,
    y: Expr,
    w: Expr,
    h: Expr,
    color: String,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Circle {
    pub(super) x: String,
    pub(super) y: String,
    pub(super) radius: f64,
    pub(super) color: String,
}

#[derive(Serialize, Deserialize)]
pub struct Plan {
    #[serde(skip)]
    pub(super) imports: std::collections::BTreeSet<String>,
    pub(super) width: usize,
    pub(super) height: usize,
    pub(super) background: String,
    #[serde(flatten)]
    pub(super) layout: Layout,
}

#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub(super) enum Layout {
    Single(Collection),
    Named {
        collections: BTreeMap<String, Collection>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        physics: Option<crate::ir::physics::Scene>,
    },
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Collection {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) ids: Vec<String>,
    pub(super) count: usize,
    pub(super) init: Assignments,
    pub(super) update: Assignments,
    pub(super) actions: BTreeMap<String, Assignments>,
    pub(super) draw: Vec<Rect>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(super) circles: Vec<Circle>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(super) space: Option<spatial::Space>,
}

pub(super) fn color(s: &str) -> Result<[u8; 3]> {
    let s = s.strip_prefix('#').unwrap_or(s);
    ensure!(
        s.len() == 6 && s.bytes().all(|b| b.is_ascii_hexdigit()),
        "expected six RGB hex digits"
    );
    let [_, r, g, b] = u32::from_str_radix(s, 16)?.to_be_bytes();
    Ok([r, g, b])
}

pub(super) fn identifier(s: &str) -> bool {
    s.len() <= 32
        && s.starts_with(|c: char| c.is_ascii_alphabetic())
        && s.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
}

#[derive(Default)]
pub(super) struct Kernels {
    imports: std::collections::BTreeSet<String>,
    fields: Vec<String>,
    local: BTreeSet<String>,
    pub(super) collections: BTreeMap<String, crate::ir::collection::Layout>,
    count: usize,
    reads: Vec<ObjectRead>,
    code: Vec<String>,
}

impl Kernels {
    fn object_read(&mut self, name: &str, selector: &str, field: &str) -> Result<usize> {
        let target = self
            .collections
            .get(name)
            .with_context(|| format!("unknown collection {name}"))?;
        let index = if selector == "i" {
            Index::Current
        } else if let Ok(n) = selector.parse::<usize>() {
            Index::Constant(n)
        } else if self.local.contains(selector) {
            Index::Field(self.slot(selector)?)
        } else {
            Index::Constant(
                *target
                    .ids
                    .get(selector)
                    .with_context(|| format!("unknown local index or object ID {selector}"))?,
            )
        };
        let read = target
            .read(index, field, self.count)
            .map_err(anyhow::Error::msg)?;
        let slot = if let Some(slot) = self.reads.iter().position(|r| *r == read) {
            slot
        } else {
            ensure!(self.reads.len() < 16, "too many object reads");
            self.reads.push(read);
            self.reads.len() - 1
        };
        Ok(1 + CONTEXT.len() + self.fields.len() + slot)
    }

    fn compile(&mut self, expr: &Expr, initial: bool) -> Result<String> {
        let text = match expr {
            Expr::Uniform([lo, hi]) => {
                ensure!(
                    initial && lo <= hi && (hi - lo).is_finite(),
                    "invalid uniform initializer"
                );
                return Ok(format!("Op::Uniform({lo:?},{hi:?})"));
            }
            Expr::Text(s) => s.clone(),
            Expr::Number(n) => n.to_string(),
        };
        ensure!(
            text.len() <= 200 && !text.contains("//") && !text.contains('`'),
            "invalid callback"
        );
        let text = text.trim();
        let text = text
            .strip_prefix('[')
            .and_then(|s| s.strip_suffix(']'))
            .unwrap_or(text);
        if let Ok(n) = text.parse::<f64>() {
            ensure!(n.is_finite(), "nonfinite literal");
            return Ok(format!("Op::Literal({n:?})"));
        }
        let code = if text.contains('[') {
            let mut terms = vec![];
            let mut depth = 0usize;
            let mut tokens = pointers::lex(text)?.into_iter().peekable();
            while let Some(token) = tokens.next() {
                match token.as_str() {
                    "(" => depth += 1,
                    ")" => depth = depth.saturating_sub(1),
                    "," if depth == 0 => anyhow::bail!(
                        "expected one scalar formula per item, got a list: {text}. Use the variable i for the zero-based index"
                    ),
                    _ => (),
                }
                if tokens.peek().is_some_and(|t| t == "[") {
                    ensure!(!initial, "initializers may only read i");
                    let parts = tokens.by_ref().take(5).collect::<Vec<_>>();
                    ensure!(
                        parts.len() == 5 && parts[2] == "]" && parts[3] == ".",
                        "expected collection[index].field"
                    );
                    let slot = self.object_read(&token, &parts[1], &parts[4])?;
                    terms.push(format!("input[{slot}]"));
                    continue;
                }
                if self.imports.contains(&token) && tokens.peek().is_some_and(|t| t == "(") {
                    terms.push(format!("hc_external_{token}"));
                    continue;
                }
                let slot = CONTEXT.iter().position(|s| *s == token).or_else(|| {
                    self.fields
                        .iter()
                        .position(|s| s == &token && self.local.contains(s))
                        .map(|n| n + CONTEXT.len())
                });
                if let Some(n) = slot {
                    ensure!(!initial || n == 0, "initializers may only read i");
                    terms.push(format!("input[{}]", n + 1));
                } else if let Ok(n) = token.parse::<f64>() {
                    ensure!(n.is_finite(), "nonfinite literal");
                    terms.push(format!("{n:?}"));
                } else {
                    ensure!(
                        matches!(
                            token.as_str(),
                            "+" | "-" | "*" | "/" | "(" | ")" | "," | "min" | "max" | "sqrt"
                        ),
                        "unknown callback token {token}"
                    );
                    terms.push(token);
                }
            }
            ensure!(!terms.is_empty(), "empty callback");
            terms.join(" ")
        } else {
            use crate::ir::application::{Scalar, expression};
            expression(text, true, &self.imports, |name| {
                let slot = CONTEXT
                    .iter()
                    .position(|s| *s == name)
                    .or_else(|| {
                        self.fields
                            .iter()
                            .position(|s| s == name && self.local.contains(s))
                            .map(|n| n + CONTEXT.len())
                    })
                    .with_context(|| format!("unknown callback operand {name}"))?;
                ensure!(!initial || slot == 0, "initializers may only read i");
                Ok(Scalar::input(slot + 1))
            })?
            .to_string()
        };
        Ok(format!("Op::Call({})", self.intern(code)?))
    }

    pub(super) fn slot(&self, name: &str) -> Result<usize> {
        self.fields
            .iter()
            .position(|s| s == name)
            .with_context(|| format!("unknown field {name}"))
    }

    pub(super) fn intern(&mut self, code: String) -> Result<usize> {
        let index = if let Some(slot) = self.code.iter().position(|s| s == &code) {
            slot + 1
        } else {
            ensure!(self.code.len() < 64, "too many distinct callbacks");
            self.code.push(code);
            self.code.len()
        };
        Ok(index)
    }

    fn assignments(&mut self, map: &Assignments, initial: bool) -> Result<String> {
        ensure!(
            map.keys().all(|k| self.local.contains(k)),
            "assignment to undeclared field"
        );
        let mut ops = vec![];
        for field in self.fields.clone() {
            ops.push(match map.get(&field) {
                Some(expr) => self.compile(expr, initial)?,
                None => "Op::Keep".into(),
            });
        }
        Ok(format!("[{}]", ops.join(",")))
    }
}

fn valid_field(name: &str) -> bool {
    identifier(name) && !CONTEXT.contains(&name) && !matches!(name, "min" | "max" | "sqrt")
}

impl Collection {
    fn lower(
        &self,
        k: &mut Kernels,
        start: usize,
        name: &str,
        ids: &[String],
        persist: bool,
    ) -> Result<String> {
        let mut circles = vec![];
        for c in &self.circles {
            ensure!((0.5..=64.).contains(&c.radius), "invalid circle radius");
            circles.push(format!(
                "({},{},{},{:?})",
                k.slot(&c.x)?,
                k.slot(&c.y)?,
                c.radius as usize,
                color(&c.color)?
            ));
        }
        let init = k.assignments(&self.init, true)?;
        let update = k.assignments(&self.update, false)?;
        let indexed = self.update.values().any(|e| match e {
            Expr::Text(text) => text
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|v| v == "i"),
            _ => false,
        });
        let mut actions = vec![];
        for (name, assign) in &self.actions {
            ensure!(
                identifier(name) && !matches!(name.as_str(), "pause" | "quit" | "reset" | "reload"),
                "invalid or reserved command {name}"
            );
            actions.push(format!("({name:?},{})", k.assignments(assign, false)?));
        }
        let mut shapes = vec![];
        for rect in &self.draw {
            let geometry = [&rect.x, &rect.y, &rect.w, &rect.h]
                .into_iter()
                .map(|e| k.compile(e, false))
                .collect::<Result<Vec<_>>>()?;
            shapes.push(format!(
                "([{}],{:?})",
                geometry.join(","),
                color(&rect.color)?
            ));
        }

        let mut targets = BTreeMap::new();
        for read in &k.reads {
            if let Index::Field(slot) = read.index {
                let target = k
                    .collections
                    .iter()
                    .find(|(_, layout)| layout.start == read.start)
                    .context("missing reference target")?
                    .0;
                ensure!(
                    targets
                        .insert(slot, target.as_str())
                        .is_none_or(|old| old == target),
                    "ambiguous reference field {}",
                    k.fields[slot]
                );
            }
        }
        let columns = self
            .init
            .keys()
            .filter(|_| persist)
            .map(|field| {
                let slot = k.slot(field)?;
                Ok((slot, targets.get(&slot).copied().unwrap_or("")))
            })
            .collect::<Result<Vec<_>>>()?;
        let keys = ids.iter().map(String::as_str).collect::<Vec<_>>();
        let migration = crate::ir::collection::Migration {
            name,
            ids: &keys,
            columns: &columns,
        };
        let refs = k
            .reads
            .iter()
            .map(|r| {
                let ObjectRead {
                    start,
                    count,
                    index,
                    field,
                } = r;
                let index = match index {
                    Index::Constant(n) => format!("Constant({n})"),
                    Index::Current => "Current".into(),
                    Index::Field(n) => format!("Field({n})"),
                };
                format!(
                    "ObjectRead{{start:{start},count:{count},index:Index::{index},field:{field}}}"
                )
            })
            .collect::<Vec<_>>()
            .join(",");
        Ok(format!(
            "Group{{migration:Migration{{name:{:?},ids:&{:?},columns:&{:?}}},start:{start},count:{},init:{init},update:{update},actions:&[{}],shapes:&[{}],circles:&[{}],reads:&[{refs}],indexed:{indexed}}}",
            migration.name,
            migration.ids,
            migration.columns,
            self.count,
            actions.join(","),
            shapes.join(","),
            circles.join(",")
        ))
    }
}

impl Plan {
    pub(super) fn decode(reply: &str) -> Result<Self> {
        let mut value = structured::decode::<Value>(reply)?;
        if value.get("collections").is_some() && value.get("ids").is_some() {
            let ids = value.as_object_mut().unwrap().remove("ids").unwrap();
            for (name, keys) in ids.as_object().context("expected IDs by collection name")? {
                let group = value["collections"]
                    .get_mut(name)
                    .and_then(Value::as_object_mut)
                    .with_context(|| format!("IDs for unknown collection {name}"))?;
                ensure!(
                    group.insert("ids".into(), keys.clone()).is_none(),
                    "duplicate IDs for {name}"
                );
            }
        }
        Ok(serde_json::from_value(value)?)
    }
    pub(super) fn identities(&self) -> BTreeMap<String, Vec<String>> {
        self.groups()
            .into_iter()
            .filter(|(_, c)| !c.ids.is_empty())
            .map(|(name, c)| {
                (
                    if name.is_empty() {
                        "items".into()
                    } else {
                        name.into()
                    },
                    c.ids.clone(),
                )
            })
            .collect()
    }

    pub(super) fn complete_ids(
        &mut self,
        compiler: &Compiler,
        brief: &str,
        prior: &BTreeMap<String, Vec<String>>,
    ) -> Result<()> {
        use serde_json::json;
        let asked = brief
            .split(|c: char| !c.is_ascii_alphanumeric())
            .any(|word| {
                word.eq_ignore_ascii_case("ids") || word.eq_ignore_ascii_case("identities")
            });
        let missing = self
            .groups()
            .into_iter()
            .filter_map(|(name, c)| {
                let name = if name.is_empty() { "items" } else { name };
                (c.ids.is_empty() && (asked || prior.contains_key(name)))
                    .then_some((name.to_string(), c.count))
            })
            .collect::<BTreeMap<_, _>>();
        if missing.is_empty() {
            return Ok(());
        }
        let mut properties = BTreeMap::new();
        for (name, &count) in &missing {
            ensure!((1..=250000).contains(&count), "invalid collection size");
            let ids = json!({
                "type":"array",
                "items":{"type":"string","pattern":"^[A-Za-z][A-Za-z0-9_]{0,31}$"},
                "minItems":count,"maxItems":count
            });
            let schema = if prior.contains_key(name) || missing.len() == 1 {
                ids
            } else {
                json!({"anyOf":[ids,{"const":[]}]})
            };
            properties.insert(name, schema);
        }
        let schema = json!({
            "type":"object","properties":properties,
            "required":missing.keys().collect::<Vec<_>>(),"additionalProperties":false
        });
        compiler.event("Resolving missing collection IDs");
        let question = format!(
            "{brief}\nReturn IDs for these collection sizes: {}",
            serde_json::to_string(&missing)?
        );
        let reply = compiler.request_schema(ROW_IDS, Value::String(question), Some(&schema))?;
        let result = structured::decode::<BTreeMap<String, Vec<String>>>(&reply)?;
        ensure!(
            result.keys().eq(missing.keys()),
            "return exactly the requested collection names"
        );
        for (name, ids) in result {
            ensure!(
                !ids.is_empty() || !prior.contains_key(&name),
                "missing stable IDs for {name}"
            );
            let c = match &mut self.layout {
                Layout::Single(c) => c,
                Layout::Named { collections, .. } => {
                    collections.get_mut(&name).context("unknown collection")?
                }
            };
            c.ids = ids;
        }
        ensure!(
            !asked || !self.identities().is_empty(),
            "missing requested stable IDs"
        );
        Ok(())
    }

    pub(super) fn groups(&self) -> Vec<(&str, &Collection)> {
        match &self.layout {
            Layout::Single(c) => vec![("", c)],
            Layout::Named { collections, .. } => {
                collections.iter().map(|(n, c)| (n.as_str(), c)).collect()
            }
        }
    }
    pub(super) fn has_action(&self, name: &str) -> bool {
        self.groups()
            .iter()
            .any(|(_, c)| c.actions.contains_key(name))
    }
    fn lower(&self) -> Result<(Kernels, String)> {
        let groups = self.groups();
        let named = matches!(self.layout, Layout::Named { .. });
        ensure!(
            (32..=4096).contains(&self.width)
                && (32..=4096).contains(&self.height)
                && (1..=16).contains(&groups.len()),
            "invalid dimensions or collection count"
        );
        let mut ranges = BTreeMap::new();
        let mut total = 0;
        let mut fields = BTreeSet::new();
        let mut commands = BTreeSet::new();
        let mut shapes = 0;
        let mut signature = String::new();
        for &(name, c) in &groups {
            ensure!(
                (1..=250000).contains(&c.count) && total + c.count <= 250000,
                "invalid collection size"
            );
            if named {
                ensure!(
                    identifier(name) && c.space.is_none(),
                    "invalid collection name or spatial query in {name}"
                );
                signature += &format!("{name}={},", c.count);
            }
            ensure!(
                !c.init.is_empty() && c.init.keys().all(|n| valid_field(n)),
                "invalid fields in {name}"
            );
            ranges.insert(name, (total, c));
            total += c.count;
            fields.extend(c.init.keys().cloned());
            commands.extend(c.actions.keys().cloned());
            shapes += c.draw.len() + c.circles.len();
        }
        ensure!(
            fields.len() <= 16 && commands.len() <= 16 && (1..=16).contains(&shapes),
            "expected up to 16 fields and commands and 1–16 shapes"
        );
        let mut k = Kernels {
            imports: self.imports.clone(),
            fields: fields.into_iter().collect(),
            ..Default::default()
        };
        let space = spatial::layout(groups[0].1.space.as_ref(), &mut k)?;
        let mut descriptors = vec![];
        if named {
            for (&name, &(start, c)) in &ranges {
                k.collections.insert(
                    name.into(),
                    crate::ir::collection::Layout {
                        start,
                        ids: c
                            .ids
                            .iter()
                            .enumerate()
                            .map(|(i, id)| (id.clone(), i))
                            .collect(),
                        count: c.count,
                        fields: c
                            .init
                            .keys()
                            .map(|n| Ok((n.clone(), k.slot(n)?)))
                            .collect::<Result<_>>()?,
                    },
                );
            }
        }
        let mut max_reads = 0;
        for (name, c) in groups {
            k.local = c.init.keys().cloned().collect();
            k.count = c.count;
            k.reads.clear();
            for circle in &c.circles {
                ensure!(
                    k.local.contains(&circle.x) && k.local.contains(&circle.y),
                    "invalid circle axes"
                );
            }
            let mut ids = c.ids.clone();
            let mut persist = true;
            if let Layout::Named {
                physics: Some(scene),
                ..
            } = &self.layout
            {
                persist = name == "bodies";
                if persist {
                    ids = scene.bodies.iter().map(|b| b.id.clone()).collect();
                }
            }
            crate::ir::collection::check_ids(&ids, c.count).map_err(anyhow::Error::msg)?;
            descriptors.push(c.lower(
                &mut k,
                ranges[name].0,
                if named { name } else { "items" },
                &ids,
                persist,
            )?);
            max_reads = max_reads.max(k.reads.len());
        }
        let physics = match &self.layout {
            Layout::Named {
                collections,
                physics: Some(scene),
            } => {
                ensure!(
                    (self.width, self.height) == (scene.width, scene.height),
                    "physics canvas mismatch"
                );
                signature.push_str(&hash(scene)?);
                scene.emit(collections, &k)?
            }
            _ => String::new(),
        };
        let data = format!(
            "
            {physics}
            {space}
            const GROUPS:&[Group]=&[{}];
            const INDEXED_MAP:bool=GROUPS[0].indexed;
            const ACTIONS:&[(&str,[Op;F])]=GROUPS[0].actions;
            const COMMANDS:&[&str]=&{:?};
            const MAX_READS:usize={max_reads};
            const SIGNATURE:&str={signature:?};
            const F:usize={};
            const FIELDS:[&str;F]={:?};
            const BACKGROUND:[u8;3]={:?};",
            descriptors.join(","),
            commands.into_iter().collect::<Vec<_>>(),
            k.fields.len(),
            k.fields,
            color(&self.background)?
        );
        Ok((k, data))
    }

    pub(super) fn source(&self) -> Result<pointers::Source> {
        let (kernels, _) = self.lower()?;
        let mut definitions = Documents::new();
        let mut run = String::from("double run() {");
        for (n, code) in kernels.code.iter().enumerate() {
            let call;
            let code = if kernels.imports.is_empty() {
                code
            } else {
                let name = format!("callback_{n}");
                definitions.insert(name.clone(), format!("double {name}() {{return {code};}}"));
                call = format!("{name}()");
                &call
            };
            run += &format!("if(input[0]=={}){{return {code};}}\n", n + 1);
        }
        run += "return 0.0;}";
        definitions.insert("run".into(), run);
        Ok(pointers::Source {
            definitions,
            workers: 1,
            shared: None,
            data: vec![],
            tests: vec![(vec![0.into()], vec![0.into()])],
        })
    }

    pub fn runtime(&self) -> Result<String> {
        let (_, data) = self.lower()?;
        let mut runtime = template(include_str!("canvas.rs.in"));
        if matches!(
            self.layout,
            Layout::Named {
                physics: Some(_),
                ..
            }
        ) {
            runtime = runtime
                .replace(
                    "/* initialize physics */",
                    "initialize_physics(&mut w.rows);",
                )
                .replace(
                    "/* solve physics */",
                    "if action.is_none() { solve(&mut self.next)?; }",
                )
                .replace("/* draw rods */", "draw_rods(&self.rows,&mut self.pixels);")
                .replace(
                    "/* physics state */",
                    "if DOMAIN==\"physics\" { physics_state(&w);return Ok(()); }",
                )
                .replace(
                    "/* legacy physics */",
                    "if words[0]==\"physics1\" {return physics_restore(w,words,&mut input);}",
                );
        }
        Ok(runtime
            .replace("/* migration */", include_str!("migration.rs.in"))
            .replace("/* counters */", "74")
            .replace("/* grid */", include_str!("spatial.rs.in"))
            .replace("/* descriptors */", &data)
            .replace(
                "/* canvas */",
                &format!("({}, {})", self.width, self.height),
            )
            .replace("/* object reads */", include_str!("../ir/collection.rs"))
            .replace(
                "/* population */",
                &self
                    .groups()
                    .iter()
                    .map(|(_, c)| c.count)
                    .sum::<usize>()
                    .to_string(),
            ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn checked_callbacks_have_no_memory_or_source_access() {
        let mut kernels = Kernels {
            imports: Default::default(),
            fields: vec!["level".into()],
            local: BTreeSet::from(["level".into()]),
            ..Default::default()
        };
        for expr in [
            "[0, 0, 0, 0]",
            "input[0]",
            "return 0",
            "i; exit()",
            "alloc(Row)",
            "level // comment",
            "*ptr",
            "NaN",
            "1e900",
            "unknown",
        ] {
            assert!(
                kernels.compile(&Expr::Text(expr.into()), false).is_err(),
                "{expr}"
            );
        }
        assert!(kernels.compile(&Expr::Text("level".into()), true).is_err());
        let expr = Expr::Text("min(level + value, 2*i)".into());
        for _ in 0..2 {
            assert_eq!(kernels.compile(&expr, false).unwrap(), "Op::Call(1)");
        }
        assert_eq!(kernels.code.len(), 1);
    }

    #[test]
    fn checks_object_reads_in_the_source_and_target_scopes() {
        let mut plan = json!({"width":64,"height":64,"background":"000000","collections":{
            "targets":{"count":1,"init":{"x":1},"update":{},"actions":{},"draw":[]},
            "items":{"count":2,"init":{"id":0},"update":{},"actions":{},
                "draw":[{"x":"targets[id].x","y":0,"w":1,"h":1,"color":"abcdef"}]}
        }});
        let checked = |v: Value| serde_json::from_value::<Plan>(v).unwrap().source();
        assert!(checked(plan.clone()).is_ok());
        for expr in [
            "targets[i].x",
            "targets[1].x",
            "targets[-1].x",
            "targets[id].id",
            "other[id].x",
            "targets[x].x",
            "x",
            "targets[id+1].x",
            "targets[id]",
            "targets[id].x.ptr",
        ] {
            plan["collections"]["items"]["update"] = json!({"id":expr});
            assert!(checked(plan.clone()).is_err(), "{expr}");
        }
        plan["collections"]["items"]["update"] = json!({});
        plan["collections"]["items"]["init"] = json!({"id":"targets[0].x"});
        assert!(checked(plan).is_err());
    }

    #[test]
    fn rejects_bad_layouts_before_linking() {
        let original = json!({"width":100,"height":100,"count":2,"background":"123456","init":{"x":"i"},"update":{},"actions":{},"draw":[{"x":"x","y":2,"w":1,"h":1,"color":"ffffff"}]});
        for (key, value) in [
            ("count", json!(250001)),
            ("background", json!("abcdefg")),
            ("init", json!({"tick":1})),
            ("actions", json!({"quit":{}})),
            ("update", json!({"other":"x"})),
            ("draw", json!([])),
        ] {
            let mut v = original.clone();
            v[key] = value;
            assert!(
                serde_json::from_value::<Plan>(v).unwrap().source().is_err(),
                "{key}"
            );
        }
    }
}
