import {
  element,
  button,
  layout_editor_header,
  layout_toolbar,
  toolbar_hit,
} from "./atlas_graph.js";
import { family, fit_label, surface_renderer } from "./atlas_canvas.js";
import { mint, white, muted, line } from "./widgets.js";

const font = `13px ${family}`;
const layers = new Path2D("M2 7 12 2 22 7 12 12Z");
const middle = new Path2D("M2 12 12 17 22 12");
const bottom = new Path2D("M2 17 12 22 22 17");
const discard = new Path2D("M9 3L3 9l6 6M3 9h12a6 6 0 0 1 0 12h-4");
const prompt = new Path2D("M6 8l4 4-4 4M13 16h5");
const branch = new Path2D(
  "M6 8v8M6 13C6 10 18 15 18 9M9 5a3 3 0 1 0 -6 0a3 3 0 1 0 6 0M9 19a3 3 0 1 0 -6 0a3 3 0 1 0 6 0M21 6a3 3 0 1 0 -6 0a3 3 0 1 0 6 0"
);

function icon(ctx, kind) {
  const size = kind === "brand" ? 26 : 18;
  ctx.translate(-size / 2, -size / 2);
  ctx.scale(size / 24, size / 24);
  ctx.lineWidth = 1.85;
  ctx.strokeStyle = ctx.fillStyle;
  if (kind === "brand") {
    ctx.lineJoin = "round";
    ctx.fill(layers);
    ctx.stroke(layers);
    ctx.strokeStyle = "#54d6bf";
    ctx.stroke(middle);
    ctx.strokeStyle = "#52aac8";
    ctx.stroke(bottom);
  } else if (kind === "terminal") {
    ctx.beginPath();
    ctx.roundRect(2, 3, 20, 18, 4);
    ctx.stroke();
    ctx.lineCap = "round";
    ctx.stroke(prompt);
  } else if (kind === "discard") {
    ctx.lineJoin = ctx.lineCap = "round";
    ctx.stroke(discard);
  } else ctx.stroke(branch);
}

function draw_button(ctx, item, hovered) {
  const { button: control, x, y, width, height, kind } = item;
  if (item.caption) {
    if (width <= 0) return;
    ctx.save();
    ctx.font = item.font;
    ctx.fillStyle = item.color;
    ctx.beginPath();
    ctx.rect(x, y, width, height);
    ctx.clip();
    ctx.fillText(item.grow ? fit_label(ctx, item.text, width) : item.text, x, y + height / 2 + 1);
    ctx.restore();
    return;
  }
  const active = hovered || control.ariaPressed === "true" || control.ariaExpanded === "true";
  ctx.save();
  if (control.disabled) ctx.globalAlpha = 0.55;
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 8);
  if (active) {
    ctx.fillStyle = kind === "discard" ? "#482d37" : kind === "close" ? "#b53947" : "#283e3e";
    ctx.fill();
  }
  if (control.matches(":focus-visible")) {
    ctx.lineWidth = 2;
    ctx.strokeStyle = white;
    ctx.stroke();
  }
  ctx.fillStyle =
    kind === "discard"
      ? active
        ? "#ffbebe"
        : "#ff7171"
      : kind === "close" && active
        ? "white"
        : active || kind === "brand" || kind === "scale"
          ? mint
          : item.color;
  ctx.translate(x + width / 2, y + height / 2);
  if (kind === "brand" || kind === "terminal" || kind === "branch" || kind === "discard")
    icon(ctx, kind);
  else {
    ctx.font = item.font;
    if (kind === "shell") {
      ctx.beginPath();
      ctx.arc(11 - width / 2, 0, 3, 0, Math.PI * 2);
      const color = ctx.fillStyle;
      ctx.fillStyle = item.exited ? muted : mint;
      ctx.fill();
      ctx.fillStyle = color;
      ctx.translate(7, 0);
    }
    ctx.textAlign = "center";
    ctx.fillText(item.text, 0, 1);
  }
  ctx.restore();
}

// Canvas fallback buttons keep native focus, keyboard activation and accessibility without layout boxes.
export function toolbar(parent, name, height, gap = 10, draw_heading = null) {
  const canvas = element(parent, "canvas", name);
  canvas.style.height = `${height}px`;
  const items = [];
  const responsive = name === "diff-tools" || name === "preview-tools";
  const padding = name === "graph-controls" ? 4 : name === "terminal-tab" ? 6 : 0;
  const ctx = canvas.getContext("2d");
  let hovered = null,
    pressed = null;
  const invalidate = surface_renderer(
    canvas,
    (_, width) => {
      if (draw_heading) {
        const available = layout_editor_header(items, width, gap);
        if (available > 0) {
          ctx.save();
          ctx.translate(16, 0);
          ctx.beginPath();
          ctx.rect(0, 0, available, height);
          ctx.clip();
          draw_heading(ctx, available, height, width - 32);
          ctx.restore();
        }
      } else if (responsive) {
        const size = layout_toolbar(items, width, height, gap);
        if (canvas.style.height !== `${size}px`) canvas.style.height = `${size}px`;
      }
      if (name === "terminal-tab" && items[0]?.button.ariaPressed === "true") {
        ctx.fillStyle = "#283e3e";
        ctx.beginPath();
        ctx.roundRect(0, 0, width, height, 7);
        ctx.fill();
      }
      if (name === "window-actions") {
        ctx.fillStyle = line;
        ctx.fillRect(0, 0, 1, height);
      }
      for (const item of items) if (!item.button.hidden) draw_button(ctx, item, item === hovered);
    },
    responsive ? "deferred" : draw_heading ? "observed" : "fixed"
  );
  function layout() {
    let x = name === "window-actions" ? 11 : padding;
    for (const item of items) {
      if (item.button.hidden) continue;
      if (item.auto_width) {
        ctx.font = item.font;
        item.width = ctx.measureText(item.text).width + item.inset;
      }
      if (responsive || draw_heading) continue;
      item.x = x;
      x += item.width + gap;
    }
    if (responsive || draw_heading) return invalidate();
    const width = Math.max(0, x - gap + (name === "terminal-tab" ? 3 : padding));
    canvas.style.width = `${width}px`;
    invalidate.resize(width, height);
  }
  function add(text, title, action, width, button_height = 32, kind = "") {
    const caption = !action;
    const control = caption
      ? element(canvas, "span", "", text)
      : button(canvas, text, title, action);
    if (!caption) control.ariaLabel = title;
    items.push({
      button: control,
      text,
      caption,
      grow: kind === "grow",
      color: white,
      font:
        kind === "refresh"
          ? "25px sans-serif"
          : kind === "window" || kind === "close"
            ? `18px ${family}`
            : font,
      inset: caption ? 0 : 20,
      auto_width: width == null,
      x: 0,
      y: (height - button_height) / 2,
      width,
      height: button_height,
      kind,
    });
    layout();
    return items.at(-1);
  }
  function caption(text, color = white, grow = false, face = font) {
    const item = add(text, "", null, undefined, height, grow ? "grow" : "");
    item.color = color;
    item.font = face;
    layout();
    return item;
  }
  function hit(e) {
    return toolbar_hit(items, e.offsetX, e.offsetY);
  }
  function hover(item) {
    if (item === hovered) return;
    hovered = item;
    canvas.title = item?.button.title || "";
    canvas.style.cursor = item ? "pointer" : "";
    invalidate();
  }
  canvas.onpointermove = (e) => hover(hit(e));
  canvas.onpointerleave = () => hover(null);
  canvas.onpointerdown = (e) => {
    pressed = hit(e);
    if (e.button === 0) pressed?.button.focus({ preventScroll: true });
  };
  canvas.onclick = (e) => {
    if (e.target === canvas && pressed && hit(e) === pressed) pressed.button.click();
    pressed = null;
  };
  canvas.addEventListener("focusin", invalidate);
  canvas.addEventListener("focusout", invalidate);
  new MutationObserver((records) => {
    if (records.some((record) => record.attributeName === "hidden")) {
      hover(null);
      layout();
    } else invalidate();
  }).observe(canvas, {
    subtree: true,
    attributeFilter: ["disabled", "hidden", "aria-pressed", "aria-expanded"],
  });
  document.fonts.load(font).then(layout);
  return { canvas, add, caption, invalidate, layout };
}

export function graph_controls(stage, expand, collapse, out, reset, into) {
  const bar = toolbar(stage, "graph-controls", 40, 0);
  bar.add("Expand all", "Expand all folders", expand);
  bar.add("Collapse all", "Collapse all folders", collapse);
  bar.add("−", "Zoom out", out);
  const scale = bar.add("100%", "Reset zoom", reset, 62, 32, "scale");
  bar.add("+", "Zoom in", into);
  scale.button.ariaDescription = scale.text;
  let percent = 100;
  function update(zoom) {
    const value = Math.round(zoom * 100);
    if (value === percent) return;
    percent = value;
    scale.text = `${value}%`;
    scale.button.ariaDescription = scale.text;
    bar.invalidate();
  }
  return { canvas: bar.canvas, update };
}

export function breadcrumbs_bar(header) {
  const canvas = element(header, "canvas", "crumb");
  const invalidate = surface_renderer(canvas, (ctx, width, height) => {
    ctx.fillStyle = muted;
    ctx.font = font;
    ctx.fillText(fit_label(ctx, canvas.ariaLabel || "", width), 0, height / 2 + 1);
  });
  return (text) => {
    canvas.title = text;
    canvas.ariaLabel = text.replace(/ +/g, " ");
    invalidate();
  };
}

export function status_bar(footer, branch) {
  const canvas = element(footer, "canvas");
  let message = "",
    counts = "";
  const invalidate = surface_renderer(canvas, (ctx, width, height) => {
    ctx.font = `12px ${family}`;
    ctx.fillStyle = mint;
    const y = height / 2 + 1;
    const right = width - 16 - ctx.measureText(counts).width;
    const label = fit_label(ctx, branch, right - 36);
    ctx.fillText(label, 16, y);
    ctx.fillStyle = muted;
    ctx.fillText(counts, right, y);
    const left = 26 + ctx.measureText(label).width;
    if (right - left > 24) ctx.fillText(fit_label(ctx, message, right - left - 10), left, y);
  });
  return (text, total) => {
    message = text.replace(/ +/g, " ");
    counts = total.replace(/ +/g, " ");
    canvas.ariaLabel = `${branch} ${message} ${counts}`;
    invalidate();
  };
}
