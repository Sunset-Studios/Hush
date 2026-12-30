use super::*;
use crate::ir::{Prototype as Function, foreign::*};
impl Function {
    fn callback(&self, name: &str, success: i32) -> Result<String> {
        ensure!(
            self.result == "int" && (2..=10).contains(&self.args.len()),
            "unsupported callback"
        );
        let mut params = vec![];
        let mut body = String::new();
        let mut context = None;
        for (i, (ty, _)) in self.args.iter().enumerate() {
            params.push(format!("{ty} a{i}"));
            if ty == "void*" {
                ensure!(context.replace(i).is_none(), "multiple callback contexts");
                continue;
            }
            if !body.is_empty() {
                body += "append(e,\",\");\n";
            }
            match ty.as_str() {
                "const char*" => body += &format!("quote(e,a{i});\n"),
                "int" | "double" | "float" | "unsigned int" => {
                    body += &format!("numeric(e,a{i});\n")
                }
                _ => anyhow::bail!("unsupported callback argument {ty}"),
            }
        }
        let ctx = context.context("callback missing context")?;
        Ok(format!(
            "static int event_{name}({}) {{\nEvents *e=a{ctx}; if(e->used) append(e,\",\"); append(e,\"[\");\n{body}append(e,\"]\");return e->failed ? {} : {success};\n}}\n",
            params.join(", "),
            i32::from(success == 0)
        ))
    }
}

impl Scalar {
    fn guard(self, x: &str) -> String {
        match self {
            Self::F64 => format!("!isfinite({x})"),
            Self::F32 => format!("!isfinite({x}) || fabs({x})>FLT_MAX"),
            _ => {
                let (lo, hi) = match self {
                    Self::U8 => ("0", "255"),
                    Self::I32 => ("INT_MIN", "INT_MAX"),
                    Self::U32 => ("0", "UINT_MAX"),
                    _ => ("0", "9007199254740991.0"),
                };
                format!("!isfinite({x}) || {x}<{lo} || {x}>{hi} || trunc({x})!={x}")
            }
        }
    }
}

impl Scope {
    fn storage(&self, name: &str) -> String {
        let Some(root) = self.retained() else {
            return String::new();
        };
        let Type::Owned(ty) = &self.calls[root.owner].result else {
            unreachable!()
        };
        format!(
            "#include <pthread.h>\nstatic pthread_mutex_t mutex_{name}=PTHREAD_MUTEX_INITIALIZER;\nstatic {ty} root_{name}=NULL;\nstatic void close_{name}(void) {{\n    {}(root_{name});\n    root_{name}=NULL;\n}}\n",
            root.symbol
        )
    }
    fn body(&self, name: &str) -> String {
        let mut declarations = String::new();
        let mut steps = String::new();
        for (i, call) in self.calls.iter().enumerate() {
            let mut args = vec![];
            for (j, arg) in call.args.iter().enumerate() {
                args.push(match *arg {
                    Operand::Input(k) => format!("input{k}"),
                    Operand::TextLength(k) => format!("strlen(v{k})"),
                    Operand::InputLength(k) => format!("strlen((const char*)input{k})"),
                    Operand::Value(k) | Operand::Borrow { owner: k, .. } => format!("v{k}"),
                    Operand::IntOut => {
                        declarations += &format!("int out{i}_{j}=0;\n");
                        format!("&out{i}_{j}")
                    }
                    Operand::Null => "NULL".into(),
                    Operand::Zero => "0".into(),
                    Operand::Callback => format!("event_{name}"),
                    Operand::Context => "&events".into(),
                });
            }
            let expr = format!("{}({})", call.symbol, args.join(", "));
            match &call.result {
                Type::Number(ty) => {
                    steps += &format!("{} v{i}={expr};\n", ty.c());
                    if matches!(ty, Scalar::F32 | Scalar::F64) {
                        steps += &format!("if(!isfinite(v{i})) goto done;\n");
                    }
                }
                Type::Owned(ty) if self.retained().is_some_and(|r| r.owner == i) => {
                    steps += &format!(
                        "if(pthread_mutex_lock(&mutex_{name})) return NAN;\nif(!root_{name}) {{\n    root_{name}={expr};\n    if(!root_{name}) goto done;\n    if(atexit(close_{name})) {{ close_{name}(); goto done; }}\n}}\n{ty} v{i}=root_{name};\n"
                    );
                }
                Type::Owned(ty) => {
                    declarations += &format!("{ty} v{i}=NULL;\n");
                    steps += &format!("v{i}={expr}; if(!v{i}) goto done;\n");
                }
                Type::BorrowedText => {
                    steps += &format!("const char *v{i}={expr}; if(!v{i}) goto done;\n")
                }
                Type::BorrowedBytes => unreachable!("bytes are input-only"),
            }
            if let Some(memory) = &self.memory
                && memory.owner == i
            {
                steps += &memory.emit(self.output);
            }
        }
        let out = format!("v{}", self.output);
        if let Some(cb) = &self.callback {
            steps += &format!(
                "if({out}!={} || events.failed) goto done;\nprintf(\"[%s]\\n\",events.text);\n",
                cb.success
            );
        } else if let Type::Number(ty) = self.calls[self.output].result {
            if self.numeric() {
                if ty == Scalar::Size {
                    steps += &format!("if({out}>9007199254740991ULL) goto done;\n");
                }
                steps += &format!("result=(double){out};\n");
            } else if ty == Scalar::Size {
                steps += &format!("printf(\"%zu\\n\",{out});\n");
            } else {
                steps += &format!("printf(\"%.17g\\n\",(double){out});\n");
            }
        } else if self.kernel.is_some() {
            let args = (0..self.inputs.len())
                .map(|i| format!("input{i},"))
                .collect::<String>();
            steps += &format!(
                "extern uint64_t hc_kernel_{name}(void*,const double*);\ndouble params[]={{ {args}0 }};\nuint64_t bits=hc_kernel_{name}(v0,params);\nmemcpy(&result,&bits,sizeof(result));\n"
            );
        } else if self.memory.is_none() {
            steps +=
                &format!("quote(&events,{out}); if(events.failed) goto done; puts(events.text);\n");
        }
        if !self.numeric() {
            steps += "status=0;\n";
        }
        steps += "done:\n";
        for r in &self.releases {
            if r.lifetime == Lifetime::Application {
                steps += &format!("pthread_mutex_unlock(&mutex_{name});\n");
                continue;
            }
            steps += &format!("if(v{0}) {1}(v{0});\n", r.owner, r.symbol);
        }
        declarations + &steps
    }

    pub(super) fn emit(&self, name: &str) -> Result<String> {
        let mut code =
            String::from("#include <stdint.h>\n#include <stddef.h>\n") + &self.storage(name);
        if let Some(cb) = &self.callback {
            code += &cb.prototype.callback(name, cb.reply)?;
        }
        let mut params = vec![];
        let mut args = vec![];
        let mut guard = String::new();
        let mut parse = String::new();
        for (i, ty) in self.inputs.iter().enumerate() {
            match ty {
                Type::Number(scalar) => {
                    params.push(format!("double a{i}"));
                    args.push(format!("a{i}"));
                    parse += &format!("double a{i}; if(!read_number(argv[{i}],&a{i})) return 2;\n");
                    let failure = if self.numeric() { "NAN" } else { "2" };
                    guard += &format!(
                        "if({}) return {failure};\n{} input{i}=({})a{i};\n",
                        scalar.guard(&format!("a{i}")),
                        scalar.c(),
                        scalar.c()
                    );
                }
                Type::BorrowedText => parse += &format!("const char *input{i}=argv[{i}];\n"),
                Type::BorrowedBytes => {
                    parse +=
                        &format!("const unsigned char *input{i}=(const unsigned char*)argv[{i}];\n")
                }
                Type::Owned(_) => unreachable!("owned handles cannot be external inputs"),
            }
        }
        let body = self.body(name);
        let entry = format!(
            "static int run_{name}(size_t argc,const char *const *argv) {{\nif(argc!={}) return 1;\n{parse}",
            self.inputs.len()
        );
        if self.numeric() {
            if params.is_empty() {
                params.push("void".into());
            }
            code += &format!(
                "double hc_scope_{name}({}) {{\n{guard}double result=NAN;\n{body}return result;\n}}\n",
                params.join(", ")
            );
            code += &format!(
                "{entry}double result=hc_scope_{name}({});\nif(!isfinite(result)) return 2;\nprintf(\"%.17g\\n\",result); return 0;\n}}\n",
                args.join(", ")
            );
        } else {
            code += &format!(
                "{entry}{guard}int status=2; Events events={{0}};\n{body}return status;\n}}\n"
            );
        }
        Ok(code)
    }
}
