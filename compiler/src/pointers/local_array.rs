//! Fixed local arrays occupy contiguous frame words. They cannot decay into
//! pointers, escape the function or alias the shared arena.
use super::*;
impl Emitter {
    pub(super) fn array_declaration(&mut self, name: String, ty: Ty) -> Result<()> {
        let count = self
            .peek()
            .parse::<usize>()
            .context("array size must be a positive integer literal")?;
        self.pos += 1;
        self.need("]")?;
        ensure!(
            count > 0 && count <= 510 / ty.words(),
            "invalid local array size"
        );
        let slot = self.declare(name, ty)?;
        let stride = ty.words() * 8;
        let end = slot + count * stride - 8;
        ensure!(end <= 4080, "array exceeds stack frame");
        self.frame_bytes = self.frame_bytes.max(end);
        self.locals.last_mut().unwrap().3 = Some(count);
        // Clear before evaluating any initializers, including on loop re-entry.
        self.emit(Binary(IntOp::Sub, 9, FRAME, Imm((end) as u64)));
        for offset in (0..count * stride).step_by(8) {
            self.emit(Store(ZERO, 9, Bytes(offset)));
        }
        if self.eat("=") {
            self.need("{")?;
            let mut i = 0;
            while !self.eat("}") {
                ensure!(i < count, "too many array initializers");
                self.value(ty)?;
                self.emit(Binary(IntOp::Sub, 9, FRAME, Imm((end - i * stride) as u64)));
                self.element(true, ty);
                i += 1;
                if !self.eat(",") {
                    self.need("}")?;
                    break;
                }
            }
        }
        Ok(())
    }
    fn element(&mut self, store: bool, ty: Ty) {
        let op = if store { Store } else { Load };
        for i in 0..ty.words() {
            self.emit(op(i, 9, Bytes(8 * i)));
        }
    }
    pub(super) fn array_access(
        &mut self,
        slot: usize,
        ty: Ty,
        count: usize,
        assign: bool,
    ) -> Result<Ty> {
        if self.eat(".") {
            self.need("length")?;
            self.emit(Copy(0, Imm((count) as u64)));
            return Ok(Int);
        }
        self.need("[")?;
        ensure!(self.expr(0)? == Int, "integer array index required");
        self.need("]")?;
        let stride = ty.words() * 8;
        let end = slot + count * stride - 8;
        self.emit(Compare(0, Imm((count) as u64)));
        self.emit(Branch(Cond::AtLeast, "Lbounds".into()));
        self.emit(Copy(9, Imm((stride) as u64)));
        self.emit(Binary(IntOp::Mul, 0, 0, Reg(9)));
        self.emit(Binary(IntOp::Sub, 9, FRAME, Imm((end) as u64)));
        self.emit(Binary(IntOp::Add, 9, 9, Reg(0)));
        if assign && matches!(self.peek(), "=" | "+=" | "-=" | "*=" | "/=" | "++" | "--") {
            let op = self.peek().to_owned();
            self.pos += 1;
            self.emit(Push(9));
            if op == "=" {
                self.value(ty)?;
            } else {
                self.element(false, ty);
                self.push_value(ty);
                let rhs = if op.ends_with('=') {
                    self.expr(0)?
                } else {
                    self.emit(Copy(0, Imm(1)));
                    Int
                };
                self.pop_left(ty);
                ensure!(
                    self.binary(&op[..1], ty, rhs)? == ty,
                    "invalid array update"
                );
            }
            self.pop(9);
            self.element(true, ty);
        } else {
            self.element(false, ty);
        }
        Ok(ty)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn program(body: &str) -> Source {
        Source {
            definitions: Documents::from([("code".into(), body.into())]),
            data: vec![],
            workers: 1,
            shared: None,
            tests: vec![],
        }
    }
    #[test]
    fn sizes_indices_and_scopes() {
        for body in [
            "int a[0];",
            "int a[length];",
            "int a[511];",
            "int a[2]={1,2,3};",
            "int a[2]; a[0.5]=2;",
            "{int a[2];} a[1]=1;",
            "int a[3]; int b=a;",
        ] {
            assert!(
                program(&format!("int run(){{{body}return 0;}}"))
                    .compile()
                    .is_err(),
                "{body}"
            );
        }
    }
    #[test]
    fn native_array_frames_and_faults() {
        use crate::{native, target::Target};
        let Ok(target) = Target::select("host", true) else {
            return;
        };
        let code = "int f(int i){int a[3]={4,5};a[2]=1;if(i>0)a[2]+=f(i-1);return a[2];}
        int run(){int a[3]={3,2}; int i=input[0]; a[i]+=f(3);return a[i]+a.length;}";
        let (asm, runtime) = program(code).compile().unwrap();
        for enabled in [false, true] {
            let ir = if enabled {
                crate::optimize::optimize(&asm)
            } else {
                asm.clone()
            };
            let tmp = tempfile::tempdir().unwrap();
            let dir = tmp.path();
            std::fs::write(dir.join("run.s"), target.emit(&ir, enabled).unwrap()).unwrap();
            target.assemble(dir, "run").unwrap();
            native::link_program(dir, &[], &[], &runtime, true).unwrap();
            native::check(dir, "run [0] [10]\nrun [1] [9]\nrun [2] [7]\n").unwrap();
            for i in [-1, 3] {
                let e = native::check(dir, &format!("run [{i}] [0]\n")).unwrap_err();
                assert!(e.to_string().contains("bounds"), "{e}");
            }
        }
    }
}
