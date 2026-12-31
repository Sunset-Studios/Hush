use super::*;
use crate::ir::evolution::{Evolution, Lifetime, Policy};
use serde_json::json;
use std::collections::BTreeSet;

pub(crate) const PROMPT: &str = include_str!("../../prompts/evolution.md");

pub(super) fn plan(compiler: &Compiler, app: &Plan, text: &str) -> Result<Evolution> {
    let id = json!({"type":"string","pattern":"^[a-zA-Z][a-zA-Z0-9_]{0,31}$"});
    let number = json!({"type":"number"});
    let object = |properties: Value| {
        let keys = properties.as_object().unwrap().keys().collect::<Vec<_>>();
        json!({"type":"object","properties":properties,"required":keys,"additionalProperties":false})
    };
    let list = |items: Value| json!({"type":"array","items":items,"maxItems":16});
    let schema = object(json!({
        "renames":list(object(json!({"collection":id,"from":id,"to":id,"scale":number,"offset":number}))),
        "deletions":list(object(json!({"collection":id,"policy":{"enum":["reject","drop","redirect"]},"fallback":{"type":"string","maxLength":32}}))),
        "lifetime":{"enum":["tick","world"]}
    }));
    let question = format!("Current IDs: {:?}\n{text}", app.identities());
    let mut input = question.clone();
    for attempt in 0..3 {
        let reply = compiler.request_schema(PROMPT, Value::String(input), Some(&schema))?;
        let result = structured::decode::<Evolution>(&reply).and_then(|e| {
            e.emit(app)?;
            Ok(e)
        });
        match result {
            Err(e) if attempt < 2 => {
                input = format!("{question}\nRejected {reply}: {e:#}. Correct the rules.")
            }
            other => return other,
        }
    }
    unreachable!()
}

impl Evolution {
    pub(super) fn emit(&self, app: &Plan) -> Result<String> {
        ensure!(
            app.batch.is_some() || self.lifetime == Lifetime::Tick,
            "world lifetime requires a foreign session"
        );
        ensure!(
            self.renames.len() <= 16 && self.deletions.len() <= 16,
            "too many migration rules"
        );
        let mut sources = BTreeSet::new();
        let mut targets = BTreeSet::new();
        let mut renames = vec![];
        let ids = app.identities();
        for r in &self.renames {
            ensure!(
                app.batch.is_none() && app.physics().is_none(),
                "native fields have a fixed schema"
            );
            let c = app
                .plan
                .groups()
                .into_iter()
                .find(|(name, _)| (if name.is_empty() { "items" } else { *name }) == r.collection)
                .context("unknown rename collection")?
                .1;
            ensure!(
                ids.contains_key(&r.collection)
                    && canvas::identifier(&r.from)
                    && !c.init.contains_key(&r.from)
                    && c.init.contains_key(&r.to),
                "rename must map a retired name to an existing keyed field"
            );
            ensure!(
                r.scale.is_finite()
                    && r.offset.is_finite()
                    && sources.insert((&r.collection, &r.from))
                    && targets.insert((&r.collection, &r.to)),
                "invalid or conflicting rename"
            );
            renames.push((&r.collection, &r.from, &r.to, r.scale, r.offset));
        }
        let mut deletions = vec![];
        let mut seen = BTreeSet::new();
        for d in &self.deletions {
            let keys = ids
                .get(&d.collection)
                .context("deletion requires a keyed collection")?;
            ensure!(seen.insert(&d.collection), "duplicate deletion policy");
            ensure!(
                if d.policy == Policy::Redirect {
                    keys.contains(&d.fallback)
                } else {
                    d.fallback.is_empty()
                },
                "invalid deletion fallback"
            );
            deletions.push((&d.collection, d.policy == Policy::Reject, &d.fallback));
        }
        Ok(format!(
            "const RENAMES:&[(&str,&str,&str,f64,f64)]=&{renames:?};\nconst DELETIONS:&[(&str,bool,&str)]=&{deletions:?};\nconst LONG_LIVED:bool={};",
            self.lifetime == Lifetime::World || app.evolution.is_none()
        ))
    }
}
