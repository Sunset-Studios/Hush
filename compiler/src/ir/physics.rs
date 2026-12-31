//! Symbolic references stay in the lock and graph. Only a checked build may
//! turn them into dense row indices for the current executable.
use anyhow::{Context, Result, ensure};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Body {
    pub id: String,
    pub x: f64,
    pub y: f64,
    pub vx: f64,
    pub vy: f64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Obstacle {
    pub id: String,
    pub x: f64,
    pub y: f64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Constraint {
    pub id: String,
    pub a: String,
    pub b: String,
    pub length: f64,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Scene {
    pub width: usize,
    pub height: usize,
    pub gravity: f64,
    pub radius: usize,
    pub bodies: Vec<Body>,
    pub obstacles: Vec<Obstacle>,
    pub constraints: Vec<Constraint>,
}

pub struct Joint {
    pub a: usize,
    pub b: usize,
    pub row: usize,
}

impl Scene {
    pub fn resolve(&self, starts: [usize; 3]) -> Result<Vec<Joint>> {
        let [bodies, obstacles, constraints] = starts;
        let n = self.bodies.len() + self.obstacles.len();
        ensure!(
            !self.bodies.is_empty() && n <= 128 && self.constraints.len() <= 256,
            "expected 1–128 disks including a movable body, and at most 256 rods"
        );
        ensure!(
            (32..=4096).contains(&self.width)
                && (32..=4096).contains(&self.height)
                && (1..=64).contains(&self.radius)
                && self.radius * 2 < self.width.min(self.height)
                && self.gravity.abs() <= 10000.,
            "invalid physics dimensions or gravity"
        );
        let mut ids = BTreeSet::new();
        for id in self
            .bodies
            .iter()
            .map(|b| &b.id)
            .chain(self.obstacles.iter().map(|o| &o.id))
            .chain(self.constraints.iter().map(|c| &c.id))
        {
            ensure!(
                id.len() <= 32
                    && id.starts_with(|c: char| c.is_ascii_alphabetic())
                    && id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_'),
                "invalid object name {id}"
            );
            ensure!(ids.insert(id), "duplicate object name {id}");
        }
        let r = self.radius as f64;
        let mut disks = BTreeMap::new();
        for (id, x, y, row) in self
            .bodies
            .iter()
            .enumerate()
            .map(|(i, b)| (&b.id, b.x, b.y, bodies + i))
            .chain(
                self.obstacles
                    .iter()
                    .enumerate()
                    .map(|(i, o)| (&o.id, o.x, o.y, obstacles + i)),
            )
        {
            ensure!(
                x >= r && x <= self.width as f64 - r && y >= r && y <= self.height as f64 - r,
                "disk {id} outside canvas"
            );
            disks.insert(id, row);
        }
        for b in &self.bodies {
            ensure!(
                b.vx.abs() <= 4096. && b.vy.abs() <= 4096.,
                "invalid velocity for {}",
                b.id
            );
        }
        let mut pairs = BTreeSet::new();
        let mut joints = Vec::new();
        for (i, c) in self.constraints.iter().enumerate() {
            let endpoint = |id: &String| {
                disks
                    .get(id)
                    .copied()
                    .with_context(|| format!("dangling endpoint {id} in {}", c.id))
            };
            let (a, b) = (endpoint(&c.a)?, endpoint(&c.b)?);
            ensure!(
                a != b && pairs.insert((a.min(b), a.max(b))),
                "self or duplicate constraint {}",
                c.id
            );
            ensure!(
                [a, b]
                    .iter()
                    .any(|j| (bodies..bodies + self.bodies.len()).contains(j)),
                "constraint {} needs a movable endpoint",
                c.id
            );
            ensure!(
                c.length >= 2. * r
                    && c.length <= (self.width as f64 - 2. * r).hypot(self.height as f64 - 2. * r),
                "invalid rod length for {}",
                c.id
            );
            joints.push(Joint {
                a,
                b,
                row: constraints + i,
            });
        }
        Ok(joints)
    }
}
