use std::{
    io::Write,
    process::{Command, Stdio},
};

#[test]
fn rejects_invalid_and_interactive_commands_without_losing_framing() {
    let mut child = Command::new(env!("CARGO_BIN_EXE_hushc"))
        .arg("daemon")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    let mut input = child.stdin.take().unwrap();
    for line in [
        "not JSON",
        r#"["live","/","--bridge"]"#,
        r#"["run","/"]"#,
        r#"["emit","relative","--bridge"]"#,
        r#"["build","/","--model","name"]"#,
    ] {
        writeln!(input, "{line}").unwrap();
    }
    drop(input);
    let result = child.wait_with_output().unwrap();
    assert!(result.status.success());
    let output = String::from_utf8(result.stdout).unwrap();
    assert_eq!(output.lines().count(), 5);
    for line in output.lines() {
        let event: serde_json::Value = serde_json::from_str(line).unwrap();
        assert_eq!(event["event"], "done");
        assert!(event["error"].is_string());
    }
}
