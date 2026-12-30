//! One checked foreign operation. Value IDs index earlier calls. Owned values
//! stay live until the output is copied and the common exit runs the releases.
use super::Prototype;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub enum Scalar {
    I32,
    U32,
    Size,
    F32,
    F64,
}

impl Scalar {
    pub fn parse(ty: &str) -> Option<Self> {
        match ty {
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

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Scope {
    pub inputs: Vec<Type>,
    pub calls: Vec<Call>,
    pub callback: Option<Callback>,
    pub output: usize,
    pub releases: Vec<Release>,
}

impl Scope {
    pub fn retain_root(&mut self) -> anyhow::Result<()> {
        anyhow::ensure!(
            self.numeric()
                && self.calls[0].args.is_empty()
                && self.calls.iter().any(|call| call
                    .args
                    .iter()
                    .any(|a| matches!(a, Operand::Borrow { owner: 0, .. }))),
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
            && matches!(self.calls[self.output].result, Type::Number(_))
    }
}
