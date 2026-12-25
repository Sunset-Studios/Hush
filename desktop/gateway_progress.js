export function apply_progress(turn, event) {
  const { state, label } = event;
  const steps = turn.steps;
  delete turn.operation;
  if (state === "snapshot") {
    const snapshot = event.turn;
    steps.splice(0, steps.length, ...snapshot.steps);
    turn.reply = snapshot.reply;
    turn.operation = snapshot.operation;
    turn.attempts = snapshot.attempts;
  } else if (state === "model") {
    if (event.duration_ms == null) turn.operation = event;
    else (turn.attempts ??= []).push(event);
  } else if (state === "reply") turn.reply = label;
  else if (state === "status") {
    steps.push({ state, label });
    if (event.started_at) turn.operation = event;
  } else if (state === "running" || steps.at(-1)?.state !== "running") steps.push(event);
  else steps[steps.length - 1] = event;
}
