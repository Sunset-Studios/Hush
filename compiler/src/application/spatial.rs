use super::*;
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Plan {
    width: usize,
    height: usize,
    population: usize,
    radius: f64,
    color: String,
    range: f64,
    #[serde(rename = "move")]
    motion: String,
    force: String,
    impact: String,
}

impl Plan {
    fn validate(&self) -> Result<()> {
        ensure!(
            (32..=4096).contains(&self.width) && (32..=4096).contains(&self.height),
            "canvas sides must be 32–4096 pixels"
        );
        ensure!(
            (1..=250000).contains(&self.population)
                && (0.5..=12.0).contains(&self.radius)
                && (0.0..=8192.0).contains(&self.range),
            "invalid population, radius or interaction range"
        );
        ensure!(
            self.color.trim_start_matches('#').len() == 6
                && self
                    .color
                    .trim_start_matches('#')
                    .bytes()
                    .all(|b| b.is_ascii_hexdigit()),
            "expected a six-digit foreground color"
        );
        Ok(())
    }

    pub(super) fn source(&self) -> Result<pointers::Source> {
        self.validate()?;
        let motion = expression(&self.motion, &["x", "v", "dt"])?;
        let force = expression(&self.force, &["d"])?;
        let impact = expression(&self.impact, &["u"])?;
        let run = format!(
            "double run() {{
            if (input[0] == 1) {{ double d=input[1]; return {force}; }}
            if (input[0] == 2) {{ double u=input[1]; return {impact}; }}
            double x=input[1]; double v=input[2]; double dt=input[3];
            return {motion};
        }}"
        );
        Ok(pointers::Source {
            definitions: Documents::from([("run".into(), run)]),
            workers: 1,
            shared: None,
            data: vec![],
            tests: vec![(
                vec![0, 5, 2, 0].into_iter().map(Number::from).collect(),
                vec![5.into()],
            )],
        })
    }

    pub fn runtime(&self) -> Result<String> {
        let rgb = u32::from_str_radix(self.color.trim_start_matches('#'), 16)?;
        Ok(template(include_str!("spatial.rs.in"))
            .replace(
                "/* canvas */",
                &format!("({}, {})", self.width, self.height),
            )
            .replace("/* population */", &self.population.to_string())
            .replace("/* radius */", &format!("{:?}", self.radius))
            .replace("/* range */", &format!("{:?}", self.range))
            .replace(
                "/* contact */",
                &(self.impact.trim().parse::<f64>() != Ok(0.0)).to_string(),
            )
            .replace("/* color */", &format!("{:?}", &rgb.to_be_bytes()[1..])))
    }
}
