//! Borrow a record for one bounded native transform. Only measured fields
//! become expression operands. The owner's address never becomes a number.
use super::*;
use foreign::{Extent, Kernel, Layout, Scalar};

const FAIL: &str = "Lbranch_fail";
const MAX_EXACT: u64 = (1 << 53) - 1;

impl Emitter {
    pub(super) fn memory_atom(&mut self) -> Result<Ty> {
        let mut name = self.peek().to_owned();
        self.pos += 1;
        if self.eat("(") {
            ensure!(
                self.imports.contains_key(&name)
                    || matches!(name.as_str(), "sqrt" | "abs" | "min" | "max" | "pow"),
                "unsupported kernel function {name}"
            );
            return self.call(&name);
        }
        if self.eat(".") {
            name.push('.');
            name += self.peek();
            self.pos += 1;
        }
        let ops = self
            .memory
            .as_ref()
            .and_then(|m| m.get(&name))
            .with_context(|| format!("unknown kernel operand {name}"))?;
        self.code.extend_from_slice(ops);
        Ok(Real)
    }
    fn formula(&mut self, expr: &str) -> Result<()> {
        self.tokens = lex(expr)?;
        self.pos = 0;
        for t in &mut self.tokens {
            if t.starts_with(|c: char| c.is_ascii_digit()) && !t.contains(['.', 'e', 'E']) {
                t.push_str(".0");
            }
        }
        self.value(Real)?;
        ensure!(
            self.pos == self.tokens.len(),
            "unexpected token in kernel: {}",
            self.peek()
        );
        Ok(())
    }
}

fn address(l: &Layout) -> Code {
    let mut code = vec![Binary(IntOp::Add, 9, INPUT, Imm(l.offset as u64))];
    if matches!(l.extent, Extent::Counted { .. }) {
        code.push(Load(9, 9, Bytes(0)));
    }
    if l.extent != Extent::Single {
        code.extend([Copy(10, Imm(l.stride as u64)), MulAdd(9, ARENA, 10, 9)]);
    }
    if l.member_offset != 0 {
        code.push(Binary(IntOp::Add, 9, 9, Imm(l.member_offset as u64)));
    }
    code
}

fn read(l: &Layout) -> Code {
    let mut code = address(l);
    code.push(ForeignLoad(l.scalar));
    if matches!(l.scalar, Scalar::F32 | Scalar::F64) {
        code.push(CheckFinite(0, FAIL.into()));
    } else {
        if l.scalar == Scalar::Size {
            code.extend([Compare(0, Imm(MAX_EXACT)), Branch(Cond::Above, FAIL.into())]);
        }
        code.extend([ToFloat(0, 0), FloatBits(0, 0)]);
    }
    code
}

fn write(l: &Layout) -> Code {
    let mut code = vec![];
    match l.scalar {
        Scalar::F64 => (),
        Scalar::F32 => code.extend([
            Binary(IntOp::Shl, 9, 0, Imm(1)),
            Compare(9, Imm(f64::from(f32::MAX).to_bits() << 1)),
            Branch(Cond::Above, FAIL.into()),
        ]),
        scalar => {
            let (min, max) = match scalar {
                Scalar::U8 => (0, 255),
                Scalar::U32 => (0, u32::MAX as u64),
                Scalar::I32 => (i32::MIN as i64 as u64, i32::MAX as u64),
                Scalar::Size => (0, MAX_EXACT),
                _ => unreachable!(),
            };
            code.extend([
                FromBits(0, 0),
                ToInt(0, 0),
                ToFloat(1, 0),
                CompareFloat(0, Some(1)),
                Branch(Cond::Ne, FAIL.into()),
                Compare(0, Imm(min)),
                Branch(Cond::Lt, FAIL.into()),
                Compare(0, Imm(max)),
                Branch(Cond::Gt, FAIL.into()),
            ]);
        }
    }
    code.extend(address(l));
    code.push(ForeignStore(l.scalar));
    code
}

fn extent(l: &Layout, dst: Slot) -> Code {
    match l.extent {
        Extent::Single => vec![Copy(dst, Imm(1))],
        Extent::Inline(n) => vec![Copy(dst, Imm(n as u64))],
        Extent::Counted { offset, .. } => vec![
            Binary(IntOp::Add, 9, INPUT, Imm(offset as u64)),
            Load(dst, 9, Bytes(0)),
        ],
    }
}

impl Kernel {
    /// Input and length hold the root and argument vector. Index, bound and
    /// accumulator use slots preserved across calls to library functions.
    pub fn code(&self, name: &str) -> Result<Code> {
        let t = &self.transform;
        let mut operands = BTreeMap::from([
            ("i".into(), vec![ToFloat(0, ARENA), FloatBits(0, 0)]),
            ("acc".into(), vec![Copy(0, Reg(FUEL))]),
        ]);
        for (i, p) in t.params.iter().enumerate() {
            operands.insert(p.clone(), vec![Load(0, LENGTH, Bytes(i * 8))]);
        }
        let mut code = vec![
            MemoryEntry(name.into()),
            Copy(ARENA, Imm(0)),
            Copy(FUEL, Imm(0)),
        ];
        code.extend(extent(&self.fields[&t.over], LIMIT));
        code.extend([
            IfZero(LIMIT, "Lbranch_end".into()),
            Compare(LIMIT, Imm(1_000_000)),
            Branch(Cond::Above, FAIL.into()),
        ]);
        for (path, l) in &self.fields {
            ensure!(
                l.stride <= isize::MAX as usize / 1_000_000,
                "kernel stride too large"
            );
            if l.extent != Extent::Single {
                code.extend(extent(l, 10));
                code.extend([Compare(10, Reg(LIMIT)), Branch(Cond::Below, FAIL.into())]);
                if matches!(l.extent, Extent::Counted { .. }) {
                    code.extend([
                        Binary(IntOp::Add, 9, INPUT, Imm(l.offset as u64)),
                        Load(9, 9, Bytes(0)),
                        IfZero(9, FAIL.into()),
                    ]);
                }
            }
            operands.insert(path.clone(), read(l));
        }
        code.push(Label("Lbranch_loop".into()));
        let mut e = Emitter {
            memory: Some(operands),
            imports: self.imports.clone(),
            code,
            ..Default::default()
        };
        for u in &t.updates {
            e.formula(&u.expr)?;
            e.code.extend(write(&self.fields[&u.field]));
        }
        e.formula(&t.result)?;
        for op in &mut e.code {
            match op {
                Branch(_, l) | CheckFinite(_, l) | IfZero(_, l) if !l.starts_with("Lbranch") => {
                    *l = FAIL.into()
                }
                CheckProduct(..) | CheckDivision(..) => {
                    anyhow::bail!("use floating operands for kernel arithmetic")
                }
                _ => (),
            }
        }
        e.code.extend([
            Copy(FUEL, Reg(0)),
            Binary(IntOp::Add, ARENA, ARENA, Imm(1)),
            Compare(ARENA, Reg(LIMIT)),
            Branch(Cond::Below, "Lbranch_loop".into()),
            Label("Lbranch_end".into()),
            Copy(0, Reg(FUEL)),
            Copy(1, Imm(0)),
            Finish,
            Label(FAIL.into()),
            Copy(0, Imm(f64::NAN.to_bits())),
            Copy(1, Imm(0)),
            Finish,
        ]);
        Ok(e.code)
    }
}
