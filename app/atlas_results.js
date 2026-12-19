import { element } from "./atlas_graph.js";
import { family, fit_label, surface_renderer } from "./atlas_canvas.js";
import { row_height, list_padding, result_at, reveal_result } from "./atlas_search.js";
import { white, mint, muted } from "./widgets.js";

const colors = {
  file: "#a8d4ff",
  folder: "#ffd394",
  class: "#ffd394",
  struct: "#ffd394",
  method: mint,
  function: mint,
};
const hints = [
  ["↑ ↓", "Move"],
  ["Enter", "Open"],
  ["Esc", "Close"],
  ["@", "Symbols"],
];
const name_font = `700 13px ${family}`,
  path_font = `12px ${family}`,
  badge_font = `600 11px ${family}`;

function fill(ctx, x, y, w, h, r, color) {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, r);
  ctx.fillStyle = color;
  ctx.fill();
}

function draw_hints(ctx, width) {
  ctx.font = `11px ${family}`;
  let x = 14;
  for (const [key, action] of hints) {
    const w = ctx.measureText(key).width + 12;
    const end = ctx.measureText(action).width;
    if (key === "@") x = width - 20 - w - end;
    ctx.beginPath();
    ctx.roundRect(x + 0.5, 9.5, w - 1, 17, 3.5);
    ctx.strokeStyle = "#475567";
    ctx.stroke();
    ctx.fillStyle = "#e0e7ef";
    ctx.fillText(key, x + 6, 19);
    ctx.fillStyle = muted;
    ctx.fillText(action, x + w + 6, 19);
    x += w + 18 + end;
  }
}

function label(ctx, text, query, x, y, width, detail) {
  ctx.font = detail ? path_font : name_font;
  const visible = fit_label(ctx, text, width, detail);
  const start = query ? visible.toLowerCase().indexOf(query) : -1;
  const base = detail ? muted : white;
  ctx.fillStyle = base;
  if (start < 0) {
    ctx.fillText(visible, x, y);
    return;
  }
  const prefix = visible.slice(0, start),
    match = visible.slice(start, start + query.length);
  ctx.fillText(prefix, x, y);
  x += ctx.measureText(prefix).width;
  const w = ctx.measureText(match).width;
  fill(ctx, x, y - 9, w, 16, 3, "#92efc51a");
  ctx.fillStyle = mint;
  ctx.fillText(match, x, y);
  ctx.fillStyle = base;
  ctx.fillText(visible.slice(start + query.length), x + w, y);
}

function draw_row(ctx, row, y, width, query, active) {
  if (active) {
    fill(ctx, 6, y, width - 12, row_height, 8, "#304949");
    ctx.save();
    ctx.clip();
    ctx.fillStyle = mint;
    ctx.fillRect(6, y, 3, row_height);
    ctx.restore();
  }
  ctx.font = badge_font;
  const badge = ctx.measureText(row.kind).width + 14;
  const x = width - 18 - badge;
  const color = colors[row.kind] ?? "#cbbaff";
  fill(ctx, x, y + 16, badge, 20, 5, color + "1a");
  ctx.fillStyle = color;
  ctx.fillText(row.kind, x + 7, y + 27);
  label(ctx, row.name, query, 18, y + 18, x - 32, false);
  label(ctx, row.path, row.node.file ? "" : query, 18, y + 36, x - 32, true);
}

// The browser owns text input and scrolling; only visible rows are drawn, with pooled fallback options for assistive technology.
export function mount_search(header, lookup, open) {
  const box = element(header, "div", "search-box");
  const search = element(box, "input");
  search.placeholder = "Files or @symbols…   ⌘ K";
  search.type = "search";
  search.role = "combobox";
  search.ariaLabel = "Search files, folders and definitions";
  search.setAttribute("aria-autocomplete", "list");
  const results = element(box, "div", "results");
  const list = element(results, "div", "search-list");
  list.id = "atlas-results";
  list.role = "listbox";
  list.ariaLabel = "Search results";
  search.setAttribute("aria-controls", list.id);
  const spacer = element(list, "div");
  const canvas = element(spacer, "canvas");
  const keys = element(results, "canvas", "search-hints");
  keys.ariaLabel = hints.flat().join(" ");
  surface_renderer(keys, draw_hints);
  let active = -1,
    count = 0,
    width = 0,
    height = 0,
    query = "",
    empty = "";
  const rows = [];
  const invalidate = surface_renderer(canvas, (ctx, w, h) => {
    width = w;
    height = h;
    if (!count) {
      ctx.textAlign = "center";
      ctx.font = `13px ${family}`;
      ctx.fillStyle = white;
      ctx.fillText(empty, w / 2, h / 2 + 1, w - 32);
      return;
    }
    const offset = list.scrollTop;
    for (let i = Math.max(0, Math.floor((offset - list_padding) / row_height)); i < count; i++) {
      const y = list_padding + i * row_height - offset;
      if (y >= h) break;
      draw_row(ctx, rows[i], y, w, query, i === active);
    }
  });
  function select(index) {
    if (active >= 0) rows[active].option.ariaSelected = "false";
    active = index;
    invalidate();
    if (index < 0) return search.removeAttribute("aria-activedescendant");
    const option = rows[index].option;
    option.ariaSelected = "true";
    search.setAttribute("aria-activedescendant", option.id);
  }
  function close() {
    results.hidden = true;
    search.ariaExpanded = "false";
    select(-1);
  }
  close();
  function choose(index) {
    if (index < 0 || index >= count) return;
    search.blur();
    open(rows[index].node);
  }
  function find() {
    const matches = lookup(search.value);
    const text = search.value.trim().toLowerCase();
    query = text.replace(/^@\s*/, "");
    count = matches.length;
    for (let i = 0; i < count; i++) {
      if (!rows[i]) {
        const option = element(canvas, "span");
        option.role = "option";
        option.id = `atlas-result-${i}`;
        option.onclick = () => choose(i);
        rows.push({ option, node: null, name: "", kind: "", path: "" });
      }
      const row = rows[i],
        node = matches[i];
      row.node = node;
      row.name = node.owner ? `${node.owner}.${node.name}` : node.name;
      row.kind = node.file
        ? node.method
          ? "method"
          : node.kind
        : node.children
          ? "folder"
          : "file";
      row.path = node.file ? `${node.file.path}:${node.line}` : node.path || "Project root";
      row.option.hidden = false;
      row.option.ariaLabel = `${row.name} · ${row.kind} · ${row.path}`;
    }
    for (let i = count; i < rows.length; i++) {
      rows[i].option.hidden = true;
      rows[i].node = null;
    }
    empty = count
      ? ""
      : text.startsWith("@")
        ? "No definitions found. Remove @ to include files and folders."
        : "No matches. Try a shorter name or part of a path.";
    canvas.ariaLabel = empty;
    canvas.title = "";
    spacer.style.height = `${count ? count * row_height + 2 * list_padding : 68}px`;
    results.hidden = false;
    search.ariaExpanded = "true";
    list.scrollTop = 0;
    select(count ? 0 : -1);
  }
  function hit(event) {
    return result_at(event.offsetX, event.offsetY + list.scrollTop, width, count);
  }
  canvas.onpointermove = (event) => {
    const index = hit(event);
    canvas.style.cursor = index >= 0 ? "pointer" : "";
    canvas.title = rows[index]?.option.ariaLabel || "";
    if (index >= 0 && index !== active) select(index);
  };
  canvas.onclick = (event) => {
    if (event.target === canvas) choose(hit(event));
  };
  list.onscroll = invalidate;
  results.onmousedown = (event) => event.preventDefault();
  search.onfocus = search.oninput = find;
  search.onblur = close;
  search.onkeydown = (event) => {
    if (event.isComposing) return;
    if (event.key === "Escape" || event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      if (event.key === "Escape") search.blur();
      else choose(active);
    } else if (count && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault();
      select((active + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
      list.scrollTop = reveal_result(active, list.scrollTop, height || list.clientHeight);
    }
  };
  return search;
}
