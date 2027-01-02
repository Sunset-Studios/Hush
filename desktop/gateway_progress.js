export function apply_progress(turn, event) {
  const { state, label } = event;
  const steps = turn.steps;
  if (state === "usage") {
    turn.turn_usage = event.usage;
    return;
  }
  if (state === "task") {
    turn.task = event.task;
    if (event.answer)
      steps.push(
        { state: "question", label: event.question },
        { state: "answer", label: event.answer }
      );
    return;
  }
  delete turn.operation;
  if (state === "snapshot") {
    const snapshot = event.turn;
    steps.splice(0, steps.length, ...snapshot.steps);
    turn.turn_usage = snapshot.turn_usage;
    turn.task = snapshot.task;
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

export function new_question(previous, event) {
  return (
    event.state === "task" &&
    event.task.status === "waiting_for_user" &&
    (previous?.status !== "waiting_for_user" || previous.question_id !== event.task.question_id)
  );
}
