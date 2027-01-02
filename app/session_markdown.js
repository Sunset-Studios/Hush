import MarkdownIt from "markdown-it";
import { duration_text, transcript_entries } from "./transcript.js";

const markdown = new MarkdownIt({ html: false, breaks: true, linkify: true });
const escape_text = markdown.utils.escapeHtml;
markdown.validateLink = (url) => /^https?:\/\//i.test(url) && URL.canParse(url);
markdown.renderer.rules.image = (tokens, index) => escape_text(tokens[index].content);
markdown.renderer.rules.link_open = (tokens, index, options, env, renderer) => {
  tokens[index].attrSet("target", "_blank");
  tokens[index].attrSet("rel", "noopener noreferrer");
  return renderer.renderToken(tokens, index, options);
};

function render_tool(step) {
  const [name, ...args] = step.label.split(" · ");
  const detail = args.join(" · ");
  const metrics = [];
  if (Number.isFinite(step.duration_ms)) metrics.push(duration_text(step.duration_ms));
  if (Number.isFinite(step.bytes)) metrics.push(`${step.bytes.toLocaleString()} B`);
  const state = ["done", "failed", "running"].includes(step.state) ? step.state : "status";
  return `<div class="tool ${state}">
    <div class="tool-heading"><span>${escape_text(step.state)}</span><b>${escape_text(name)}</b><small>${metrics.join(" · ")}</small></div>
    ${detail ? `<div class="tool-detail">${escape_text(detail)}</div>` : ""}
    ${step.reason ? `<div class="tool-reason">${escape_text(step.reason)}</div>` : ""}
  </div>`;
}

export function render_transcript(turns) {
  let html = "";
  const tools = [];
  let failures = 0;
  for (const { role, text, failed, step, started_at, update } of transcript_entries(turns)) {
    if (role === "Tool") {
      if (failed) failures++;
      tools.push(render_tool(step));
      continue;
    }
    if (tools.length) {
      const label = tools.length === 1 ? "1 tool call" : `${tools.length} tool calls`;
      const warning = failures ? ` · ${failures} failed` : "";
      html += `<details><summary>${label}${warning}</summary>${tools.join("")}</details>`;
      tools.length = 0;
      failures = 0;
    }
    if (role === "You") {
      html += `<section class="prompt"><header>You</header><div>${escape_text(text)}</div></section>`;
    } else if (role === "Status") {
      const clock = Number.isFinite(started_at)
        ? ` · <time data-start="${started_at}">${duration_text(Math.max(0, Date.now() - started_at))}</time>`
        : "";
      html += `<div role="status" class="${failed ? "failed" : "progress"}">${escape_text(text)}${clock}</div>`;
    } else {
      html += `<section class="response"><header>Hush${update ? " · Progress" : ""}</header>${markdown.render(text)}</section>`;
    }
  }
  return html;
}

const token_count = new Intl.NumberFormat();

export function render_turn_usage(usage) {
  if (!usage) return "";
  const count = (value) => (Number.isFinite(value) && value > 0 ? value : 0);
  const format = token_count.format;
  const input = count(usage.input);
  const output = count(usage.output);
  const requests = count(usage.requests);
  const cached = count(usage.cached);
  const partial = usage.cache_unknown || usage.incomplete || cached > input;
  let cache = "Cache not reported";
  if (Number.isFinite(usage.cached)) {
    cache = partial
      ? `${format(cached)} cached · partial data`
      : `${format(cached)} cached · ${format(input - cached)} uncached`;
    if (!partial && input)
      cache = `<strong>${Math.round((100 * cached) / input)}%</strong> of input cached · ${cache}`;
  }

  const sources = [
    ["Prompt", count(usage.user)],
    ["History", count(usage.history)],
    ["System &amp; tools", count(usage.instructions)],
    ["Tool results", count(usage.results)],
    ["Assistant activity", count(usage.activity)],
  ];
  const total = sources.reduce((sum, [, value]) => sum + value, 0);
  const breakdown = total
    ? `<div class="usage-mix">
    <span>Estimated main input</span>
    ${sources
      .map(
        ([label, value]) => `<span>${label}</span>
      <i aria-hidden="true" style="--share:${(100 * value) / total}%"></i>
      <b>${format(value)}</b>`
      )
      .join("")}
  </div>`
    : "";

  return `<details class="turn-usage">
    <summary>Turn usage <span>${format(requests)} request${requests === 1 ? "" : "s"}</span>
      <b>${usage.incomplete ? "Partial · " : ""}${format(input + output)} tokens</b>
    </summary>
    <div class="usage-totals">
      <span>Input <b>${format(input)}</b></span>
      <span>Output <b>${format(output)}</b></span>
      ${Number.isFinite(usage.estimated_usd) ? `<span>API estimate <b>$${usage.estimated_usd.toFixed(5)}</b></span>` : ""}
    </div>
    <div class="usage-cache">${cache}</div>
    ${usage.context ? `<div class="usage-note">Last main input ~${format(count(usage.context.estimate))} / ${format(count(usage.context.budget))} tokens${Number.isFinite(usage.context.actual) ? ` (${format(count(usage.context.actual))} reported)` : ""} · ${format(count(usage.compactions))} compacted requests</div>` : ""}
    ${breakdown}
    <div class="usage-note">${usage.incomplete ? "Some requests lack token counts. " : ""}Includes ${format(count(usage.summary))} summary tokens. Excludes session naming.</div>
  </details>`;
}
