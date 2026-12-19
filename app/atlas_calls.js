import { header_height } from "./atlas_layout.js";
import { family, fit_label, surface_renderer } from "./atlas_canvas.js";
import { atlas_ease, element, wire_visibility } from "./atlas_graph.js";
import { mint, white, muted, surface } from "./widgets.js";

const name_font = `600 13px ${family}`;
const detail_font = `10px ${family}`;
const heading_font = `650 10px ${family}`;

class Transition {
  constructor(value) {
    this.from = this.value = this.target = value;
    this.start = 0;
  }
  update(target, now, duration) {
    if (target !== this.target) {
      this.from = this.value;
      this.target = target;
      this.start = now;
    }
    if (!duration || now >= this.start + duration) this.value = target;
    else if (this.value !== target)
      this.value = this.from + (target - this.from) * atlas_ease((now - this.start) / duration);
    return this.value !== target;
  }
}

function draw_action(ctx, control, x, y, width, height) {
  const hover = control.matches(":hover");
  ctx.beginPath();
  ctx.roundRect(x, y, width, height, 8);
  if (hover) {
    ctx.fillStyle = "#283e3e";
    ctx.fill();
  }
  if (control.matches(":focus-visible")) {
    ctx.strokeStyle = white;
    ctx.stroke();
  }
  ctx.fillStyle = hover ? mint : white;
}

function draw_neighbor(ctx, entry, x, y, width, height, active) {
  ctx.beginPath();
  ctx.roundRect(x + 0.5, y + 0.5, width - 1, height - 1, 12.5);
  ctx.fillStyle = surface;
  ctx.shadowBlur = 36 * devicePixelRatio;
  ctx.shadowOffsetY = 12 * devicePixelRatio;
  ctx.shadowColor = "#080d1659";
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.lineWidth = 1;
  ctx.strokeStyle = active ? mint : "#475567";
  ctx.stroke();
  if (entry.expanded) return;
  const available = Math.max(0, width - 2 - (entry.expand ? 29 : 0));
  ctx.font = name_font;
  if (entry.expand) {
    draw_action(ctx, entry.expand, x + available + 1, y + 16, 29, 32);
    ctx.fillText("+", x + available + 11, y + 33);
  }
  if (available <= 20) return;
  draw_action(ctx, entry.link, x + 1, y + 7, available, 50);
  if (entry.measured !== available) {
    entry.measured = available;
    entry.name = fit_label(ctx, entry.label, available - 20);
    ctx.font = detail_font;
    entry.location = fit_label(ctx, entry.detail, available - 20);
    ctx.font = name_font;
  }
  ctx.fillText(entry.name, x + 11, y + 24);
  ctx.fillStyle = muted;
  ctx.font = detail_font;
  ctx.fillText(entry.location, x + 11, y + 44);
}

function column(parent, label, shown) {
  const host = element(parent, "div", "neighbors");
  host.role = "group";
  host.ariaLabel = label;
  host.inert = !shown;
  return {
    host,
    label,
    scroll: 0,
    cards: new Map(),
    width: new Transition(shown ? 0.18 : 0),
    expanded: 0,
  };
}

// Native scrolling and accessible buttons sit over one shared card and connector surface.
export function call_surface(parent, shown, layout) {
  const canvas = element(parent, "canvas", "call-surface");
  canvas.ariaHidden = "true";
  const left = column(parent, "↳ CALLERS / USED BY", shown);
  const middle = element(parent, "div", "center");
  const right = column(parent, "↗ CALLEES / USES", shown);
  const columns = [left, right];
  const motion = matchMedia("(prefers-reduced-motion: no-preference)");
  const reveal = new Transition(Number(shown));
  const opacity = new Transition(Number(shown));
  let lines, placed_width, placed_left, placed_right, placed_reveal;
  const invalidate = surface_renderer(canvas, draw);
  place_columns();
  for (const side of columns) {
    const { host } = side;
    host.style.paddingInline = shown ? "2px" : "0px";
    host.onscroll = () => {
      side.scroll = host.scrollTop;
      invalidate();
    };
    host.onpointerover = host.onpointerout = invalidate;
    host.addEventListener("focusin", invalidate);
    host.addEventListener("focusout", invalidate);
  }
  function update(next_lines) {
    lines = next_lines;
    invalidate();
  }
  function toggle(visible) {
    shown = visible;
    left.host.inert = right.host.inert = !shown;
    invalidate();
  }
  function place_columns() {
    if (
      placed_width === layout.width &&
      placed_left === left.width.value &&
      placed_right === right.width.value &&
      placed_reveal === reveal.value
    )
      return;
    placed_width = layout.width;
    placed_left = left.width.value;
    placed_right = right.width.value;
    placed_reveal = reveal.value;
    layout.columns(placed_left, placed_right, placed_reveal);
    left.host.style.width = `${layout.left_width}px`;
    right.host.style.width = `${layout.right_width}px`;
    right.host.style.left = `${layout.right_x}px`;
    middle.style.left = `${layout.center_x}px`;
    middle.style.width = `${layout.center_width}px`;
  }
  function draw(ctx) {
    const now = performance.now();
    const duration = motion.matches ? 300 : 0;
    if (reveal.update(Number(shown), now, duration)) invalidate();
    if (opacity.update(Number(shown), now, motion.matches ? 220 : 0)) invalidate();
    for (const side of columns) {
      const target = shown ? (side.expanded ? 0.34 : 0.18) : 0;
      if (side.width.update(target, now, duration)) invalidate();
    }
    place_columns();
    const padding = 2 * reveal.value;
    const { gap, editor_top: top, editor_height: h } = layout;
    const expanded_height = layout.expanded_height + 2;
    for (const side of columns) {
      const incoming = side === left;
      const w = incoming ? layout.left_width : layout.right_width;
      const x = incoming ? layout.gutter : layout.right_x;
      const host = side.host;
      host.style.paddingInline = `${padding}px`;
      host.style.opacity = opacity.value;
      if (w <= 2 * padding + 1 || h <= 0 || !lines) continue;
      const content = 44 + side.cards.size * 86 + side.expanded * (expanded_height - 64);
      const scroll = side.scroll;
      const fade_top = Math.min(48, Math.max(0, scroll));
      const fade_bottom = Math.min(48, Math.max(0, content - h - scroll));
      host.style.setProperty("--fade-top", `${fade_top}px`);
      host.style.setProperty("--fade-bottom", `${fade_bottom}px`);
      ctx.save();
      ctx.beginPath();
      ctx.rect(x, top, w, h);
      ctx.clip();
      ctx.globalAlpha = opacity.value;
      ctx.font = heading_font;
      ctx.letterSpacing = "1px";
      ctx.fillStyle = muted;
      ctx.fillText(side.label, x + padding, top + 23 - scroll);
      ctx.letterSpacing = "0px";
      let y = 50 - scroll;
      for (const entry of side.cards.values()) {
        const size = entry.expanded ? expanded_height : 64;
        entry.anchor = y + 32;
        if (y + size >= -48 && y <= h + 48) {
          const active = entry.card.matches(":hover, :focus-within");
          entry.highlight ??= new Transition(0);
          if (entry.highlight.update(Number(active), now, motion.matches ? 140 : 0)) invalidate();
          draw_neighbor(ctx, entry, x + padding, top + y, w - 2 * padding, size, active);
        }
        y += size + 22;
      }
      if (fade_top || fade_bottom) {
        const fade = ctx.createLinearGradient(0, top, 0, top + h);
        fade.addColorStop(0, "transparent");
        fade.addColorStop(Math.min(0.5, fade_top / h), "black");
        fade.addColorStop(Math.max(0.5, 1 - fade_bottom / h), "black");
        fade.addColorStop(1, "transparent");
        ctx.globalAlpha = 1;
        ctx.globalCompositeOperation = "destination-in";
        ctx.fillStyle = fade;
        ctx.fillRect(x, top, w, h);
      }
      ctx.restore();
      const start = incoming ? x + w + gap + 1 : x - gap - 1;
      const end = incoming ? x + w - padding : x + padding;
      const mid = (start + end) / 2;
      ctx.lineWidth = 1.7;
      ctx.strokeStyle = mint;
      for (const entry of side.cards.values()) {
        const visibility = wire_visibility(entry.anchor, h, fade_top, fade_bottom);
        if (!visibility) continue;
        ctx.globalAlpha = opacity.value * visibility * (0.16 + 0.84 * entry.highlight.value);
        const ty = top + entry.anchor;
        ctx.beginPath();
        for (const line of entry.anchors) {
          const sy = lines.get(line) - header_height;
          ctx.moveTo(start, sy);
          ctx.bezierCurveTo(mid, sy, mid, ty, end, ty);
        }
        ctx.stroke();
      }
    }
  }
  return { left, middle, right, update, toggle, dispose: invalidate.dispose };
}
