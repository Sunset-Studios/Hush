//! The model may request named operations. Only the compiler chooses ABI
//! signatures, library candidates, SQL and native adapter source.
use super::*;
use std::collections::BTreeSet;

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
pub(super) enum Operation {
    #[serde(rename = "sdl2.window")]
    Window,
    #[serde(rename = "sqlite.save")]
    Save,
    #[serde(rename = "sqlite.load")]
    Load,
    #[serde(rename = "libpng.screenshot")]
    Screenshot,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Selection {
    operations: Vec<Operation>,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Lock {
    pub fingerprint: String,
    pub selection: Selection,
}

impl Selection {
    pub(super) fn validate(&self, plan: &canvas::Plan) -> Result<()> {
        let unique: BTreeSet<_> = self.operations.iter().copied().collect();
        ensure!(
            !unique.is_empty() && unique.len() == self.operations.len(),
            "expected unique supported native operations"
        );
        for op in unique {
            if let Some((command, _)) = op.command() {
                ensure!(
                    !plan.actions.contains_key(command),
                    "application action shadows native command {command}"
                );
            }
        }
        Ok(())
    }
}

impl Operation {
    fn command(self) -> Option<(&'static str, &'static str)> {
        match self {
            Self::Window => None,
            Self::Save => Some(("save", "self.save_state(path.unwrap_or(\"state.sqlite\"))")),
            Self::Load => Some(("load", "self.load_state(path.unwrap_or(\"state.sqlite\"))")),
            Self::Screenshot => Some((
                "screenshot",
                "self.write_png(path.unwrap_or(\"frame.png\"))",
            )),
        }
    }
}

pub(super) fn emit(lock: Option<&Lock>) -> Result<String> {
    use Operation::*;
    // Applications predating Features.md retain their optional window.
    let ops = lock.map_or(&[Window][..], |l| l.selection.operations.as_slice());
    let mut source = include_str!("bindings.rs.in").replace(
        "/* capabilities */",
        &format!("{:?}", serde_json::to_string(ops)?),
    );
    let mut commands = String::new();
    for op in ops {
        if let Some((name, body)) = op.command() {
            commands += &format!("{name:?}=>{body},\n");
        }
    }
    source = source.replace("/* commands */", &commands);
    if ops.contains(&Window) {
        source += include_str!("window.rs.in");
    } else {
        source += "fn window(_:Option<usize>)->Result<(),String>{Err(\"sdl2.window is not enabled\".into())}\n";
    }
    if ops.contains(&Save) || ops.contains(&Load) {
        source += include_str!("sqlite.rs.in");
    }
    if ops.contains(&Screenshot) {
        source += include_str!("png.rs.in");
    }
    Ok(source)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn only_declared_operations_are_resolvable() {
        for bad in [
            r#"{"operations":["sqlite.exec"]}"#,
            r#"{"operations":["sqlite.load"],"path":"foreign.so"}"#,
        ] {
            assert!(serde_json::from_str::<Selection>(bad).is_err());
        }
        let lock = Lock {
            fingerprint: String::new(),
            selection: Selection {
                operations: vec![Operation::Screenshot],
            },
        };
        let code = emit(Some(&lock)).unwrap();
        assert!(code.contains("png_image_write_to_memory"));
        assert!(!code.contains("sqlite3_open_v2") && !code.contains("SDL_Init"));
    }
}
