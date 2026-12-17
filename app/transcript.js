export function format_step(step) {
  return step.state === "response" ? `Hush: ${step.label}` : `${step.state} · ${step.label}`;
}

export function* transcript_entries(turns) {
  for (const turn of turns) {
    yield { role: "You", text: turn.text };
    for (const step of turn.steps ?? []) {
      if (step.state === "response") yield { role: "Hush", text: step.label };
      else yield { role: "Tool", text: format_step(step), failed: step.state === "failed" };
    }
    if (turn.reply != null) yield { role: "Hush", text: turn.reply };
    if (turn.running) yield { role: "Status", text: turn_status(turn) };
    else if (turn.error) yield { role: "Status", text: turn.error, failed: true };
  }
}

export function turn_status(turn) {
  if (turn.reply != null) return "Summarizing…";
  const latest = turn.steps?.at(-1);
  return latest?.state === "running" ? latest.label : "Thinking…";
}
