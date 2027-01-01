//! Compact notation for vector maps, lowered to ordinary named canvas fields.
use super::*;
use canvas::{Assignments, Expr, Kernels};
use std::collections::BTreeMap;

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    width: usize,
    height: usize,
    count: usize,
    radius: f64,
    color: String,
    spread: bool,
    random: f64,
    boundary: Boundary,
    map: String,
    actions: BTreeMap<String, [f64; 2]>,
    range: f64,
    rate: String,
    threshold: f64,
    exchange: String,
    #[serde(skip)]
    projection: Option<f64>,
}

#[derive(Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Boundary {
    #[default]
    None,
    Reflect,
    Clamp,
    Wrap,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Space {
    axes: [String; 2],
    #[serde(default)]
    vector: Option<[String; 2]>,
    #[serde(default)]
    boundary: Boundary,
    #[serde(default)]
    inset: f64,
    queries: Vec<Query>,
}

#[derive(Serialize, Deserialize)]
struct Query {
    within: f64,
    #[serde(flatten)]
    operation: Operation,
}

#[derive(Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
enum Operation {
    Radial { amount: String },
    Projection { projection: f64 },
    Count { count: String },
    Sum { sum: String, into: String },
}

#[derive(Deserialize)]
#[serde(rename_all = "lowercase")]
enum Transfer {
    None,
    Swap,
    Average,
}

#[derive(Deserialize)]
struct Review {
    distance: f64,
    transfer: Transfer,
}

impl Plan {
    // A final edit can override an earlier instruction. Review omitted pair
    // operations separately without feeding the first completion back in.
    pub(super) fn review(&self, brief: &str) -> Option<String> {
        if self.threshold != 0.0 {
            return None;
        }
        let latest = brief.lines().next_back()?.trim();
        Some(format!(
            "Item radius: {}. Latest instruction: {latest}",
            self.radius
        ))
    }

    pub(super) fn resolve(&mut self, reply: &str) -> Result<()> {
        let review = structured::decode::<Review>(reply)?;
        self.projection = Some(match review.transfer {
            Transfer::None => return Ok(()),
            Transfer::Swap => -1.,
            Transfer::Average => -0.5,
        });
        ensure!(review.distance > 0., "exchange requires positive distance");
        self.threshold = review.distance;
        Ok(())
    }

    pub(super) fn expand(self) -> Result<canvas::Plan> {
        ensure!(
            (0.5..=12.).contains(&self.radius) && (0.0..=1000000.).contains(&self.random),
            "invalid size or random extent"
        );
        let map = expression(&self.map, &["x", "v", "dt"])?;
        let mut init = Assignments::new();
        let mut update = Assignments::new();
        for (axis, component, limit) in [("x", "vx", self.width), ("y", "vy", self.height)] {
            init.insert(
                axis.into(),
                if self.spread {
                    Expr::Uniform([self.radius, limit as f64 - self.radius])
                } else {
                    Expr::Text((limit / 2).to_string())
                },
            );
            init.insert(component.into(), Expr::Uniform([-self.random, self.random]));
            update.insert(
                axis.into(),
                Expr::Text(
                    map.split_whitespace()
                        .map(|s| match s {
                            "x" => axis,
                            "v" => component,
                            _ => s,
                        })
                        .collect::<Vec<_>>()
                        .join(" "),
                ),
            );
        }
        let mut actions = BTreeMap::new();
        for (name, [a, b]) in self.actions {
            actions.insert(
                name,
                Assignments::from([
                    ("vx".into(), Expr::Text(format!("vx + ({a:?})"))),
                    ("vy".into(), Expr::Text(format!("vy + ({b:?})"))),
                ]),
            );
        }
        let mut queries = vec![];
        for (within, term, scale, projection) in [
            (self.range, self.rate, "dt", None),
            (self.threshold, self.exchange, "-1", self.projection),
        ] {
            ensure!((0.0..=8192.).contains(&within), "invalid cutoff");
            if within > 0. {
                let operation = if let Some(projection) = projection {
                    Operation::Projection { projection }
                } else {
                    let term = expression(&term, &["d", "u"])?;
                    Operation::Radial {
                        amount: format!("({term}) * ({scale})"),
                    }
                };
                queries.push(Query { within, operation });
            }
        }
        Ok(canvas::Plan {
            particles: None,
            dispatch: None,
            imports: Default::default(),
            width: self.width,
            height: self.height,
            background: "090909".into(),
            layout: canvas::Layout::Single(canvas::Collection {
                ids: vec![],
                count: self.count,
                init,
                update,
                actions,
                draw: vec![],
                circles: vec![canvas::Circle {
                    x: "x".into(),
                    y: "y".into(),
                    radius: self.radius,
                    color: self.color,
                }],
                space: Some(Space {
                    axes: ["x".into(), "y".into()],
                    vector: Some(["vx".into(), "vy".into()]),
                    boundary: self.boundary,
                    inset: self.radius,
                    queries,
                }),
            }),
        })
    }
}

pub(super) fn layout(space: Option<&Space>, k: &mut Kernels) -> Result<String> {
    let mut ops = vec![];
    let mut axes = [0, 0];
    let mut vector = [0, 0];
    let mut extent = 0f64;
    let mut boundary = &Boundary::None;
    let mut inset = 0.;
    if let Some(s) = space {
        ensure!(
            s.queries.len() <= 8 && (0.0..=15.).contains(&s.inset),
            "invalid spatial layout"
        );
        axes = [k.slot(&s.axes[0])?, k.slot(&s.axes[1])?];
        ensure!(axes[0] != axes[1], "duplicate coordinate field");
        boundary = &s.boundary;
        inset = s.inset;
        let mut used = axes.to_vec();
        if let Some(v) = &s.vector {
            vector = [k.slot(&v[0])?, k.slot(&v[1])?];
            used.extend(vector);
        } else {
            ensure!(
                !matches!(boundary, Boundary::Reflect),
                "reflection needs a vector"
            );
        }
        for q in &s.queries {
            let r = q.within;
            ensure!((0.0001..=8192.).contains(&r), "invalid query radius");
            extent = extent.max(r);
            let op = match &q.operation {
                Operation::Projection { projection } => {
                    ensure!(
                        s.vector.is_some() && projection.is_finite(),
                        "projection needs a vector and a finite scale"
                    );
                    format!("Reduce::Projection({projection:?})")
                }
                Operation::Radial { amount } => {
                    ensure!(s.vector.is_some(), "radial query needs a vector");
                    let code = expression(amount, &["d", "u", "dt"])?;
                    let code = code
                        .split_whitespace()
                        .map(|t| match t {
                            "d" => "input[1]",
                            "u" => "input[2]",
                            "dt" => "input[3]",
                            _ => t,
                        })
                        .collect::<Vec<_>>()
                        .join(" ");
                    format!("Reduce::Radial({})", k.intern(code)?)
                }
                Operation::Count { count } => {
                    let slot = k.slot(count)?;
                    used.push(slot);
                    format!("Reduce::Count({slot})")
                }
                Operation::Sum { sum, into } => {
                    let slot = k.slot(into)?;
                    used.push(slot);
                    format!("Reduce::Sum({},{slot})", k.slot(sum)?)
                }
            };
            ops.push(format!("({:?},{op})", r * r));
        }
        for (i, field) in used.iter().enumerate() {
            ensure!(!used[..i].contains(field), "overlapping spatial outputs");
        }
        for q in &s.queries {
            if let Operation::Sum { sum, .. } = &q.operation {
                let src = k.slot(sum)?;
                ensure!(
                    axes.contains(&src) || !used.contains(&src),
                    "sum must read immutable fields"
                );
            }
        }
    }
    Ok(format!(
        "const AXES:[usize;2]={axes:?}; const VECTOR:[usize;2]={vector:?}; const EDGE:Edge=Edge::{boundary:?}; const INSET:f64={inset:?}; const EXTENT:f64={extent:?}; const QUERIES:&[(f64,Reduce)]=&[{}];",
        ops.join(",")
    ))
}
