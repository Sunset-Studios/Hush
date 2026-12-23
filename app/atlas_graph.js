export function element(parent, tag, style = "", text = "") {
  const item = document.createElement(tag);
  item.className = style;
  item.textContent = text;
  parent.append(item);
  return item;
}
export function button(parent, text, title, action, style = "") {
  const item = element(parent, "button", style, text);
  item.title = title;
  item.onclick = action;
  return item;
}
// Keep editor actions on one row, giving the title whatever space remains.
export function layout_editor_header(items, width, gap) {
  let right = width - 16;
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (item.button.hidden) continue;
    item.x = right - item.width;
    right = item.x - gap;
  }
  return Math.max(0, right - 16);
}

// A flexible caption takes the space left by fixed actions on its row.
export function layout_toolbar(items, width, height, gap) {
  let x = 0,
    y = 0;
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (item.button.hidden) continue;
    let required = item.width;
    if (item.grow) {
      required = 0;
      for (let j = i + 1; j < items.length; j++) {
        if (!items[j].button.hidden) required += gap + items[j].width;
      }
    }
    if (x && x + required > width) {
      y += height + gap;
      x = 0;
    }
    if (item.grow) item.width = Math.max(0, width - x - required);
    item.x = x;
    item.y = y + (height - item.height) / 2;
    x += item.width + gap;
  }
  return y + height;
}

export function toolbar_hit(items, x, y) {
  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (
      !item.caption &&
      !item.button.hidden &&
      x >= item.x &&
      x < item.x + item.width &&
      y >= item.y &&
      y < item.y + item.height
    )
      return item;
  }
  return null;
}

export function zoom_offset(offset, anchor, zoom, next_zoom) {
  return anchor + (offset - anchor) * (next_zoom / zoom);
}

// Keep the graph reachable even when a captured drag leaves the overview.
export function overview_offset(origin, delta, map_size, graph_size, stage_size) {
  const offset = origin - (delta * graph_size) / map_size;
  const margin = Math.min(stage_size, graph_size) / 2;
  return Math.max(margin - graph_size, Math.min(stage_size - margin, offset));
}

export function panel_width(width) {
  return Math.max(800, Math.min(2160, Math.ceil(width)));
}

export function resize_panel(state, width, height) {
  const w = panel_width(Math.round(width));
  const h = Math.max(360, Math.min(1440, Math.round(height)));
  if (state.width === w && state.height === h) return false;
  state.width = w;
  state.height = h;
  return true;
}

export function tree_layout(root, expanded, opened) {
  const positions = new Map();
  let y = 0;
  function visit(node, depth) {
    const box = { x: depth * 274, y, w: 218, h: 42 };
    positions.set(node, box);
    if (node.children?.length && expanded.has(node.path)) {
      for (const child of node.children) visit(child, depth + 1);
    } else {
      y += 56;
      if (!node.children && opened?.has(node.path)) {
        const state = opened.get(node.path);
        box.panel = {
          x: box.x,
          y,
          w: state.width ?? state.auto_width ?? 1240,
          h: state.height ?? 600,
        };
        y += box.panel.h + 28;
      }
    }
  }
  visit(root, 0);
  return positions;
}

// DFS layout is ordered by row, including nested folders sharing their first child's row.
export function first_row(boxes, y) {
  let low = 0,
    high = boxes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (boxes[mid].y < y) low = mid + 1;
    else high = mid;
  }
  return low;
}

export function graph_box_at(boxes, x, y) {
  for (let i = first_row(boxes, y - 42); i < boxes.length; i++) {
    const box = boxes[i];
    if (box.y > y) break;
    if (x >= box.x && x < box.x + box.w && y < box.y + box.h) return box;
  }
  return null;
}

export function overview_box_at(boxes, x, y) {
  let low = 0,
    high = boxes.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (boxes[mid].dot.y <= y) low = mid + 1;
    else high = mid;
  }
  for (let i = low - 1; i >= 0; i--) {
    const dot = boxes[i].dot;
    if (y >= dot.y + dot.h) break;
    if (x >= dot.x && x < dot.x + dot.w && y >= dot.y) return boxes[i];
  }
  return null;
}

// Invert the time component of CSS ease (0.25, 0.1, 0.25, 1).
export function atlas_ease(progress) {
  if (progress <= 0) return 0;
  if (progress >= 1) return 1;
  let low = 0,
    high = 1;
  for (let i = 0; i < 16; i++) {
    const t = (low + high) / 2;
    if (t * (0.75 + t * (t - 0.75)) < progress) low = t;
    else high = t;
  }
  const t = (low + high) / 2;
  return t * (0.3 + t * (2.4 - 1.7 * t));
}

export function wire_visibility(anchor, height, top, bottom) {
  return Math.max(
    0,
    Math.min(1, anchor / Math.max(1, top), (height - anchor) / Math.max(1, bottom))
  );
}
