//! Split validated typed IR into independently optimizable native objects.
//! All external transfers use calls or unconditional jumps. In particular
//! ARM64 conditional branches must target local labels on Mach-O.
use crate::{
    Compiler, directory, hash,
    ir::{
        Code,
        Inst::{self, *},
    },
    optimize, read_json, save,
    semantic::Graph,
};
use anyhow::Result;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    env, fs,
    path::{Path, PathBuf},
};

#[derive(Serialize, Deserialize)]
struct Unit {
    assembly: String,
    ir: String,
}

fn split(code: &[Inst]) -> Vec<(String, Code)> {
    let mut units = vec![("run".to_owned(), vec![])];
    let mut faults = false;
    for inst in code {
        if let Label(label) = inst {
            if let Some(name) = label.strip_prefix("Lfn_") {
                units.push((format!("fn/{name}"), vec![]));
            } else if label.starts_with("Lfault") {
                // Detailed fault reports live in the entry object.
                faults = true;
            }
        }
        let index = if faults { 0 } else { units.len() - 1 };
        units[index].1.push(inst.clone());
    }
    units
}

// Global label numbers depend on the size of preceding functions. Canonical
// local numbers make the cache independent of those unrelated edits.
fn normalize(code: &mut [Inst], unit: &str) {
    let mut labels = BTreeMap::new();
    for op in code {
        match op {
            Label(l)
            | Jump(l)
            | Branch(_, l)
            | IfZero(_, l)
            | IfNonzero(_, l)
            | CheckFinite(_, l)
                if l.starts_with("Lbranch") =>
            {
                let n = labels.len();
                let local = labels.entry(l.clone()).or_insert(n);
                *l = format!("Lbranch_{unit}_{local}");
            }
            _ => (),
        }
    }
}

fn symbols(mut code: Code, unit: &str) -> (String, Code) {
    let entry = unit == "entry";
    let mut exports = String::new();
    let mut traps = BTreeSet::new();
    for op in &mut code {
        match op {
            Call(l) => *l = format!("_hc_{l}"),
            Label(l) if l.starts_with("Lfn_") || (entry && l != "Lworker") => {
                *l = format!("_hc_{l}");
                exports.push_str(&format!(".globl {l}\n"));
            }
            Jump(l) | IfZero(_, l) | IfNonzero(_, l) | Branch(_, l) | CheckFinite(_, l)
                if !l.starts_with("Lbranch") && l != "Lsetup" && l != "Lworker" =>
            {
                if entry {
                    *l = format!("_hc_{l}");
                } else {
                    traps.insert(l.clone());
                    *l = format!("Ltrap_{unit}_{l}");
                }
            }
            CheckDivision(..) | CheckProduct(..) => {
                traps.insert("Loverflow".to_owned());
            }
            _ => (),
        }
    }
    for trap in traps {
        code.push(Label(format!("Ltrap_{unit}_{trap}")));
        code.push(Jump(format!("_hc_{trap}")));
    }
    (exports, code)
}

impl Compiler {
    pub fn typed_units(&self, dir: &Path, code: &[Inst], graph: &mut Graph) -> Result<Vec<String>> {
        let mut objects = vec![];
        let mut assembly = String::new();
        let mut ir = String::new();
        if let Some(rules) = self
            .application
            .as_ref()
            .and_then(|app| app.evolution.as_ref())
        {
            ir += &format!("Migration {}\n", serde_json::to_string(rules)?);
        }
        for (id, prototype) in &graph.declarations {
            ir += &format!("Declare {id} {prototype:?}\n");
        }
        for (name, scope) in &graph.scopes {
            ir += &format!("ForeignScope {name} {scope:#?}\n");
        }
        let cache = env::var_os("HOME")
            .map(|home| directory(&PathBuf::from(home).join(".hushc-objects")))
            .transpose()?;
        let mut bodies = split(code);
        for (name, scope) in &graph.scopes {
            if let Some(k) = &scope.kernel {
                bodies.push((format!("kernel/{name}"), k.code(name)?));
            }
        }
        for (i, (id, mut body)) in bodies.into_iter().enumerate() {
            let name = if id == "run" {
                "entry".into()
            } else {
                id.replace('/', "_")
            };
            normalize(&mut body, &name);
            let key = hash((&graph.configuration, &id, format!("{body:?}")))?;
            let file = cache.as_ref().map(|base| base.join(format!("{key}.unit")));
            graph.units.insert(id.clone(), key);
            let unit = if !self.fresh
                && let Some(path) = &file
                && let Some(unit) = read_json::<Unit>(path)?
            {
                self.event(format!("Reusing compiled {id}"));
                graph.reused.insert(id);
                unit
            } else {
                self.event(format!("Compiling {id}"));
                let body = if self.optimize {
                    optimize::optimize(&body)
                } else {
                    body
                };
                let ir = body.iter().map(|op| format!("{op:?}\n")).collect();
                let (exports, body) = symbols(body, &name);
                let assembly = exports + &self.target.unit(&body, self.optimize, &name)?;
                let unit = Unit { assembly, ir };
                if let Some(path) = file {
                    save(&path, &serde_json::to_vec(&unit)?)?;
                }
                unit
            };
            if self.native {
                let object = format!("unit_{i}");
                fs::write(dir.join(format!("{object}.s")), &unit.assembly)?;
                self.object(dir, &object, &unit.assembly)?;
                objects.push(object);
            }
            assembly.push_str(&unit.assembly);
            ir.push_str(&unit.ir);
        }
        fs::write(dir.join("run.s"), assembly)?;
        fs::write(dir.join("run.ir"), ir)?;
        Ok(objects)
    }
}
