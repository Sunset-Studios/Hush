//! A vector value occupies three consecutive integer registers holding f64 bits.
//! No arena allocations or aliases. Local lanes occupy consecutive stack words.
use super::*;

impl Ty {
    pub(super) fn words(self) -> usize {
        if self == Vec3 { 3 } else { 1 }
    }
}

impl Emitter {
    pub(super) fn transfer(&mut self, store: bool, reg: usize, slot: usize, ty: Ty) {
        let op = if store { LocalStore } else { LocalLoad };
        for lane in 0..ty.words() {
            self.emit(op(reg + lane, slot + lane * 8));
        }
    }

    pub(super) fn push_value(&mut self, ty: Ty) {
        self.push();
        if ty == Vec3 {
            self.emit(Push(1));
            self.emit(Push(2));
        }
    }

    pub(super) fn pop_left(&mut self, ty: Ty) {
        if ty == Vec3 {
            self.emit(Pop(11));
            self.emit(Pop(10));
        }
        self.pop(9);
    }

    pub(super) fn vector_op(&mut self, op: &str, a: Ty, b: Ty) -> Result<Ty> {
        let inst = match op {
            "+" => FloatOp::Add,
            "-" => FloatOp::Sub,
            "*" | "dot" => FloatOp::Mul,
            "/" => FloatOp::Div,
            "min" => FloatOp::Min,
            "max" => FloatOp::Max,
            _ => anyhow::bail!("invalid vector operation {op}"),
        };
        for (ty, base, dest) in [(a, 9, 0), (b, 0, 3)] {
            ensure!(matches!(ty, Int | Real | Vec3), "invalid vector operand");
            for i in 0..3 {
                let cvt = if ty == Int { ToFloat } else { FromBits };
                let source = base + if ty == Vec3 { i } else { 0 };
                self.emit(cvt(dest + i, source));
            }
        }
        for i in 0..3 {
            self.emit(Float(inst, i, i, 3 + i));
        }
        if op == "dot" {
            self.emit(Float(FloatOp::Add, 0, 0, 1));
            self.emit(Float(FloatOp::Add, 0, 0, 2));
            self.finite();
            return Ok(Real);
        }
        self.vector_result();
        Ok(Vec3)
    }

    fn vector_result(&mut self) {
        for i in 0..3 {
            self.emit(FloatBits(i, i));
            self.check_finite(i);
        }
    }

    pub(super) fn vector_call(&mut self, name: &str) -> Result<Ty> {
        match name {
            "vec3" => {
                self.value(Real)?;
                if self.eat(",") {
                    self.push();
                    self.value(Real)?;
                    self.push();
                    self.need(",")?;
                    self.value(Real)?;
                    self.emit(Copy(2, Reg(0)));
                    self.pop(1);
                    self.pop(0);
                } else {
                    self.emit(Copy(1, Reg(0)));
                    self.emit(Copy(2, Reg(0)));
                }
            }
            "dot" => {
                self.value(Vec3)?;
                self.push_value(Vec3);
                self.need(",")?;
                self.value(Vec3)?;
                self.need(")")?;
                self.pop_left(Vec3);
                return self.vector_op("dot", Vec3, Vec3);
            }
            "normalize" => {
                self.value(Vec3)?;
                self.emit(FromBits(0, 0));
                self.emit(FromBits(1, 1));
                self.emit(FromBits(2, 2));
                self.emit(Float(FloatOp::Mul, 3, 0, 0));
                self.emit(Float(FloatOp::Mul, 4, 1, 1));
                self.emit(Float(FloatOp::Add, 3, 3, 4));
                self.emit(Float(FloatOp::Mul, 4, 2, 2));
                self.emit(Float(FloatOp::Add, 3, 3, 4));
                self.emit(Sqrt(3, 3));
                self.emit(FloatBits(10, 3));
                self.check_finite(10);
                self.emit(Float(FloatOp::Div, 0, 0, 3));
                self.emit(Float(FloatOp::Div, 1, 1, 3));
                self.emit(Float(FloatOp::Div, 2, 2, 3));
                self.vector_result();
            }
            _ => unreachable!(),
        }
        self.need(")")?;
        Ok(Vec3)
    }
}
