use anyhow::{Context, Result, ensure};
use std::{fs, io::Write, path::Path};

const PROJECT: &str = include_str!("../templates/Project.md");
const GOAL: &str = include_str!("../templates/Goal.md");
const LOCK: &str = include_str!("../templates/hushc.lock");

pub const HELP: &str = "hushc — turn Markdown into a native program

Start here (no model needed)
  hushc init scores
  hushc run scores '[8,5,2]'    Expect [15]
  hushc help spec               Learn the Markdown format

Use a folder or a single .md file for PROJECT
  init FOLDER [--goal]          Create an offline starter or a goal for a model
  build PROJECT                 Compile and check examples
  test PROJECT                  Build and run the checks
  run PROJECT '[1,2]'           Build and run with numeric input (default [])
  run PROJECT -- OP ARGS        Run a named operation
  verify PROJECT [OP]           Retest the last verified binary without rebuilding
  history PROJECT               List archived native builds and their IDs
  rollback PROJECT ID           Recheck and restore a saved build
  daemon                        Serve Hush bridge commands over private stdin/stdout
  gpu-export PROJECT            Copy a stopped particle session to .hush/particles.snapshot
  gpu-import PROJECT            Validate a snapshot and replace the stopped session, paused
  live PROJECT [--fresh]        Manage a verified app via stdin (status, input COMMAND [VALUE],
                                checkpoint, pause, reload, rollback ID, quit)
  inspect PROJECT [--graph|--ir|--assembly|--graphics|--gpu-schema]
  export PROJECT FILE           Build and write output under build/
  emit PROJECT                  Generate assembly without running checks
  rebuild PROJECT               Regenerate definitions with a model

For new prose, use hushc build PROJECT --model NAME or send /hushc build in Hush.
CLI model endpoint defaults to http://127.0.0.1:11434/v1 (HUSHC_BASE_URL).
Use --target host|arm64|x86_64 to select an ISA and --no-opt to disable optimization.";

pub fn guide() {
    println!(
        "Choose one starting point in a dedicated folder.

For one numeric result, describe the inputs, the rule and examples in ordinary
sentences. Save this as Project.md or Goal.md. No headings are required.

{PROJECT}
Try /hushc run [8,5,2] in Hush or hushc run scores '[8,5,2]' --model NAME.
For a single file use hushc run Scores.md '[8,5,2]' --model NAME.

To plan a larger program, create a separate Goal.md with hushc init points --goal.

{GOAL}
Add independent tests in another .md file beginning with # Verification.
For the scoreboard, save this as Checks.md and build the folder again.

# Verification
## run
- [12,-2] -> [10]

Keep .hush/ to preserve verified checks across edits. Use hushc verify
with the project path to retest the last successful build."
    );
}

pub fn init(project: &str, extra: &[String]) -> Result<()> {
    ensure!(
        !project.starts_with("--") && (extra.is_empty() || extra == ["--goal"]),
        "use hushc init FOLDER [--goal]"
    );
    let root = Path::new(project);
    fs::create_dir(root).with_context(|| format!("choose a new folder for {project}"))?;
    let write = |name: &str, text: &str| -> Result<()> {
        let path = root.join(name);
        fs::File::create_new(&path)?.write_all(text.as_bytes())?;
        println!("Created {}", path.display());
        Ok(())
    };
    if extra.is_empty() {
        write("Project.md", PROJECT)?;
        write("hushc.lock", LOCK)?;
        println!("Try hushc run {project:?} '[8,5,2]' offline. Expect [15].");
    } else {
        write("Goal.md", GOAL)?;
        println!("Try hushc run {project:?} '[0,0,3,4]' --model NAME. Expect [25].");
    }
    println!(
        "For new prose, use --model NAME or open the folder in Hush and send /hushc build.\nSee hushc help spec for the Markdown format."
    );
    Ok(())
}

/// Catch broken example rows before the permissive prose extractor can skip them.
pub fn validate_examples(name: &str, text: &str) -> Result<()> {
    for (index, raw) in text.lines().enumerate() {
        let line = raw.trim().trim_start_matches("- ").trim();
        if !line.starts_with('[') {
            continue;
        }
        if line
            .split_once(']')
            .is_some_and(|(_, rest)| rest.trim_start().starts_with("gives"))
        {
            ensure!(
                !crate::arrays::number_examples::<serde_json::Number>(line).is_empty(),
                "{name}:{}: expected two numeric lists, for example [8,5,2] gives [15]. Found {line}",
                index + 1
            );
        }
    }
    Ok(())
}
