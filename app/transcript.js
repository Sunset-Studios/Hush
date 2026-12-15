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
    yield { role: "Hush", text: turn.reply };
  }
}
