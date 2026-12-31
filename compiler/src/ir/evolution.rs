//! One-way import rules. New snapshots always use the current field names.
use serde::{Deserialize, Serialize};

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Default)]
#[serde(rename_all = "lowercase")]
pub enum Lifetime {
    #[default]
    Tick,
    World,
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Policy {
    Reject,
    Drop,
    Redirect,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Deletion {
    pub collection: String,
    pub policy: Policy,
    pub fallback: String,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(deny_unknown_fields)]
pub struct Rename {
    pub collection: String,
    pub from: String,
    pub to: String,
    pub scale: f64,
    pub offset: f64,
}

#[derive(Serialize, Deserialize, Clone, Default)]
#[serde(deny_unknown_fields)]
pub struct Evolution {
    pub renames: Vec<Rename>,
    pub deletions: Vec<Deletion>,
    pub lifetime: Lifetime,
}
