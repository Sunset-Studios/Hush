//! Demand-driven synthesis for scalar grids. A caller introduces a dependency
//! by calling an undefined function. Bound both graph size and repair attempts.
use crate::{
    Compiler, Program, hash,
    pointers::{Source, lex},
    read_json,
    spec::Documents,
};
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    path::{Path, PathBuf},
};

const TYPE: &str = include_str!("../prompts/grid_type.md");
#[derive(Serialize, Deserialize, Default)]
#[serde(deny_unknown_fields)]
struct Plan {
    width: usize,
    height: usize,
    record: String,
    fields: Vec<String>,
    cell: String,
    value: String,
}

impl Plan {
    fn lower(&self, arity: usize) -> Result<Documents> {
        let Self {
            width,
            height,
            record,
            fields,
            cell,
            value,
        } = self;
        ensure!(
            (1..=16777216).contains(&width.saturating_mul(*height)),
            "invalid grid dimensions"
        );
        ensure!(
            (1..=32).contains(&fields.len())
                && fields.len() == arity
                && fields.iter().collect::<BTreeSet<_>>().len() == arity,
            "invalid input fields"
        );
        for id in fields.iter().chain([record, cell, value]) {
            ensure!(
                id.len() <= 48
                    && id.as_bytes().first().is_some_and(u8::is_ascii_alphabetic)
                    && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_'),
                "invalid name {id}"
            );
        }
        ensure!(
            cell != value
                && ![cell, value].iter().any(|n| matches!(
                    n.as_str(),
                    "run" | "byte" | "alloc" | "min" | "max" | "sqrt"
                )),
            "invalid function names"
        );
        let layout = format!("struct {record} {{ double {}; }};", fields.join(", "));
        let mut entry = format!("int run() {{\n  {record} *p = alloc({record});\n");
        for (i, f) in fields.iter().enumerate() {
            entry += &format!("  p->{f} = input[{i}];\n");
        }
        entry += &format!(
            "  for (int y = 0; y < {height}; y++) {{\n    for (int x = 0; x < {width}; x++) {{\n      byte({cell}(p,x,y));\n    }}\n  }}\n  return {width} * {height};\n}}"
        );
        Ok(Documents::from([
            ("@type".into(), layout),
            ("run".into(), entry),
        ]))
    }
}

const STEP: &str = include_str!("../prompts/grid_step.md");
const LEAF: &str = include_str!("../prompts/grid_leaf.md");

#[derive(Serialize, Deserialize, Default)]
struct Graph {
    fingerprint: String,
    plan: Plan,
    definitions: Documents,
    edges: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    repairs: Vec<String>,
}

fn calls(text: &str, name: &str) -> Result<Vec<String>> {
    let t = lex(text)?;
    ensure!(
        t.get(1).is_some_and(|s| s == name)
            && t.get(2).is_some_and(|s| s == "(")
            && t.first()
                .is_some_and(|s| s == if name == "run" { "int" } else { "double" }),
        "expected definition of {name}"
    );
    let mut depth = 0;
    let mut deps = BTreeSet::new();
    for (i, s) in t.iter().enumerate().skip(2) {
        if s == "{" {
            depth += 1
        }
        if s == "}" {
            depth -= 1;
            ensure!(depth > 0 || i + 1 == t.len(), "one definition per response");
        }
        if t.get(i + 1).is_none_or(|n| n != "(")
            || !s.starts_with(|c: char| c.is_ascii_alphabetic())
            || matches!(
                s.as_str(),
                "byte" | "alloc" | "if" | "while" | "for" | "return" | "min" | "max" | "sqrt"
            )
        {
            continue;
        }
        ensure!(
            s.len() <= 48 && s != name,
            "recursive or invalid dependency {s}"
        );
        deps.insert(s.clone());
    }
    ensure!(depth == 0, "unbalanced body");
    Ok(deps.into_iter().collect())
}

struct Builder<'a> {
    compiler: &'a Compiler,
    graph: Graph,
    goal: &'a str,
    active: BTreeSet<String>,
}

impl Builder<'_> {
    fn expand(&mut self, name: &str, parent: &str, depth: usize) -> Result<()> {
        ensure!(!self.active.contains(name), "cycle at {name}");
        if self.graph.edges.contains_key(name) {
            return Ok(());
        }
        ensure!(
            depth <= 5
                && (self.graph.definitions.len() < 16 || self.graph.definitions.contains_key(name)),
            "task decomposition limit"
        );
        self.active.insert(name.to_owned());
        let layout = &self.graph.definitions["@type"];
        let ty = &self.graph.plan.record;
        let (task, output) = self
            .goal
            .rsplit_once("\n\n")
            .unwrap_or((self.goal, self.goal));
        let mut input = format!(
            "{}\n\n{layout}\n\nImplement double {name}({ty} *p, int x, int y)",
            if depth == 1 { output } else { task }
        );
        let prompt = if depth == 1 {
            input += &format!(
                "\nUse {}(p,x,y) for the unscaled value.",
                self.graph.plan.value
            );
            STEP
        } else {
            if depth == 2 {
                input += "\nReturn the unscaled value only, before conversion to byte intensity.";
            } else {
                input = format!(
                    "{task}\n\n{layout}\n\nCaller:\n{parent}\nImplement only {name}. Infer the parameters from this call. Return double."
                );
            }
            LEAF
        };
        let body = if let Some(body) = self.graph.definitions.get(name) {
            body.clone()
        } else {
            ensure!(self.compiler.bridge, "missing definition of {name}");
            self.compiler
                .event(format!("Resolving {name} at depth {depth}"));
            self.compiler.request(prompt, input.into())?
        };
        self.graph.definitions.insert(name.to_owned(), body.clone());
        let deps = calls(&body, name).with_context(|| format!("in {name}"))?;
        ensure!(
            depth > 0 || !deps.is_empty(),
            "in run: delegate cell computation"
        );
        ensure!(
            depth != 1 || deps.contains(&self.graph.plan.value),
            "in {name}: missing call to {}",
            self.graph.plan.value
        );
        for child in &deps {
            self.expand(child, &body, depth + 1)?;
        }
        self.graph.edges.insert(name.to_owned(), deps);
        self.active.remove(name);
        Ok(())
    }

    fn attempt(
        &mut self,
        root: &Path,
        tests: &[(Vec<serde_json::Number>, Vec<serde_json::Number>)],
        checks: &str,
    ) -> Result<PathBuf> {
        self.graph.edges.clear();
        self.active.clear();
        self.expand("run", "", 0)?;
        self.graph
            .definitions
            .retain(|k, _| k == "@type" || self.graph.edges.contains_key(k));
        let source = Source {
            definitions: self.graph.definitions.clone(),
            data: vec![],
            workers: 1,
            shared: None,
            tests: tests.to_vec(),
        };
        let program = Program {
            name: "program".into(),
            pointer: Some(source),
            ..Default::default()
        };
        program.validate(&self.graph.definitions)?;
        self.compiler.publish(
            root,
            program,
            Some(serde_json::to_vec_pretty(&self.graph)?),
            checks,
        )
    }
}

impl Compiler {
    pub fn grid(&self, root: &Path, text: &str) -> Result<PathBuf> {
        let normalized = text.replace("\r\n", "\n");
        let (goal, examples) = normalized
            .split_once("\n## Examples\n")
            .context("Grid.md requires ## Examples")?;
        let goal = goal.trim();
        let (cases, probes) = examples
            .split_once("\n## Probes\n")
            .unwrap_or((examples, ""));
        let tests = crate::arrays::number_examples::<serde_json::Number>(cases);
        ensure!(
            !goal.is_empty() && !tests.is_empty(),
            "missing grid goal or cases"
        );
        let mut checks = String::new();
        for (i, line) in probes.lines().filter(|s| !s.trim().is_empty()).enumerate() {
            let (args, pair) = line
                .split_once(" at ")
                .context("expected [input] at offset gives byte")?;
            let args: Vec<serde_json::Number> = serde_json::from_str(args)?;
            let (offset, value) = pair.split_once(" gives ").context("missing probe result")?;
            ensure!(i < 32 && args.len() <= 16384, "excess probes");
            checks += &format!(
                "probe {} {} {}\n",
                serde_json::to_string(&args)?,
                offset.trim().parse::<usize>()?,
                value.trim().parse::<u8>()?
            );
        }
        let fingerprint = hash((TYPE, STEP, LEAF, goal))?;
        let path = if self.bridge { &self.cache } else { root }.join("hushc.lock");
        let old: Option<Graph> = if self.fresh {
            None
        } else {
            read_json::<serde_json::Value>(&path)?
                .filter(|v| v.get("fingerprint").and_then(|s| s.as_str()) == Some(&fingerprint))
                .map(serde_json::from_value)
                .transpose()?
        };
        let mut graph = if let Some(graph) = old {
            graph
        } else {
            ensure!(self.bridge, "open Grid.md in Hush and send /hushc build");
            self.event("Designing input record");
            let layout = self.request(TYPE, goal.into())?;
            Graph {
                fingerprint,
                plan: serde_json::from_str(&layout)?,
                ..Default::default()
            }
        };
        ensure!(
            tests.iter().all(|(args, _)| args.len() == tests[0].0.len()),
            "inconsistent input arity"
        );
        graph
            .definitions
            .extend(graph.plan.lower(tests[0].0.len())?);
        let mut b = Builder {
            compiler: self,
            graph,
            goal,
            active: BTreeSet::new(),
        };
        for attempt in 0..=3 {
            let err = match b.attempt(root, &tests, &checks) {
                Ok(path) => return Ok(path),
                Err(err) => err,
            };
            if !self.bridge || attempt == 3 {
                return Err(err);
            }
            let diagnostic = format!("{err:#}");
            let target = if diagnostic.starts_with("verification failed") {
                let plan = &b.graph.plan;
                let earlier = b
                    .graph
                    .repairs
                    .iter()
                    .filter(|s| s.contains("verification failed"))
                    .count();
                let leaf = b
                    .graph
                    .edges
                    .iter()
                    .find(|(_, deps)| deps.is_empty())
                    .map(|(n, _)| n.as_str());
                match earlier {
                    0 => leaf,
                    1 => Some(plan.cell.as_str()),
                    _ => Some(plan.value.as_str()),
                }
            } else {
                diagnostic
                    .strip_prefix("in ")
                    .and_then(|s| s.split(':').next())
            };
            let Some(name) = target.filter(|n| *n != "run" && b.graph.definitions.contains_key(*n))
            else {
                return Err(err);
            };
            self.event(format!("Repairing {name}: {diagnostic}"));
            let advice = if diagnostic.contains("unsupported token near ?") {
                "Replace the conditional expression with an explicit if and two return statements."
            } else if diagnostic.starts_with("verification failed") {
                "Recompute the mathematics. Check units, boundary conditions and scaling."
            } else {
                "Check argument types, field names and the required signature."
            };
            let request = format!(
                "{goal}\n{}\nCell function {} calls {} for its unscaled value.\n{}\nFailure: {diagnostic}\nRepair attempt {}. {advice} Replace only {name}.",
                b.graph.definitions["@type"],
                b.graph.plan.cell,
                b.graph.plan.value,
                b.graph.definitions[name],
                attempt + 1
            );
            let answer = self.request(
                "Repair one restricted C definition. Preserve its signature and dependencies. Use arithmetic, if, for, return, sqrt, min, max, byte, alloc. No headers, comments, casts or ternary. Return only the complete replacement.",
                request.into(),
            )?;
            b.graph.repairs.push(format!("{name}: {diagnostic}"));
            b.graph.definitions.insert(name.into(), answer);
        }
        unreachable!()
    }
}
