import { create_widgets, line, mint, muted, white } from "./widgets.js";
import { create_transcript } from "./transcript_view.js";

export async function mount_session() {
  let title = "Session";
  let details = "";
  const { element: transcript, update: update_transcript } = create_transcript();
  transcript.textContent = "Loading session…";
  const { box, button, icon, label, redraw } = create_widgets(draw);
  document.title = "Hush — Full session";
  const drag_region = document.createElement("div");
  drag_region.style.cssText =
    "position: fixed; inset: 6px 56px auto 6px; height: 50px; -webkit-app-region: drag;";
  document.body.append(drag_region, transcript);
  try {
    await window.hush.readSession(update);
  } catch (error) {
    transcript.textContent = `Could not load session: ${error.message}`;
  }
  redraw();

  function update(snapshot) {
    const { model, title: saved_title, turns } = snapshot;
    if (turns) title = saved_title || turns[0].text;
    update_transcript(snapshot);
    const count = transcript.childElementCount;
    details = `${count === 1 ? "1 turn" : `${count} turns`} · ${model}`;
    redraw();
  }

  function draw(w) {
    icon("logo", 35, 32, 26);
    label("Hush", 54, 32, 16, white, 650);
    label("Full session", 106, 32, 14, mint, 550);
    label(details, 212, 32, 13, muted, 450, w - 276, false, "right");
    button("Close session", w - 48, 16, 32, 32, () => window.close());
    icon("close", w - 32, 32, 16, muted);
    const margin = Math.max(24, (w - 760) / 2);
    label(title, margin, 74, 20, white, 650, w - margin * 2);
    box(24, 101, w - 48, 1, line, null, 0);
  }
}
