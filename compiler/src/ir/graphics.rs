//! Checked graphics resource bindings for native collection passes.
//! The target is transient. Only the scalar instance rows enter checkpoints.
use anyhow::{Result, ensure};
use serde::{Deserialize, Serialize};

#[derive(Clone, Serialize, Deserialize)]
pub enum Format {
    Bgra8Unorm,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Target {
    pub width: usize,
    pub height: usize,
    pub format: Format,
}
#[derive(Clone, Serialize, Deserialize)]
pub struct InstanceBuffer {
    pub rows: usize,
    pub stride_f64: usize,
}
#[derive(Clone, Copy, Serialize, Deserialize)]
pub struct Field(pub usize);

#[derive(Debug, Clone, Copy, Serialize, Deserialize)]
pub enum Operand {
    Literal(f64),
    Call(usize),
    Uniform(f64, f64),
}
impl Operand {
    pub fn emit(&self) -> String {
        format!("Op::{self:?}")
    }
}
#[derive(Clone, Serialize, Deserialize)]
pub enum Draw {
    Dispatch(super::compute::Dispatch),
    Particles(super::compute::ParticlePipeline),
    // Scalar calls refer to the same verified callback table used by native updates.
    Rows {
        start: usize,
        count: usize,
        disks: Vec<([Field; 2], u32, [u8; 3])>,
        rects: Vec<([Operand; 4], [u8; 3])>,
    },
    Rect {
        origin: [i32; 2],
        extent: [u32; 2],
        color: [u8; 3],
    },
    Disks {
        visible: Field,
        center: [Field; 2],
        radius: u32,
        highlighted: Field,
        color: [u8; 3],
        highlight: [u8; 3],
    },
}
#[derive(Clone, Serialize, Deserialize)]
pub struct Pass {
    pub target: Target,
    pub instances: InstanceBuffer,
    pub clear: [u8; 3],
    pub draws: Vec<Draw>,
}

fn rgb([r, g, b]: [u8; 3]) -> u32 {
    u32::from_be_bytes([0, r, g, b])
}

impl Pass {
    pub fn validate(&self) -> Result<()> {
        let InstanceBuffer { rows, stride_f64 } = self.instances;
        ensure!(
            (32..=4096).contains(&self.target.width) && (32..=4096).contains(&self.target.height),
            "invalid target extent"
        );
        ensure!(
            (1..=32).contains(&rows) && (1..=16).contains(&stride_f64),
            "invalid instance buffer"
        );
        let mut count = 0;
        for draw in &self.draws {
            match *draw {
                Draw::Particles(ref d) => {
                    ensure!(self.draws.len() == 1, "particles must own the pass");
                    d.validate(self.target.width, self.target.height)?;
                }
                Draw::Dispatch(ref d) => {
                    ensure!(self.draws.len() == 1, "compute must own the pass");
                    d.words(self.clear)?;
                }
                Draw::Rows {
                    start,
                    count: n,
                    ref disks,
                    ref rects,
                } => {
                    ensure!(
                        start <= rows && n <= rows - start,
                        "invalid collection range"
                    );
                    for ([x, y], radius, _) in disks {
                        ensure!(
                            x.0 < stride_f64 && y.0 < stride_f64 && *radius <= 64,
                            "invalid disk binding"
                        );
                    }
                    for (args, _) in rects {
                        ensure!(
                            args.iter().all(|v| match v {
                                Operand::Literal(n) => n.is_finite(),
                                Operand::Call(id) => *id > 0,
                                Operand::Uniform(..) => false,
                            }),
                            "invalid rectangle operand"
                        );
                    }
                    count += n * (disks.len() + rects.len());
                }
                Draw::Rect { extent, .. } => {
                    ensure!(
                        extent.iter().all(|v| (1..=8192).contains(v)),
                        "invalid rectangle extent"
                    );
                    count += 1;
                }
                Draw::Disks {
                    visible,
                    center: [x, y],
                    radius,
                    highlighted,
                    ..
                } => {
                    ensure!(
                        [visible, x, y, highlighted]
                            .iter()
                            .all(|f| f.0 < stride_f64),
                        "invalid graphics field"
                    );
                    ensure!((1..=64).contains(&radius), "invalid disk radius");
                    count += rows;
                }
            }
            ensure!(count <= 33, "graphics command buffer exceeded");
        }
        Ok(())
    }

    // Lower to the same checked scalar/pointer frontend as application functions.
    pub fn lower_batch(&self) -> Result<String> {
        self.validate()?;
        let stride = self.instances.stride_f64;
        let mut code = String::from("double scene_draw(){");
        for draw in &self.draws {
            match *draw {
                Draw::Particles(_) | Draw::Dispatch(_) | Draw::Rows { .. } => {
                    anyhow::bail!("row operations use the canvas callback table")
                }
                Draw::Rect {
                    origin: [x, y],
                    extent: [w, h],
                    color,
                } => {
                    code += &format!(
                        "hc_word(1);hc_word({x});hc_word({y});hc_word({w});hc_word({h});hc_word({});",
                        rgb(color)
                    );
                }
                Draw::Disks {
                    visible,
                    center: [x, y],
                    radius,
                    highlighted,
                    color,
                    highlight,
                } => {
                    code += &format!(
                        "for(int j=1;j<length;j+={stride}){{ if(input[j+{}]){{hc_word(2);hc_word(input[j+{}]);hc_word(input[j+{}]);hc_word({radius});hc_word(0);if(input[j+{}]){{hc_word({});}}else{{hc_word({});}} }} }}",
                        visible.0,
                        x.0,
                        y.0,
                        highlighted.0,
                        rgb(highlight),
                        rgb(color)
                    );
                }
            }
        }
        code += "return 0.0;}";
        Ok(code)
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn bounds_before_lowering() {
        let mut pass = Pass {
            target: Target {
                width: 640,
                height: 360,
                format: Format::Bgra8Unorm,
            },
            instances: InstanceBuffer {
                rows: 32,
                stride_f64: 4,
            },
            clear: [0; 3],
            draws: vec![Draw::Disks {
                visible: Field(0),
                center: [Field(1), Field(2)],
                radius: 10,
                highlighted: Field(3),
                color: [0; 3],
                highlight: [255; 3],
            }],
        };
        assert!(pass.lower_batch().is_ok());
        pass.instances.stride_f64 = 3;
        assert!(pass.lower_batch().is_err());
        pass.instances.stride_f64 = 4;
        pass.draws.push(pass.draws[0].clone());
        assert!(pass.lower_batch().is_err());
        pass.draws.clear();
        pass.target.width = 4097;
        assert!(pass.lower_batch().is_err());
    }
}
