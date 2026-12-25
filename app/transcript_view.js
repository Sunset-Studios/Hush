import { render_transcript, render_turn_usage } from "./session_markdown.js";
import "./session.css";

export function create_transcript(panel = false) {
  const transcript = document.createElement("main");
  transcript.className = "transcript";
  transcript.tabIndex = 0;
  if (panel) transcript.classList.add("panel-transcript");
  return { element: transcript, update };

  function update({ turns, index, turn }) {
    const follow = turns
      ? panel || turns.at(-1).running
      : transcript.scrollHeight - transcript.scrollTop - transcript.clientHeight < 24;
    if (turns) {
      transcript.replaceChildren();
      for (const entry of turns) render_turn(transcript.childElementCount, entry);
    } else {
      render_turn(index, turn);
    }
    if (panel) {
      const latest = turns?.at(-1) ?? turn;
      if (!latest.running) append_summary(latest);
    }
    if (follow) transcript.scrollTop = transcript.scrollHeight;
  }

  function append_summary(turn) {
    const details = document.createElement("details");
    const label = document.createElement("summary");
    label.textContent = "Summary";
    details.append(
      label,
      turn.summary ||
        (turn.interrupted
          ? "Session interrupted."
          : turn.summary_error
            ? `Summary unavailable: ${turn.summary_error}`
            : "No summary available.")
    );
    transcript.lastElementChild.append(details);
  }

  function render_turn(index, turn) {
    const article = transcript.children[index] ?? document.createElement("article");
    const expanded = Array.from(article.querySelectorAll("details"), (group) => group.open);
    article.innerHTML = render_transcript([turn]) + render_turn_usage(turn.turn_usage);
    article.querySelectorAll("details").forEach((group, i) => {
      group.open = expanded[i] ?? false;
    });
    if (!article.isConnected) transcript.append(article);
  }
}
