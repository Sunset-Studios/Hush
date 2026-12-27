export function duration_text(ms) {
  return ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`;
}

export function format_step(step) {
  if (step.state === "response") return `Hush: ${step.label}`;
  const parts = [step.state, step.label];
  if (Number.isFinite(step.duration_ms)) parts.push(duration_text(step.duration_ms));
  if (Number.isFinite(step.bytes)) parts.push(`${step.bytes.toLocaleString()} B`);
  if (step.reason) parts.push(step.reason);
  return parts.join(" · ");
}

export function* transcript_entries(turns) {
  for (const turn of turns) {
    yield { role: "You", text: turn.text };
    for (const step of turn.steps ?? []) {
      if (step.state === "response") yield { role: "Hush", text: step.label, update: true };
      else if (step.state === "status") yield { role: "Status", text: step.label };
      else yield { role: "Tool", text: format_step(step), failed: step.state === "failed" };
    }
    if (turn.reply != null) yield { role: "Hush", text: turn.reply };
    if (turn.running) {
      const latest = turn.steps?.at(-1);
      const active = turn.operation ?? (latest?.state === "running" ? latest : null);
      yield { role: "Status", text: turn_status(turn), started_at: active?.started_at };
    } else if (turn.error) yield { role: "Status", text: turn.error, failed: true };
  }
}

export function turn_status(turn) {
  if (turn.operation?.state === "status") return "Waiting to retry…";
  if (turn.operation?.state === "model") {
    const { summary, retries } = turn.operation;
    const label = turn.operation.worker
      ? `Researching with ${turn.operation.worker}`
      : summary
        ? "Summarizing"
        : "Waiting for model response";
    const { context } = turn.operation;
    const meter = context
      ? ` · context ~${context.estimate}/${context.budget}${context.original ? " (compacted)" : ""}`
      : "";
    return (retries ? `${label} · retry ${retries}…` : `${label}…`) + meter;
  }
  if (turn.reply != null) return "Summarizing…";
  const latest = turn.steps?.at(-1);
  return latest?.state === "running" ? `Running · ${latest.label}` : "Thinking…";
}
