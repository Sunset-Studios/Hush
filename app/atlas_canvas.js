import { map_width, map_height } from "./atlas_layout.js";
import { reset_ui, push_draw_command, flush_ui } from "../engine/src/ui/2d/immediate.js";
import { mint, white, muted, surface } from "./widgets.js";
import { first_row, graph_box_at, overview_box_at } from "./atlas_graph.js";

const border = "#475567";
export const status_colors = {
  Added: mint,
  Deleted: "#ff9d9d",
  Modified: "#ffd18a",
  Conflict: "#ffd18a",
};
export const family = '"Inter Variable", sans-serif';
const count_font = `13px ${family}`,
  file_font = `450 13px ${family}`,
  folder_font = `700 13px ${family}`,
  arrow_font = `700 17px ${family}`;

export function fit_label(ctx, text, width, tail = false) {
  if (ctx.measureText(text).width <= width) return text;
  const letters = Array.from(text);
  let low = 0,
    high = letters.length;
  while (low + 1 < high) {
    const mid = (low + high) >>> 1;
    if (
      ctx.measureText(
        tail ? "…" + letters.slice(-mid).join("") : letters.slice(0, mid).join("") + "…"
      ).width <= width
    )
      low = mid;
    else high = mid;
  }
  if (tail) return low ? "…" + letters.slice(-low).join("") : "…";
  return letters.slice(0, low).join("") + "…";
}

function measure(ctx, box) {
  ctx.font = box.node.children ? arrow_font : folder_font;
  box.label_x = 23 + ctx.measureText(box.icon).width;
  ctx.font = count_font;
  const end = box.w - 13 - (box.count ? ctx.measureText(box.count).width + 10 : 0);
  ctx.font = box.node.children ? folder_font : file_font;
  box.label = fit_label(ctx, box.node.name, end - box.label_x);
}

function draw_card(ctx, box, scale, selected, hovered, focused) {
  ctx.save();
  ctx.translate(box.x, box.y);
  ctx.beginPath();
  ctx.roundRect(0.5, 0.5, box.w - 1, box.h - 1, 8.5);
  ctx.shadowBlur = (selected ? 30 : 36) * scale;
  ctx.shadowOffsetY = (selected ? 7 : 12) * scale;
  ctx.shadowColor = selected ? "#72f3bc22" : "#080d1659";
  ctx.fillStyle = hovered ? "#283e3e" : surface;
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.lineWidth = selected ? 3 : 1;
  ctx.strokeStyle = selected || box.panel ? mint : border;
  ctx.stroke();
  if (focused) {
    ctx.strokeStyle = white;
    ctx.lineWidth = 2;
    ctx.strokeRect(-3, -3, box.w + 6, box.h + 6);
  }
  if (box.label == null) measure(ctx, box);
  const folder = box.node.children;
  ctx.font = folder ? arrow_font : folder_font;
  ctx.fillStyle = folder ? mint : (status_colors[box.node.status] ?? muted);
  ctx.fillText(box.icon, 13, box.h / 2 + 1);
  ctx.font = folder ? folder_font : file_font;
  ctx.fillStyle = hovered ? mint : white;
  ctx.fillText(box.label, box.label_x, box.h / 2 + 1);
  if (folder) {
    ctx.font = count_font;
    ctx.fillStyle = muted;
    ctx.textAlign = "right";
    ctx.fillText(box.count, box.w - 13, box.h / 2 + 1);
  }
  ctx.restore();
}

function resize(ctx, width, height) {
  const w = Math.round(width * devicePixelRatio),
    h = Math.round(height * devicePixelRatio);
  if (ctx.canvas.width !== w) ctx.canvas.width = w;
  if (ctx.canvas.height !== h) ctx.canvas.height = h;
  ctx.setTransform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
  ctx.clearRect(0, 0, width, height);
}

// Share size notifications and avoid repainting unchanged toolbars on window resize.
const surfaces = new Map();
const observer = new ResizeObserver((entries) => {
  for (const entry of entries) {
    const { width, height } = entry.contentRect;
    surfaces.get(entry.target)?.resize(width, height);
  }
});
let pixel_ratio = window.devicePixelRatio;
window.addEventListener("resize", () => {
  if (pixel_ratio === devicePixelRatio) return;
  pixel_ratio = devicePixelRatio;
  for (const invalidate of surfaces.values()) invalidate();
});

export function surface_renderer(canvas, draw, sizing = "observed") {
  const ctx = canvas.getContext("2d");
  let width = 0,
    height = 0,
    frame = 0;
  function command() {
    draw(ctx, width, height);
  }
  function paint() {
    frame = 0;
    if (!width || !height) return;
    resize(ctx, width, height);
    ctx.save();
    ctx.textBaseline = "middle";
    reset_ui(width, height);
    push_draw_command(command);
    flush_ui(ctx);
    ctx.restore();
  }
  let disposed = false;
  function invalidate() {
    if (!disposed && !frame) frame = requestAnimationFrame(paint);
  }
  const observed = sizing !== "fixed";
  invalidate.resize = (w, h) => {
    if (disposed) return;
    width = w;
    height = h;
    if (sizing !== "observed") return invalidate();
    cancelAnimationFrame(frame);
    paint();
  };
  surfaces.set(canvas, invalidate);
  if (observed) observer.observe(canvas);
  invalidate.dispose = () => {
    disposed = true;
    cancelAnimationFrame(frame);
    if (observed) observer.unobserve(canvas);
    surfaces.delete(canvas);
  };
  document.fonts.load(count_font).then(invalidate);
  return invalidate;
}

// A folder's spine can cross the viewport even when none of its children are visible.
function branch(ctx, box) {
  const child = box.last_child;
  if (!child) return;
  const mid = box.y + box.h / 2;
  ctx.moveTo(box.x + box.w, mid);
  ctx.lineTo(child.x - 30, mid);
  ctx.lineTo(child.x - 30, child.y + child.h / 2);
}

function draw_connections(ctx, boxes, start, end, selected) {
  ctx.lineWidth = 1.5;
  ctx.strokeStyle = "#566879";
  ctx.beginPath();
  for (let ancestor = boxes[start]?.parent; ancestor; ancestor = ancestor.parent)
    branch(ctx, ancestor);
  for (let i = start; i < end; i++) {
    const box = boxes[i];
    branch(ctx, box);
    if (!box.parent) continue;
    ctx.moveTo(box.x - 30, box.y + box.h / 2);
    ctx.lineTo(box.x, box.y + box.h / 2);
  }
  ctx.stroke();
  if (selected.parent) {
    ctx.strokeStyle = mint;
    ctx.beginPath();
    if (selected.parent.last_child === selected) branch(ctx, selected.parent);
    else ctx.moveTo(selected.x - 30, selected.y + selected.h / 2);
    ctx.lineTo(selected.x, selected.y + selected.h / 2);
    ctx.stroke();
  }
}

export function create_graph(canvas, map, open, reveal) {
  const ctx = canvas.getContext("2d"),
    overview = map.getContext("2d");
  const dots = document.createElement("canvas").getContext("2d");
  const panels = [];
  let boxes = [],
    selected,
    hovered,
    current,
    frame = 0;
  let x = 0,
    y = 0,
    zoom = 1,
    width = 0,
    height = 0,
    graph_width = 0,
    graph_height = 0;
  let mouse_x = -Infinity,
    mouse_y = -Infinity;

  function layout(positions, expanded, focus, w, h) {
    boxes = Array.from(positions.values());
    panels.length = 0;
    selected = positions.get(focus);
    graph_width = w;
    graph_height = h;
    let index = 0;
    for (const [node, box] of positions) {
      box.index = index++;
      box.node = node;
      box.parent = positions.get(node.parent);
      if (box.parent) box.parent.last_child = box;
      box.expanded = expanded.has(node.path);
      box.icon = node.children
        ? box.expanded
          ? "▾"
          : "▸"
        : box.panel
          ? "▾"
          : node.status?.[0] || "◇";
      box.count = node.children ? String(node.children.length) : "";
      if (box.panel) {
        const panel = box.panel;
        panels.push({
          node,
          dot: {
            x: (panel.x * map_width) / w,
            y: (panel.y * map_height) / h,
            w: (panel.w * map_width) / w,
            h: Math.max(3, (panel.h * map_height) / h),
          },
        });
      }
      box.dot = {
        x: (box.x * map_width) / w,
        y: (box.y * map_height) / h,
        w: (0.9 * box.w * map_width) / w,
        h: Math.max(1, (0.9 * box.h * map_height) / h),
      };
    }
    choose(selected);
    cache_dots();
  }

  function cache_dots() {
    if (!boxes.length) return;
    resize(dots, map_width, map_height);
    for (const box of boxes) {
      const dot = box.dot;
      dots.beginPath();
      dots.roundRect(dot.x, dot.y, dot.w, dot.h, 4);
      dots.fillStyle = box === selected ? mint : border;
      dots.fill();
    }
    for (const { dot } of panels) {
      dots.fillStyle = "#ffd18a66";
      dots.fillRect(dot.x, dot.y, dot.w, dot.h);
      dots.fillStyle = "#ffd18a";
      dots.fillRect(dot.x, dot.y, dot.w, 2);
    }
  }

  function draw_map() {
    resize(overview, map_width, map_height);
    overview.drawImage(dots.canvas, 0, 0, map_width, map_height);
    const sx = map_width / (graph_width * zoom),
      sy = map_height / (graph_height * zoom);
    const left = Math.max(0, -x * sx),
      top = Math.max(0, -y * sy);
    const right = Math.min(map_width, (width - x) * sx),
      bottom = Math.min(map_height, (height - y) * sy);
    if (right <= left || bottom <= top) return;
    overview.beginPath();
    overview.roundRect(
      left + 0.5,
      top + 0.5,
      Math.max(3, right - left) - 1,
      Math.max(3, bottom - top) - 1,
      2.5
    );
    overview.fillStyle = "#92efc522";
    overview.fill();
    overview.strokeStyle = mint;
    overview.stroke();
  }

  function draw_graph(ctx) {
    ctx.save();
    ctx.translate(x, y);
    ctx.scale(zoom, zoom);
    const left = -x / zoom - 72,
      right = (width - x) / zoom + 72,
      top = -y / zoom - 72,
      bottom = (height - y) / zoom + 72;
    const start = first_row(boxes, top - 42);
    let end = start;
    while (end < boxes.length && boxes[end].y <= bottom) end++;
    draw_connections(ctx, boxes, start, end, selected);
    ctx.textBaseline = "middle";
    const keyboard = canvas.matches(":focus-visible");
    for (let i = start; i < end; i++) {
      const box = boxes[i];
      if (box.x + box.w < left || box.x > right) continue;
      draw_card(
        ctx,
        box,
        devicePixelRatio * zoom,
        box === selected,
        box === hovered,
        keyboard && box === current
      );
    }
    ctx.restore();
  }

  function paint() {
    frame = 0;
    if (canvas.hidden || !width || !height) return;
    resize(ctx, width, height);
    reset_ui(width, height);
    push_draw_command(draw_graph);
    if (!map.hidden) push_draw_command(draw_map);
    flush_ui(ctx);
  }

  function invalidate() {
    if (!frame && !canvas.hidden) frame = requestAnimationFrame(paint);
  }

  function update_hover() {
    const box = graph_box_at(boxes, (mouse_x - x) / zoom, (mouse_y - y) / zoom);
    if (box === hovered) return;
    hovered = box;
    canvas.style.cursor = box ? "pointer" : "";
    canvas.title = box?.node.path || box?.node.name || "";
    invalidate();
  }

  function transform(tx, ty, scale, w, h, in_frame) {
    x = tx;
    y = ty;
    zoom = scale;
    width = w;
    height = h;
    update_hover();
    if (in_frame) {
      cancelAnimationFrame(frame);
      paint();
    } else invalidate();
  }

  function choose(box) {
    current = box;
    canvas.ariaLabel = `Filesystem: ${box.node.path || box.node.name}${box.node.children ? (box.expanded ? ", expanded" : ", collapsed") : box.panel ? ", open" : ""}`;
    invalidate();
  }

  function select(box) {
    if (!box || box === selected) return;
    selected = box;
    choose(box);
    cache_dots();
  }

  function hit(e) {
    return graph_box_at(boxes, (e.offsetX - x) / zoom, (e.offsetY - y) / zoom)?.node;
  }

  function map_hit(e) {
    return (
      overview_box_at(panels, e.offsetX, e.offsetY)?.node ??
      overview_box_at(boxes, e.offsetX, e.offsetY)?.node
    );
  }
  canvas.onpointermove = (e) => {
    mouse_x = e.offsetX;
    mouse_y = e.offsetY;
    update_hover();
  };
  canvas.onpointerleave = () => {
    mouse_x = mouse_y = -Infinity;
    update_hover();
  };
  canvas.onfocus = canvas.onblur = invalidate;
  canvas.onkeydown = (e) => {
    if (e.altKey || e.metaKey || e.ctrlKey) return;
    if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      if (current) open(current.node);
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (!current) return;
    const next = boxes[current.index + (e.key === "ArrowDown" ? 1 : -1)];
    if (next) {
      choose(next);
      reveal(next);
    }
  };
  map.onpointermove = (e) => {
    const name = map_hit(e)?.name || "";
    if (map.title !== name) map.title = name;
  };
  document.fonts.load(file_font).then(() => {
    for (const box of boxes) box.label = null;
    invalidate();
  });
  window.addEventListener("resize", () => {
    if (!canvas.hidden) {
      cache_dots();
      invalidate();
    }
  });
  return { layout, transform, hit, map_hit, select };
}
