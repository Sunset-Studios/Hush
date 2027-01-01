//! Bounded structured control flow in a single assignment. Both arms are
//! checked at compile time, but only the selected arm runs on the GPU.
use super::*;

#[derive(Clone, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum Program {
    Straight(Expr),
    Branch {
        #[serde(rename = "if")]
        test: Expr,
        #[serde(rename = "then")]
        yes: Box<Program>,
        #[serde(rename = "else")]
        no: Box<Program>,
    },
    Loop {
        init: Expr,
        #[serde(rename = "while")]
        test: Expr,
        limit: u32,
        next: Box<Program>,
    },
}
impl Program {
    pub(super) fn visit(&self, weight: usize, visit: &mut impl FnMut(&Expr, usize)) {
        match self {
            Self::Straight(e) => visit(e, weight),
            Self::Branch { test, yes, no } => {
                visit(test, weight);
                yes.visit(weight, visit);
                no.visit(weight, visit);
            }
            Self::Loop {
                init,
                test,
                limit,
                next,
            } => {
                visit(init, weight);
                let repeated = weight.saturating_mul(*limit as usize);
                visit(test, repeated);
                next.visit(repeated, visit);
            }
        }
    }

    pub(super) fn emit(
        &self,
        code: &mut String,
        name: &str,
        ty: Scalar,
        env: &Env,
        depth: u32,
        work: u32,
    ) -> Result<()> {
        ensure!(
            depth <= 5 && work <= 64,
            "control flow exceeds nesting or iteration budget"
        );
        match self {
            Self::Straight(expr) => writeln!(code, "{name}={};", expression(expr, env, ty)?)?,
            Self::Branch { test, yes, no } => {
                writeln!(code, "if({}){{", expression(test, env, Bool)?)?;
                yes.emit(code, name, ty, env, depth + 1, work)?;
                code.push_str("}else{\n");
                no.emit(code, name, ty, env, depth + 1, work)?;
                code.push_str("}\n");
            }
            Self::Loop {
                init,
                test,
                limit,
                next,
            } => {
                ensure!((1..=64).contains(limit), "loop limit must be 1–64");
                let step = format!("step{depth}");
                writeln!(
                    code,
                    "{name}={};for(uint {step}=0;{step}<{limit}u;{step}++){{",
                    expression(init, env, ty)?
                )?;
                let mut scope = env.clone();
                scope.insert("acc".into(), (ty, name.into()));
                scope.insert("step".into(), (F32, format!("float({step})")));
                writeln!(code, "if(!({}))break;", expression(test, &scope, Bool)?)?;
                next.emit(code, name, ty, &scope, depth + 1, work * limit)?;
                code.push_str("}\n");
            }
        }
        Ok(())
    }
}
