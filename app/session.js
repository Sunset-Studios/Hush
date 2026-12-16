import { create_widgets, line, mint, muted, white } from "./widgets.js";
import { render_transcript } from "./session_markdown.js";
import "./session.css";

export async function mount_session() {
  let title = "Session";
  let details = "";
  const transcript = document.createElement("main");
  transcript.className = "transcript";
  transcript.tabIndex = 0;
  transcript.textContent = "Loading session…";
  const { box, button, icon, label, redraw } = create_widgets(draw);
  document.title = "Hush — Full session";
  const drag_region = document.createElement("div");
  drag_region.style.cssText =
    "position: fixed; inset: 6px 56px auto 6px; height: 50px; -webkit-app-region: drag;";
  document.body.append(drag_region, transcript);
  try {
    const { model, turns, title: saved_title } = await window.hush.readSession();
    title = saved_title || turns[0].text;
    details = `${turns.length === 1 ? "1 turn" : `${turns.length} turns`} · ${model}`;
    transcript.innerHTML = render_transcript(turns);
  } catch (error) {
    transcript.textContent = `Could not load session: ${error.message}`;
  }
  redraw();

  function draw(w) {
    icon("logo", 35, 32, 26);
    label("Hush", 54, 32, 16, white, 650);
    label("Full session", 106, 32, 14, mint, 550);
    label(details, 212, 32, 13, muted, 450, w - 276, false, "right");
    button("Close session", w - 48, 16, 32, 32, () => window.close());
    icon("close", w - 32, 32, 16, muted);
    label(title, 24, 74, 18, white, 600, w - 48);
    box(24, 101, w - 48, 1, line, null, 0);
  }
}
