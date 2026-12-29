//! A split's first target inherits the previous contract. Other descendants
//! retain provenance but can have different signatures and behavior.
use super::*;

#[derive(Default)]
pub struct Evolution(BTreeMap<String, Vec<String>>);

fn names(text: &str) -> Result<Vec<String>> {
    let ids: Vec<_> = text.split(',').map(|id| id.trim().to_string()).collect();
    for id in &ids {
        let valid = spec::identifier(id)
            || id.split_once('/').is_some_and(|(prefix, name)| {
                matches!(prefix, "fn" | "type")
                    && !name.is_empty()
                    && name.len() <= 48
                    && name.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
            });
        ensure!(valid, "invalid identity {id}");
    }
    ensure!(
        ids.iter().collect::<BTreeSet<_>>().len() == ids.len(),
        "duplicate identities in {text}"
    );
    Ok(ids)
}

impl Evolution {
    pub fn extract(docs: &mut spec::Documents) -> Result<Self> {
        let mut result = Self::default();
        let paths: Vec<_> = docs
            .iter()
            .filter(|(_, text)| text.lines().next() == Some("# Evolution"))
            .map(|(k, _)| k.clone())
            .collect();
        for path in paths {
            for line in docs
                .remove(&path)
                .unwrap()
                .lines()
                .skip(1)
                .map(str::trim)
                .filter(|l| !l.is_empty())
            {
                let (a, b) = line
                    .strip_prefix("- ")
                    .and_then(|line| line.split_once(" -> "))
                    .context("expected - previous -> replacement")?;
                let (from, to) = (names(a)?, names(b)?);
                ensure!(
                    from.len() == 1 || to.len() == 1,
                    "separate splits from merges"
                );
                for id in from {
                    ensure!(
                        result.0.insert(id.clone(), to.clone()).is_none(),
                        "ambiguous migration for {id}"
                    );
                }
            }
        }
        Ok(result)
    }
}

impl Graph {
    pub(super) fn resolve<'a>(&'a self, name: &'a str) -> &'a str {
        self.aliases.get(name).map_or(name, String::as_str)
    }

    pub(super) fn reconcile(&mut self, old: &Self, changes: &Evolution) -> Result<()> {
        self.aliases = old.aliases.clone();
        for (id, node) in &mut self.nodes {
            if let Some(previous) = old.nodes.get(id) {
                node.origins.extend(previous.origins.iter().cloned());
            }
            ensure!(
                !old.aliases.contains_key(id),
                "retired identity {id} already belongs to {}",
                old.aliases.get(id).unwrap()
            );
        }
        let mut mappings = changes.0.clone();
        // Infer private renames only for unique matches in both directions.
        // Shape includes the signature and body with the self name erased.
        for (id, node) in &old.nodes {
            if !id.contains('/')
                || self.nodes.contains_key(id)
                || node.shape.is_empty()
                || mappings.contains_key(id)
            {
                continue;
            }
            let mut candidates = self
                .nodes
                .iter()
                .filter(|(key, n)| !old.nodes.contains_key(*key) && n.shape == node.shape);
            if let Some((target, _)) = candidates.next()
                && candidates.next().is_none()
                && old.nodes.values().filter(|n| n.shape == node.shape).count() == 1
                && !changes.0.values().flatten().any(|t| t == target)
            {
                mappings.insert(id.clone(), vec![target.clone()]);
            }
        }
        for (from, targets) in mappings {
            let primary = &targets[0];
            if old.aliases.contains_key(&from) {
                ensure!(
                    old.resolve(&from) == old.resolve(primary),
                    "cannot redirect retired identity {from}"
                );
                continue;
            }
            let previous = old.nodes.get(&from);
            ensure!(
                previous.is_some() || old.nodes.is_empty(),
                "unknown migration source {from}"
            );
            ensure!(
                (from == *primary) == self.nodes.contains_key(&from),
                "ambiguous owner for {from}"
            );
            for target in &targets {
                let node = self
                    .nodes
                    .get_mut(target)
                    .with_context(|| format!("unknown migration target {target}"))?;
                if target == primary {
                    ensure!(
                        from.split_once('/').map(|v| v.0) == target.split_once('/').map(|v| v.0)
                            && previous.is_none_or(|n| n.kind == node.kind),
                        "incompatible migration {from} -> {target}"
                    );
                }
                node.origins.insert(from.clone());
                if let Some(n) = previous {
                    node.origins.extend(n.origins.iter().cloned());
                }
            }
            if &from != primary {
                for target in self.aliases.values_mut() {
                    if *target == from {
                        *target = primary.clone();
                    }
                }
                self.aliases.insert(from, primary.clone());
            }
        }
        for (id, node) in &old.nodes {
            if !id.contains('/') {
                ensure!(
                    self.nodes
                        .get(self.resolve(id))
                        .is_some_and(|n| n.kind == node.kind),
                    "removed or changed verified operation {id}"
                );
            }
        }
        Ok(())
    }

    pub(super) fn inherit(&mut self, key: &str, out: &str) -> Result<()> {
        let (id, args) = key.split_once(' ').context("invalid verification task")?;
        let key = format!("{} {args}", self.resolve(id));
        put(&mut self.tasks, key, out.into())
    }
}
