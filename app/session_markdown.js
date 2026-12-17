import MarkdownIt from "markdown-it";
import { transcript_entries } from "./transcript.js";

const markdown = new MarkdownIt({ html: false, breaks: true }).disable([
  "image",
  "link",
  "autolink",
  "reference",
]);
const escape_text = markdown.utils.escapeHtml;

export function render_transcript(turns) {
  let html = "";
  const tools = [];
  for (const { role, text, failed } of transcript_entries(turns)) {
    if (role === "Tool") {
      tools.push(`<div class="tool${failed ? " failed" : ""}">${escape_text(text)}</div>`);
      continue;
    }
    if (tools.length) {
      const label = tools.length === 1 ? "1 tool call" : `${tools.length} tool calls`;
      html += `<details><summary>${label}</summary>${tools.join("")}</details>`;
      tools.length = 0;
    }
    if (role === "You") {
      html += `<section class="prompt"><header>You</header><div>${escape_text(text)}</div></section>`;
    } else if (role === "Status") {
      html += `<div role="status" class="${failed ? "failed" : "progress"}">${escape_text(text)}</div>`;
    } else {
      html += `<section class="response"><header>Hush</header>${markdown.render(text)}</section>`;
    }
  }
  return html;
}
