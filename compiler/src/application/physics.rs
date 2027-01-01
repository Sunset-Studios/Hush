use super::*;
use crate::ir::physics::Scene;
use canvas::{Circle, Collection, Expr};
use std::collections::BTreeMap;

impl Scene {
    fn collections(&self) -> BTreeMap<String, Collection> {
        let group = |count, fields: &[&str]| Collection {
            ids: vec![],
            count,
            init: fields
                .iter()
                .map(|&name| (name.into(), Expr::Number(0.into())))
                .collect(),
            update: Default::default(),
            actions: Default::default(),
            draw: vec![],
            circles: vec![],
            space: None,
        };
        let circle = |color: &str| Circle {
            x: "x".into(),
            y: "y".into(),
            radius: self.radius as f64,
            color: color.into(),
        };
        let velocity = format!("vy + ({:?}) * dt", self.gravity);
        let mut bodies = group(self.bodies.len(), &["x", "y", "vx", "vy"]);
        bodies.update = BTreeMap::from([
            ("x".into(), Expr::Text("x + vx * dt".into())),
            ("y".into(), Expr::Text(format!("y + ({velocity}) * dt"))),
            ("vy".into(), Expr::Text(velocity)),
        ]);
        bodies.actions.insert(
            "push".into(),
            BTreeMap::from([("vx".into(), Expr::Text("vx + value".into()))]),
        );
        bodies.circles.push(circle("ffbd57"));
        let mut groups = BTreeMap::from([("bodies".into(), bodies)]);
        if !self.obstacles.is_empty() {
            let mut obstacles = group(self.obstacles.len(), &["x", "y"]);
            obstacles.circles.push(circle("55d7c3"));
            groups.insert("obstacles".into(), obstacles);
        }
        if !self.constraints.is_empty() {
            groups.insert(
                "constraints".into(),
                group(self.constraints.len(), &["length"]),
            );
        }
        groups
    }

    pub(super) fn expand(self) -> Result<canvas::Plan> {
        Ok(canvas::Plan {
            particles: None,
            dispatch: None,
            width: self.width,
            height: self.height,
            background: "101a2a".into(),
            imports: Default::default(),
            layout: canvas::Layout::Named {
                collections: self.collections(),
                physics: Some(self),
            },
        })
    }

    pub(super) fn emit(
        &self,
        groups: &BTreeMap<String, canvas::Collection>,
        k: &canvas::Kernels,
    ) -> Result<String> {
        ensure!(
            serde_json::to_value(groups)? == serde_json::to_value(self.collections())?,
            "physics collection schema changed"
        );
        let start = |name: &str| k.collections.get(name).map_or(0, |layout| layout.start);
        let joints = self.resolve([start("bodies"), start("obstacles"), start("constraints")])?;
        let mut data = format!(
            "const X:usize={}; const Y:usize={}; const VX:usize={}; const VY:usize={}; const LENGTH_SLOT:usize={}; const RADIUS:f64={}.0;\n",
            k.slot("x")?,
            k.slot("y")?,
            k.slot("vx")?,
            k.slot("vy")?,
            if joints.is_empty() {
                0
            } else {
                k.slot("length")?
            },
            self.radius
        );
        data += &format!(
            "const MOVING:usize={};const BODY_START:usize={};",
            self.bodies.len(),
            start("bodies")
        );
        data += "const DISKS:&[Disk]=&[";
        let mut bodies = self.bodies.iter().enumerate().collect::<Vec<_>>();
        bodies.sort_by_key(|(_, b)| &b.id);
        for (i, b) in bodies {
            data += &format!(
                "Disk{{id:{:?},row:{},fixed:false,initial:{:?}}},",
                b.id,
                start("bodies") + i,
                [b.x, b.y, b.vx, b.vy]
            );
        }
        let mut obstacles = self.obstacles.iter().enumerate().collect::<Vec<_>>();
        obstacles.sort_by_key(|(_, o)| &o.id);
        for (i, o) in obstacles {
            data += &format!(
                "Disk{{id:{:?},row:{},fixed:true,initial:{:?}}},",
                o.id,
                start("obstacles") + i,
                [o.x, o.y, 0., 0.]
            );
        }
        data += "];\nconst RODS:&[Rod]=&[";
        let mut rods = joints.iter().zip(&self.constraints).collect::<Vec<_>>();
        rods.sort_by_key(|(_, c)| &c.id);
        for (joint, c) in rods {
            data += &format!(
                "Rod{{id:{:?},row:{},a:{},b:{},length:{:?}}},",
                c.id, joint.row, joint.a, joint.b, c.length
            );
        }
        Ok(data + "];\n" + include_str!("physics.rs.in"))
    }
}
