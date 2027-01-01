//! A register IR shared by the typed frontend and the legacy operation reader.
//! Each function has integer and f64 temporaries. Slots 0..7 carry argument
//! words, 0..2 carry results. Runtime state lives across internal calls.
//! Frames, spills, argument placement and native symbols belong to the target.
pub(crate) mod application;
pub mod collection;
pub mod compute;
pub mod evolution;
pub mod foreign;
pub mod gpu;
pub mod graphics;
pub mod physics;
#[derive(Debug, Clone, Copy, PartialEq, serde::Serialize, serde::Deserialize)]
pub enum Width {
    F32,
    F64,
}

/// Module declaration shared by command adapters and native expressions.
/// Parameter names are retained because they inform buffer/length pairing.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Prototype {
    pub result: String,
    pub args: Vec<(String, String)>,
}

/// Public C prototype resolved from the pinned header. Arguments and the
/// result travel as f64 bits in the IR, with conversion at the ABI boundary.
#[derive(Debug, Clone, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Foreign {
    pub name: String,
    pub symbol: String,
    pub params: Vec<Width>,
    pub result: Width,
}

pub type Slot = usize;
pub const INPUT: Slot = 16;
pub const LENGTH: Slot = 17;
pub const ARENA: Slot = 18;
pub const LIMIT: Slot = 19;
pub const FUEL: Slot = 20;
pub const DEPTH: Slot = 21;
pub const STATS: Slot = 22;
pub const DATA: Slot = 23;
pub const CONTEXT: Slot = 24;
pub const FRAME: Slot = 25;
pub const ZERO: Slot = 26;

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Value {
    Reg(Slot),
    Imm(u64),
}
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum IntOp {
    Add,
    Sub,
    AddFlags,
    SubFlags,
    Mul,
    HighMul,
    Div,
    UnsignedDiv,
    And,
    Or,
    Xor,
    Shl,
    Shr,
    SignedShr,
}
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum UnaryOp {
    Neg,
    NegFlags,
    Not,
    LeadingZeros,
    ReverseBits,
}
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum FloatOp {
    Add,
    Sub,
    Mul,
    Div,
    Min,
    Max,
}
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Cond {
    Eq,
    Ne,
    Lt,
    Le,
    Gt,
    Ge,
    Below,
    Above,
    AtLeast,
    AtMost,
    Overflow,
    NoOverflow,
    Negative,
    NonNegative,
}
#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Offset {
    Bytes(usize),
    Index(Slot),
}
#[derive(Debug, Clone, PartialEq)]
pub enum Inst {
    // Public entry points and the two-word result ABI.
    Scalar(String),
    Array(String),
    Run(u64),
    MemoryEntry(String),
    /// The checked address is in slot 9. Slot 0 carries the extended word or f64 bits.
    ForeignLoad(foreign::Scalar),
    ForeignStore(foreign::Scalar),
    Finish,
    Return,
    // Internal calls share the runtime state. External helpers return status.
    Label(String),
    Jump(String),
    Branch(Cond, String),
    IfZero(Slot, String),
    IfNonzero(Slot, String),
    Call(String),
    ForeignCall(Foreign),
    CallHelper {
        name: String,
        nested: bool,
    },
    Resize(Slot, usize),
    Enter(usize),
    Leave,
    Resume,
    Push(Slot),
    Pop(Slot),
    LocalLoad(Slot, usize),
    LocalStore(Slot, usize),
    Load(Slot, Slot, Offset),
    Store(Slot, Slot, Offset),
    StoreByte(Slot, Slot, Slot),
    Copy(Slot, Value),
    ReplaceLow16(Slot, u16),
    Unary(UnaryOp, Slot, Slot),
    Binary(IntOp, Slot, Slot, Value),
    MulAdd(Slot, Slot, Slot, Slot),
    MulSub(Slot, Slot, Slot, Slot),
    // Only comparisons and operations marked Flags change the condition state.
    Compare(Slot, Value),
    CompareSum(Slot, Value),
    Test(Slot, Value),
    CheckProduct(Slot, Slot),
    CheckDivision(Slot, Slot),
    Select(Slot, Slot, Slot, Cond),
    Bool(Slot, Cond),
    ToFloat(Slot, Slot),
    ToInt(Slot, Slot),
    FloatBits(Slot, Slot),
    FromBits(Slot, Slot),
    Float(FloatOp, Slot, Slot, Slot),
    Sqrt(Slot, Slot),
    CompareFloat(Slot, Option<Slot>),
    CheckFinite(Slot, String),
}
pub type Code = Vec<Inst>;
