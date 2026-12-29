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
        let op = if store { "stur" } else { "ldur" };
        for lane in 0..ty.words() {
            let offset = slot + lane * 8;
            let register = reg + lane;
            if offset <= 256 {
                self.emit(&format!("{op} x{register}, [x29, #-{offset}]"));
            } else {
                self.emit(&format!(
                    "sub x15, x29, #{offset}\n    {op} x{register}, [x15]"
                ));
            }
        }
    }

    pub(super) fn push_value(&mut self, ty: Ty) {
        self.push();
        if ty == Vec3 {
            self.emit("stp x1, x2, [sp, #-16]!");
        }
    }

    pub(super) fn pop_left(&mut self, ty: Ty) {
        if ty == Vec3 {
            self.emit("ldp x10, x11, [sp], #16");
        }
        self.pop(9);
    }

    pub(super) fn vector_op(&mut self, op: &str, a: Ty, b: Ty) -> Result<Ty> {
        let inst = match op {
            "+" => "fadd",
            "-" => "fsub",
            "*" | "dot" => "fmul",
            "/" => "fdiv",
            "min" => "fmin",
            "max" => "fmax",
            _ => anyhow::bail!("invalid vector operation {op}"),
        };
        for (ty, base, dest) in [(a, 9, 0), (b, 0, 3)] {
            ensure!(matches!(ty, Int | Real | Vec3), "invalid vector operand");
            for i in 0..3 {
                let cvt = if ty == Int { "scvtf" } else { "fmov" };
                let source = base + if ty == Vec3 { i } else { 0 };
                self.emit(&format!("{cvt} d{}, x{source}", dest + i));
            }
        }
        for i in 0..3 {
            self.emit(&format!("{inst} d{i}, d{i}, d{}", 3 + i));
        }
        if op == "dot" {
            self.emit("fadd d0, d0, d1\n    fadd d0, d0, d2");
            self.finite();
            return Ok(Real);
        }
        self.vector_result();
        Ok(Vec3)
    }

    fn vector_result(&mut self) {
        for i in 0..3 {
            self.emit(&format!("fmov x{i}, d{i}\n    ubfx x10, x{i}, #52, #11\n    cmp x10, #2047\n    b.eq Lnonfinite"));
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
                    self.emit("mov x2, x0");
                    self.pop(1);
                    self.pop(0);
                } else {
                    self.emit("mov x1, x0\n    mov x2, x0");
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
                self.emit("fmov d0, x0\n    fmov d1, x1\n    fmov d2, x2\n    fmul d3, d0, d0\n    fmul d4, d1, d1\n    fadd d3, d3, d4\n    fmul d4, d2, d2\n    fadd d3, d3, d4\n    fsqrt d3, d3\n    fmov x10, d3\n    ubfx x10, x10, #52, #11\n    cmp x10, #2047\n    b.eq Lnonfinite\n    fdiv d0, d0, d3\n    fdiv d1, d1, d3\n    fdiv d2, d2, d3");
                self.vector_result();
            }
            _ => unreachable!(),
        }
        self.need(")")?;
        Ok(Vec3)
    }
}
