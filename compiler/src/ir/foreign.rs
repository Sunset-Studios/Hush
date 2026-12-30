//! One checked foreign operation. Value IDs index earlier calls. Owned values
//! stay live until the output is copied and the common exit runs the releases.
use super::Prototype;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum Scalar {
    U8,
    I32,
    U32,
    Size,
    F32,
    F64,
}

impl Scalar {
    pub fn parse(ty: &str) -> Option<Self> {
        match ty {
            "unsigned char" | "uint8_t" => Some(Self::U8),
            "int" => Some(Self::I32),
            "unsigned int" => Some(Self::U32),
            "size_t" => Some(Self::Size),
            "float" => Some(Self::F32),
            "double" => Some(Self::F64),
            _ => None,
        }
    }
    pub fn c(self) -> &'static str {
        match self {
            Self::U8 => "unsigned char",
            Self::I32 => "int",
            Self::U32 => "unsigned int",
            Self::Size => "size_t",
            Self::F32 => "float",
            Self::F64 => "double",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Type {
    Number(Scalar),
    BorrowedText,
    BorrowedBytes,
    Owned(String),
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Operand {
    Input(usize),
    InputLength(usize),
    TextLength(usize),
    Value(usize),
    Borrow { owner: usize, read_only: bool },
    IntOut,
    Null,
    Zero,
    Callback,
    Context,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Call {
    pub symbol: String,
    pub args: Vec<Operand>,
    pub result: Type,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Lifetime {
    Invocation,
    Application,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Release {
    pub lifetime: Lifetime,
    pub owner: usize,
    pub symbol: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Callback {
    pub prototype: Prototype,
    pub success: i32,
    pub reply: i32,
}

/// Extents count elements, never bytes. Dynamic extents are read from the
/// same live owner as the pointer. A field in an element uses its own offset.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Extent {
    Single,
    Inline(usize),
    Counted { field: String, offset: usize },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Layout {
    pub record: String,
    pub size: usize,
    pub alignment: usize,
    pub field: String,
    pub offset: usize,
    pub extent: Extent,
    pub stride: usize,
    pub member: Option<String>,
    pub member_offset: usize,
    pub scalar: Scalar,
    pub read_only: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub enum Access {
    Load,
    Store { input: usize },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Memory {
    pub owner: usize,
    pub layout: Layout,
    pub index: Option<usize>,
    pub access: Access,
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Scope {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kernel: Option<Kernel>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub memory: Option<Memory>,
    pub inputs: Vec<Type>,
    pub calls: Vec<Call>,
    pub callback: Option<Callback>,
    pub output: usize,
    pub releases: Vec<Release>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Update {
    pub field: String,
    pub expr: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Transform {
    pub over: String,
    pub params: Vec<String>,
    pub updates: Vec<Update>,
    pub result: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Kernel {
    pub transform: Transform,
    pub fields: std::collections::BTreeMap<String, Layout>,
    pub imports: std::collections::BTreeMap<String, super::Foreign>,
}

impl Scope {
    pub fn retain_root(&mut self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.numeric()
                && self.calls[0].args.is_empty()
                && (self.kernel.is_some()
                    || self.memory.as_ref().is_some_and(|m| m.owner == 0)
                    || self.calls.iter().any(|call| call
                        .args
                        .iter()
                        .any(|a| matches!(a, Operand::Borrow { owner: 0, .. })))),
            "application lifetime needs a zero-argument constructor and a numeric operation using its handle"
        );
        let root = self
            .releases
            .iter_mut()
            .find(|r| r.owner == 0)
            .ok_or_else(|| anyhow::anyhow!("missing root release"))?;
        root.lifetime = Lifetime::Application;
        Ok(())
    }
    pub fn retained(&self) -> Option<&Release> {
        self.releases
            .iter()
            .find(|r| r.lifetime == Lifetime::Application)
    }
    pub fn input(&mut self, ty: Type) -> Operand {
        self.inputs.push(ty);
        Operand::Input(self.inputs.len() - 1)
    }
    pub fn numeric(&self) -> bool {
        self.callback.is_none()
            && self.inputs.len() <= 8
            && self.inputs.iter().all(|ty| matches!(ty, Type::Number(_)))
            && (self.kernel.is_some()
                || self.memory.is_some()
                || matches!(self.calls[self.output].result, Type::Number(_)))
    }
}
