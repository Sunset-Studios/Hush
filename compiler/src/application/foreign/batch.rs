//! A world owns a single library session until teardown or replacement. Its
//! numeric columns can be saved, restored and replayed without C pointers.
use super::*;
use crate::ir::Prototype;
use abi::Api;
use serde::de::DeserializeOwned;
use serde_json::json;

pub(crate) const RELEASE: &str = include_str!("../../../prompts/release.md");
pub(crate) const SESSION: &str = include_str!("../../../prompts/session.md");
pub(crate) const ARGUMENTS: &str = include_str!("../../../prompts/arguments.md");
pub(crate) const RECORDS: &str = include_str!("../../../prompts/records.md");
pub(crate) const POOL: &str = concat!(
    include_str!("../../../prompts/pool.md"),
    include_str!("../../../prompts/slots.md")
);

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Session {
    begin: String,
    end: String,
    advance: String,
    steps: usize,
    create: String,
    fixed: Option<String>,
    configure: BTreeMap<String, Vec<f64>>,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Columns {
    axes: [String; 2],
    state: Vec<String>,
    signal: String,
    args: Vec<f64>,
    fixed_args: Vec<f64>,
    fixed_set: BTreeMap<String, Value>,
}
#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
struct Pool {
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    ids: Vec<String>,
    width: usize,
    height: usize,
    capacity: usize,
    command: String,
    spawn: [Value; 2],
    radius: f64,
    background: String,
    color: String,
    highlight: String,
    panel: Option<[usize; 4]>,
}
#[derive(Serialize, Deserialize)]
pub(crate) struct Lock {
    fingerprint: String,
    pub(crate) package: String,
    pub(crate) pin: String,
    session: Session,
    columns: Columns,
    pool: Pool,
    #[serde(skip)]
    pub(crate) declarations: BTreeMap<String, Prototype>,
    #[serde(skip)]
    sdk: PathBuf,
    #[serde(skip)]
    source: String,
    #[serde(skip)]
    header: String,
    #[serde(skip)]
    can_remove: bool,
}

fn paths(api: &Api, record: &str) -> Result<BTreeMap<String, String>> {
    let mut fields = BTreeMap::new();
    for field in layout::fields(&api.records, record)? {
        if field.array {
            continue;
        }
        if api.records.contains_key(&field.ty) {
            for member in layout::fields(&api.records, &field.ty)? {
                if !member.array && matches!(member.ty.as_str(), "float" | "double") {
                    fields.insert(format!("{}.{}", field.name, member.name), member.ty);
                }
            }
        } else if matches!(field.ty.as_str(), "float" | "double" | "bool" | "_Bool") {
            fields.insert(field.name, field.ty);
        }
    }
    Ok(fields)
}

fn constructor(api: &Api, f: &Prototype) -> Result<(String, usize)> {
    let (ty, _) = f.args.first().context("expected a vector parameter")?;
    let fields = layout::fields(&api.records, ty)?;
    ensure!(
        fields.len() == 2
            && fields
                .iter()
                .all(|f| !f.array && matches!(f.ty.as_str(), "float" | "double"))
            && f.args[1..]
                .iter()
                .all(|(ty, _)| matches!(ty.as_str(), "float" | "double")),
        "expected a numeric pair followed by floating arguments"
    );
    Ok((ty.clone(), f.args.len() - 1))
}
fn number(x: f64) -> Result<String> {
    ensure!(
        x.is_finite() && x.abs() <= f32::MAX as f64,
        "invalid numeric constant"
    );
    Ok(format!("{x:?}"))
}
fn args(v: &[f64]) -> Result<String> {
    Ok(v.iter()
        .map(|n| number(*n))
        .collect::<Result<Vec<_>>>()?
        .join(","))
}
impl Session {
    fn declarations(&self, api: &Api) -> Result<BTreeMap<String, Prototype>> {
        ensure!(
            (1..=32).contains(&self.steps),
            "expected 1 to 32 updates per tick"
        );
        let mut selected = BTreeMap::new();
        for name in [&self.begin, &self.end, &self.advance, &self.create]
            .into_iter()
            .chain(&self.fixed)
            .chain(self.configure.keys())
        {
            selected.insert(
                name.clone(),
                api.functions
                    .get(name)
                    .with_context(|| format!("unknown function {name}"))?
                    .clone(),
            );
        }
        let stages = [&self.begin, &self.advance, &self.end];
        ensure!(
            stages.into_iter().collect::<BTreeSet<_>>().len() == 3,
            "select distinct lifecycle functions"
        );
        for name in stages {
            let f = &selected[name];
            ensure!(
                f.result == "void" && f.args.is_empty(),
                "expected void {name}(void)"
            );
        }
        for (name, values) in &self.configure {
            let f = &selected[name];
            ensure!(
                f.result == "void"
                    && !values.is_empty()
                    && f.args.len() == values.len()
                    && f.args
                        .iter()
                        .all(|(ty, _)| matches!(ty.as_str(), "float" | "double")),
                "invalid configuration call {name}"
            );
            args(values)?;
        }
        let ty = &selected[&self.create].result;
        ensure!(
            api.handles.contains_key(ty),
            "expected a public record handle from {}",
            self.create
        );
        for name in [&self.create].into_iter().chain(&self.fixed) {
            ensure!(
                &selected[name].result == ty,
                "constructors must return the same record"
            );
            constructor(api, &selected[name])?;
        }
        Ok(selected)
    }
}
impl Columns {
    fn validate(&self, api: &Api, s: &Session, fields: &BTreeMap<String, String>) -> Result<()> {
        let mut used = BTreeSet::new();
        ensure!(self.state.len() <= 12, "too many carried fields");
        for path in self.axes.iter().chain(&self.state) {
            ensure!(
                used.insert(path)
                    && fields
                        .get(path)
                        .is_some_and(|t| matches!(t.as_str(), "float" | "double")),
                "expected unique numeric state path {path}"
            );
        }
        ensure!(
            fields.contains_key(&self.signal) && used.insert(&self.signal),
            "select a separate signal field"
        );
        let (_, n) = constructor(api, &api.functions[&s.create])?;
        ensure!(
            self.args.len() == n,
            "expected {n} extra constructor arguments"
        );
        args(&self.args)?;
        if let Some(name) = &s.fixed {
            let (_, n) = constructor(api, &api.functions[name])?;
            ensure!(
                self.fixed_args.len() == n + 2,
                "expected {} fixed arguments",
                n + 2
            );
            args(&self.fixed_args)?;
        } else {
            ensure!(
                self.fixed_args.is_empty() && self.fixed_set.is_empty(),
                "no fixed constructor"
            );
        }
        for (path, v) in &self.fixed_set {
            ensure!(fields.contains_key(path), "unknown field {path}");
            literal(v)?;
        }
        Ok(())
    }
}
fn literal(v: &Value) -> Result<String> {
    if let Some(b) = v.as_bool() {
        Ok(u8::from(b).to_string())
    } else {
        number(v.as_f64().context("expected numeric constant")?)
    }
}

impl Pool {
    fn validate(&self) -> Result<()> {
        crate::ir::collection::check_ids(&self.ids, self.capacity).map_err(anyhow::Error::msg)?;
        ensure!(
            (1..=32).contains(&self.capacity)
                && (32..=4096).contains(&self.width)
                && (32..=4096).contains(&self.height)
                && (1.0..=64.).contains(&self.radius),
            "invalid collection dimensions"
        );
        ensure!(
            self.spawn.iter().filter(|v| **v == "value").count() == 1
                && self
                    .spawn
                    .iter()
                    .all(|v| v == "value" || v.as_f64().is_some_and(|n| n.is_finite())),
            "use one value argument and one numeric coordinate"
        );
        ensure!(
            identifier(&self.command)
                && !matches!(
                    self.command.as_str(),
                    "step" | "reset" | "pause" | "quit" | "reload" | "save" | "load" | "screenshot"
                ),
            "invalid command"
        );
        for color in [&self.background, &self.color, &self.highlight] {
            canvas::color(color)?;
        }
        if let Some([x, y, w, h]) = self.panel {
            ensure!(
                w > 0
                    && h > 0
                    && w <= self.width
                    && h <= self.height
                    && x >= w / 2
                    && y >= h / 2
                    && x - w / 2 <= self.width - w
                    && y - h / 2 <= self.height - h,
                "invalid background panel"
            );
        }
        Ok(())
    }
}

pub(in crate::application) fn object(properties: Value) -> Value {
    let keys = properties.as_object().unwrap().keys().collect::<Vec<_>>();
    json!({"type":"object","properties":properties,"required":keys,"additionalProperties":false})
}

pub(in crate::application) fn list(items: Value, min: usize, max: usize) -> Value {
    json!({"type":"array","items":items,"minItems":min,"maxItems":max})
}

fn session_schema(api: &Api) -> Result<Value> {
    let mut stages = vec![];
    let mut create = vec![];
    let mut config = serde_json::Map::new();
    for (name, f) in &api.functions {
        if f.result == "void" && f.args.is_empty() {
            stages.push(name);
        } else if api.handles.contains_key(&f.result) && constructor(api, f).is_ok() {
            create.push(name);
        } else if f.result == "void"
            && f.args
                .iter()
                .all(|(t, _)| matches!(t.as_str(), "float" | "double"))
        {
            config.insert(
                name.clone(),
                list(json!({"type":"number"}), f.args.len(), f.args.len()),
            );
        }
    }
    ensure!(
        stages.len() >= 3 && !create.is_empty(),
        "no compatible session and record constructors"
    );
    let stage = json!({"enum":stages});
    Ok(object(
        json!({"begin":stage,"advance":stage,"end":stage,"steps":{"type":"integer","minimum":1,"maximum":32},
            "create":{"enum":create},"fixed":{"anyOf":[{"enum":create},{"type":"null"}]},
            "configure":{"type":"object","properties":config,"additionalProperties":false}
        }),
    ))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Mapping {
    axes: String,
    state: String,
    signal: String,
    disable: Option<String>,
}

type Pairs = BTreeMap<String, Vec<String>>;
fn columns(api: &Api, record: &str, docs: &str) -> Result<(Pairs, Vec<String>, String)> {
    let mut pairs = BTreeMap::new();
    let mut flags = vec![];
    let mut description = String::new();
    for f in layout::fields(&api.records, record)? {
        if f.array {
            continue;
        }
        let kind = if matches!(f.ty.as_str(), "_Bool" | "bool") {
            flags.push(f.name.clone());
            "flag"
        } else if api.records.contains_key(&f.ty) {
            let fields = layout::fields(&api.records, &f.ty)?;
            if fields.len() != 2
                || !fields
                    .iter()
                    .all(|x| !x.array && matches!(x.ty.as_str(), "float" | "double"))
            {
                continue;
            }
            pairs.insert(
                f.name.clone(),
                fields
                    .iter()
                    .map(|m| format!("{}.{}", f.name, m.name))
                    .collect(),
            );
            "vector"
        } else {
            continue;
        };
        let doc = docs
            .lines()
            .find(|l| l.contains(&format!(" {};", f.name)))
            .and_then(|line| line.split_once("//"))
            .map_or("", |(_, comment)| comment.trim());
        description += &format!("{kind} {}: {doc}\n", f.name);
    }
    ensure!(
        pairs.len() >= 2 && !flags.is_empty(),
        "expected a record with coordinate and state vectors and a status flag"
    );
    Ok((pairs, flags, description))
}

fn pool_schema(fixed: bool) -> Value {
    let color = json!({"type":"string","pattern":"^[A-Fa-f0-9]{6}$"});
    let int = json!({"type":"integer"});
    let rect = list(int.clone(), 4, 4);
    let panel = if fixed {
        rect
    } else {
        json!({"anyOf":[rect,{"type":"null"}]})
    };
    object(
        json!({"width":int,"height":int,"radius":{"type":"number"},"capacity":int,
          "command":{"type":"string","pattern":"^[a-z]{1,24}$"},
          "spawn":list(json!({"anyOf":[{"const":"value"},{"type":"number"}]}),2,2),
          "background":color,"highlight":color,"color":color,
          "panel":panel,"ids":list(json!({"type":"string","pattern":"^[a-zA-Z][a-zA-Z0-9_]{0,31}$"}),0,32)
        }),
    )
}

impl Compiler {
    pub(in crate::application) fn select_batch<T: DeserializeOwned>(
        &self,
        system: &str,
        question: String,
        schema: Value,
        check: impl Fn(&T) -> Result<()>,
    ) -> Result<T> {
        let mut input = question.clone();
        for attempt in 0..3 {
            let reply = self.request_schema(system, Value::String(input), Some(&schema))?;
            let result = structured::decode::<T>(&reply).and_then(|v| {
                check(&v)?;
                Ok(v)
            });
            match result {
                Ok(v) => return Ok(v),
                Err(e) if attempt < 2 => {
                    input = format!("{question}\nRejected: {reply}\n{e:#}. Return corrected JSON.")
                }
                Err(e) => return Err(e),
            }
        }
        unreachable!()
    }
    pub(crate) fn batch(&self, brief: &str, saved: Option<&Lock>) -> Result<Option<Lock>> {
        let Some(path) = std::env::var_os("HUSHC_SOURCES").map(PathBuf::from) else {
            ensure!(
                saved.is_none(),
                "set HUSHC_SOURCES to replay this application"
            );
            return Ok(None);
        };
        ensure!(path.is_absolute(), "use an absolute HUSHC_SOURCES path");
        let inventory: BTreeMap<String, Package> =
            read_json(&path)?.context("missing source inventory")?;
        let mut matches = inventory.iter().filter(|(id, _)| {
            brief
                .split(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .any(|w| w.eq_ignore_ascii_case(id))
        });
        let Some((package, p)) = matches.next() else {
            ensure!(saved.is_none(), "missing batch package");
            return Ok(None);
        };
        ensure!(matches.next().is_none(), "name one batch package");
        let (sdk, header) = p.prepare()?;
        let pin = hash(p)?;
        let fingerprint = hash(("center-v1", brief, &pin, SESSION, RECORDS, ARGUMENTS, POOL))?;
        let previous = hash((
            "center-v1",
            brief,
            &pin,
            SESSION,
            RECORDS,
            ARGUMENTS,
            include_str!("../../../prompts/pool.md"),
        ))?;
        let named = saved.is_some_and(|l| !l.pool.ids.is_empty())
            || brief
                .split(|c: char| !c.is_ascii_alphanumeric())
                .any(|w| w.eq_ignore_ascii_case("ids"));
        let saved = saved.filter(|l| l.fingerprint == fingerprint || l.fingerprint == previous);
        let path = sdk.join("include").join(header);
        let api = Api::load(&path)?;
        let docs = fs::read_to_string(&path)?;
        let mut functions = String::new();
        for (name, f) in &api.functions {
            if f.result != "void" && !api.handles.contains_key(&f.result) {
                continue;
            }
            if f.args
                .iter()
                .any(|(ty, _)| api.handles.contains_key(ty) || ty.contains('*'))
            {
                continue;
            }
            let doc = docs
                .lines()
                .find(|line| line.contains(&format!(" {name}(")) && line.contains(");"))
                .and_then(|l| l.split_once("//"))
                .map_or("", |(_, d)| d.trim());
            functions += &format!(
                "{} {name}({}) {doc}\n",
                f.result,
                f.args
                    .iter()
                    .map(|(t, a)| format!("{t} {a}"))
                    .collect::<Vec<_>>()
                    .join(", ")
            );
        }
        let session = if let Some(l) = saved {
            l.session.clone()
        } else {
            ensure!(
                self.bridge,
                "use --model NAME or Hush to discover a batch API"
            );
            self.event("Discovering native collection operations");
            self.select_batch(
                SESSION,
                format!("Public declarations:\n{functions}\nApplication request:\n{brief}"),
                session_schema(&api)?,
                |s: &Session| s.declarations(&api).map(|_| ()),
            )?
        };
        let declarations = session.declarations(&api)?;
        let record = &api.handles[&declarations[&session.create].result];
        let fields = paths(&api, record)?;
        let pool = if let Some(l) = saved {
            l.pool.clone()
        } else {
            self.select_batch(
                POOL,
                brief.into(),
                pool_schema(session.fixed.is_some()),
                |p: &Pool| {
                    ensure!(
                        session.fixed.is_none() || p.panel.is_some(),
                        "include a panel for the fixed item"
                    );
                    ensure!(
                        !named || !p.ids.is_empty(),
                        "preserve the requested stable slot IDs"
                    );
                    p.validate()
                },
            )?
        };
        pool.validate()?;
        let columns = if let Some(l) = saved {
            l.columns.clone()
        } else {
            let (pairs, flags, description) = columns(&api, record, &docs)?;
            let pair = json!({"enum":pairs.keys().collect::<Vec<_>>()});
            let flag = json!({"enum":flags});
            let disable = if session.fixed.is_some() {
                flag.clone()
            } else {
                json!({"type":"null"})
            };
            let schema = object(json!({"axes":pair,"state":pair,"signal":flag,"disable":disable}));
            let m = self.select_batch(
                RECORDS,
                format!("{brief}\n{record} fields:\n{description}"),
                schema,
                |m: &Mapping| {
                    ensure!(
                        pairs.contains_key(&m.axes)
                            && pairs.contains_key(&m.state)
                            && m.axes != m.state,
                        "choose different coordinate and state vectors"
                    );
                    ensure!(
                        flags.contains(&m.signal)
                            && m.disable.is_some() == session.fixed.is_some()
                            && m.disable
                                .as_ref()
                                .is_none_or(|f| flags.contains(f) && *f != m.signal),
                        "select distinct control and status flags"
                    );
                    Ok(())
                },
            )?;
            let arguments = |name: &str, fixed: bool| -> Result<Vec<f64>> {
                let mut names = vec![];
                if fixed {
                    names.extend(["center_x", "center_y"]);
                }
                names.extend(
                    declarations[name].args[1..]
                        .iter()
                        .map(|(_, key)| key.as_str()),
                );
                if names.is_empty() {
                    return Ok(vec![]);
                }
                let properties = names
                    .iter()
                    .map(|n| (n.to_string(), json!({"type":"number"})))
                    .collect::<serde_json::Map<_, _>>();
                let context = if fixed {
                    format!(
                        "Fixed item for panel [center_x, center_y, width, height] = {:?}. Use its center.",
                        pool.panel
                    )
                } else {
                    format!(
                        "Interactive item with drawing radius {}. Its coordinates are provided separately.",
                        pool.radius
                    )
                };
                let values = self.select_batch(
                    ARGUMENTS,
                    format!("{brief}\n{context}\n{name} parameters: {names:?}"),
                    object(Value::Object(properties)),
                    |v: &BTreeMap<String, f64>| {
                        ensure!(
                            v.len() == names.len() && names.iter().all(|n| v.contains_key(*n)),
                            "supply exactly {names:?}"
                        );
                        Ok(())
                    },
                )?;
                Ok(names.iter().map(|n| values[*n]).collect())
            };
            Columns {
                axes: pairs[&m.axes].clone().try_into().unwrap(),
                state: pairs[&m.state].clone(),
                signal: m.signal,
                args: arguments(&session.create, false)?,
                fixed_args: session
                    .fixed
                    .as_ref()
                    .map(|name| arguments(name, true))
                    .transpose()?
                    .unwrap_or_default(),
                fixed_set: m
                    .disable
                    .into_iter()
                    .map(|f| (f, Value::Bool(false)))
                    .collect(),
            }
        };
        columns.validate(&api, &session, &fields)?;
        let mut lock = Lock {
            fingerprint,
            pin,
            package: package.clone(),
            session,
            columns,
            pool,
            declarations,
            sdk,
            source: String::new(),
            header: header.to_owned(),
            can_remove: false,
        };
        lock.source = lock.emit(&api, header)?;
        Ok(Some(lock))
    }
}

impl Lock {
    pub(crate) fn domain(&self) -> Result<String> {
        let mut state = self.columns.state.clone();
        state.sort();
        Ok(format!(
            "batch-{}",
            hash((
                &self.package,
                &self.pin,
                &self.session.create,
                &self.columns.axes,
                state,
                &self.columns.signal
            ))?
        ))
    }
    pub(in crate::application) fn bind_release(
        &mut self,
        compiler: &Compiler,
        saved: &mut Option<String>,
    ) -> Result<()> {
        let path = self.sdk.join("include").join(&self.header);
        let api = Api::load(&path)?;
        let handle = &self.declarations[&self.session.create].result;
        let candidates = api
            .functions
            .iter()
            .filter(|(_, f)| f.result == "void" && f.args.len() == 1 && &f.args[0].0 == handle)
            .map(|(n, _)| n.as_str())
            .collect::<Vec<_>>();
        ensure!(
            !candidates.is_empty(),
            "no single-object release declaration"
        );
        if saved.is_none() {
            ensure!(compiler.bridge, "use a model to select a destructor");
            #[derive(Deserialize)]
            struct Choice {
                release: Option<String>,
            }
            let docs = fs::read_to_string(path)?;
            let options = docs
                .lines()
                .filter(|line| {
                    candidates.iter().any(|n| line.contains(&format!(" {n}(")))
                        && line.contains(");")
                })
                .take(32)
                .collect::<Vec<_>>()
                .join("\n");
            let choice: Choice = compiler.select_batch(
                RELEASE,
                format!(
                    "{} returns {handle}. Candidates: {candidates:?}\n{options}",
                    self.session.create
                ),
                object(json!({"release":{"anyOf":[{"enum":candidates},{"type":"null"}]}})),
                |_: &Choice| Ok(()),
            )?;
            *saved = choice.release;
        }
        let name = saved
            .as_deref()
            .context("library has no documented individual release")?;
        ensure!(
            candidates.contains(&name),
            "invalid destructor for {handle}"
        );
        self.declarations
            .insert(name.to_owned(), api.functions[name].clone());
        self.can_remove = true;
        self.source += &format!(
            r#"
void hc_remove(size_t slot) {{
    if(live && slot<{} && handles[slot]) {{
        {name}(handles[slot]);
        handles[slot]=NULL;
        if(trace) fprintf(stderr,"native release %zu\n",slot);
    }}
}}
"#,
            self.pool.capacity
        );
        Ok(())
    }
    fn names(&self) -> Vec<String> {
        self.columns
            .axes
            .iter()
            .chain(&self.columns.state)
            .chain([&self.columns.signal])
            .map(|s| s.replace('.', "_"))
            .collect()
    }
    fn index(&self, path: &str) -> usize {
        let mut names = self.names();
        names.push("occupied".into());
        names.sort();
        names
            .iter()
            .position(|n| *n == path.replace('.', "_"))
            .unwrap()
    }
    pub(crate) fn canvas(&self) -> Result<canvas::Plan> {
        use canvas::{Expr, Plan};
        let p = &self.pool;
        let names = self.names();
        let mut init = canvas::Assignments::new();
        for name in names.iter().cloned().chain(["occupied".into()]) {
            ensure!(
                init.insert(name, Expr::Number(0.into())).is_none(),
                "ambiguous record column"
            );
        }
        let mut spawn = canvas::Assignments::from([("occupied".into(), Expr::Number(1.into()))]);
        for (name, value) in names.iter().zip(&p.spawn) {
            spawn.insert(
                name.clone(),
                Expr::Text(if value == "value" {
                    "value".into()
                } else {
                    literal(value)?
                }),
            );
        }
        Ok(Plan {
            imports: Default::default(),
            width: p.width,
            height: p.height,
            background: p.background.clone(),
            layout: canvas::Layout::Single(canvas::Collection {
                ids: p.ids.clone(),
                count: p.capacity,
                init,
                update: Default::default(),
                actions: BTreeMap::from([(p.command.clone(), spawn)]),
                draw: vec![],
                circles: vec![canvas::Circle {
                    x: names[0].clone(),
                    y: names[1].clone(),
                    radius: p.radius,
                    color: p.color.clone(),
                }],
                space: None,
            }),
        })
    }

    pub(crate) fn runtime(&self) -> Result<String> {
        let remove = if self.can_remove {
            "unsafe extern \"C\" { fn hc_remove(slot:usize); } if self.0 {unsafe {hc_remove(slot)}}"
        } else {
            "let _=slot;"
        };
        Ok(format!(
            r#"
            unsafe extern "C" {{
                fn hc_batch(data:*mut f64,count:usize,first:i32)->i32;
                fn hc_close();
            }}
            #[derive(Default)]
            struct Native(bool);
            impl Drop for Native {{
                fn drop(&mut self) {{
                    if self.0 {{ unsafe {{hc_close()}} }}
                }}
            }}
            impl Native {{
                fn remove(&self,slot:usize){{{remove}}}
                fn step(&mut self,rows:&mut [Row])->Result<(),String>{{
                    // C borrows the numeric rows only for this call. Only the owner
                    // of a successfully opened global session may close it.
                    let status=unsafe{{hc_batch(rows.as_mut_ptr().cast(),rows.len(),i32::from(!self.0))}};
                    self.0=status==0 && LONG_LIVED;
                    if status==0 && !LONG_LIVED {{unsafe{{hc_close()}}}}
                    match status {{
                        0=>Ok(()),
                        2=>Err("native session already owned".into()),
                        _=>Err("native session failed".into())
                    }}
                }}
            }}
            const COLLECTION:Option<(usize,usize)>=Some(({}, {}));
        "#,
            self.index("occupied"),
            self.index(&self.columns.signal),
        ))
    }

    // Produce generic drawing commands from selected fields. Traversal,
    // visibility and color selection execute in the native module.
    pub(in crate::application) fn graphics(&self, source: &mut pointers::Source) -> Result<()> {
        let p = &self.pool;
        let rgb = |s: &str| -> Result<u32> {
            let [r, g, b] = canvas::color(s)?;
            Ok(u32::from_be_bytes([0, r, g, b]))
        };
        let mut code = String::from("double scene_draw(){");
        if let Some([x, y, w, h]) = p.panel {
            code += &format!(
                "hc_word(1);hc_word({});hc_word({});hc_word({w});hc_word({h});hc_word(5399676);",
                x - w / 2,
                y - h / 2
            );
        }
        let stride = self.names().len() + 1;
        let [x, y] = self.columns.axes.each_ref().map(|n| self.index(n));
        code += &format!(
            "for(int j=1;j<length;j+={stride}){{ if(input[j+{}]){{hc_word(2);hc_word(input[j+{x}]);hc_word(input[j+{y}]);hc_word({});hc_word(0);if(input[j+{}]){{hc_word({});}}else{{hc_word({});}} }} }}return 0.0;}}",
            self.index("occupied"),
            p.radius as usize,
            self.index(&self.columns.signal),
            rgb(&p.highlight)?,
            rgb(&p.color)?
        );
        source.definitions.insert("scene_draw".into(), code);
        let run = source.definitions.get_mut("run").unwrap();
        run.insert_str(
            run.find('{').unwrap() + 1,
            "if(input[0]==-100){return scene_draw();}",
        );
        Ok(())
    }

    fn emit(&self, api: &Api, header: &str) -> Result<String> {
        let s = &self.session;
        let c = &self.columns;
        let create = &self.declarations[&s.create];
        let ty = &create.result;
        let stride = self.names().len() + 1;
        let capacity = self.pool.capacity;
        let mut code = format!(
            r#"#include <math.h>
#include <stddef.h>
#include <float.h>
#include <stdio.h>
#include <stdlib.h>
#include "{header}"
static {ty} handles[{capacity}];
static int live, trace;
void hc_close(void) {{
    if (!live) return;
    {}();
    for (size_t i=0;i<{capacity};i++) handles[i]=NULL;
    live=0;
    if(getenv("HUSHC_TRACE_CONTEXT")) fprintf(stderr,"native context closed\n");
    if(trace) fprintf(stderr,"native close\n");
}}
int hc_batch(double *data,size_t n,int first) {{
    if(first && live) return 2;
    if(n>{capacity}) goto done;
    if(first) {{
        trace=getenv("HUSHC_TRACE_NATIVE")!=NULL;
        {}();
        live=1;
        if(getenv("HUSHC_TRACE_CONTEXT")) fprintf(stderr,"native context opened\n");
        if(trace) fprintf(stderr,"native open\n");
"#,
            s.end, s.begin
        );
        for (name, v) in &s.configure {
            code += &format!("{name}({});\n", args(v)?);
        }
        if let Some(name) = &s.fixed {
            let (pair, _) = constructor(api, &self.declarations[name])?;
            let a = &c.fixed_args;
            let rest = args(&a[2..])?;
            let comma = if rest.is_empty() { "" } else { "," };
            code += &format!(
                "{ty} fixed={name}(({pair}){{{}}}{comma}{rest}); if(!fixed) goto done;\n",
                args(&a[..2])?
            );
            for (field, value) in &c.fixed_set {
                code += &format!("fixed->{field}={};\n", literal(value)?);
            }
        }
        code += "}\n";
        let (pair, _) = constructor(api, create)?;
        let rest = args(&c.args)?;
        let comma = if rest.is_empty() { "" } else { "," };
        let mut order = (0..capacity).collect::<Vec<_>>();
        if !self.pool.ids.is_empty() {
            order.sort_by_key(|&i| &self.pool.ids[i]);
        }
        let order = order
            .iter()
            .map(usize::to_string)
            .collect::<Vec<_>>()
            .join(",");
        code += &format!(
            "static const size_t order[]={{ {order} }};for(size_t k=0;k<{capacity};k++){{size_t i=order[k];if(i>=n)continue;double *r=data+i*{stride};if(!r[{}] || handles[i])continue;\nfor(int j=0;j<{stride};j++) if(!isfinite(r[j])||fabs(r[j])>FLT_MAX)goto done;\n{ty} h={}(({pair}){{r[{}],r[{}]}}{comma}{rest});if(!h) goto done;handles[i]=h; if(trace) fprintf(stderr,\"native create %zu\\n\",i);\n",
            self.index("occupied"),
            s.create,
            self.index(&c.axes[0]),
            self.index(&c.axes[1])
        );
        for field in &c.state {
            code += &format!("h->{field}=r[{}];\n", self.index(field));
        }
        code += &format!(
            "}}\nfor(int step=0;step<{};step++) {}();\nfor(size_t i=0;i<n;i++){{{ty} h=handles[i];if(!h)continue;double *r=data+i*{stride};\n",
            s.steps, s.advance
        );
        for field in c.axes.iter().chain(&c.state).chain([&c.signal]) {
            code += &format!(
                "r[{0}]=h->{field};if(!isfinite(r[{0}]))goto done;\n",
                self.index(field)
            );
        }
        Ok(code + "}\nreturn 0;done:hc_close();return 1;}\n")
    }
    pub(crate) fn link(
        &self,
        dir: &Path,
        links: &mut Vec<String>,
        notices: &mut String,
    ) -> Result<()> {
        fs::write(dir.join("batch.c"), &self.source)?;
        native::command(
            Command::new("cc")
                .current_dir(dir)
                .args(["-std=gnu11", "-O2", "-Werror", "-I"])
                .arg(self.sdk.join("include"))
                .args(["-c", "batch.c", "-o", "batch.o"]),
        )?;
        links.push("batch.o".into());
        packages::link(&self.sdk, &["dependency".into()], links, notices)
    }
}
