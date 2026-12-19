const mint = "#92efc5";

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
function vector(parent, tag, attributes) {
  const item = document.createElementNS("http://www.w3.org/2000/svg", tag);
  for (const [key, value] of Object.entries(attributes)) item.setAttribute(key, value);
  parent.append(item);
  return item;
}

function toolbar_icon(parent) {
  return vector(parent, "svg", {
    viewBox: "0 0 24 24",
    width: 18,
    height: 18,
    fill: "none",
    stroke: "currentColor",
    "stroke-width": 1.85,
    "aria-hidden": true,
    style: "display: block",
  });
}

export function draw_atlas_icon(parent) {
  const svg = toolbar_icon(parent);
  svg.setAttribute("stroke-linejoin", "round");
  vector(svg, "path", { d: "M2 7 12 2 22 7 12 12Z", fill: "currentColor" });
  vector(svg, "path", { d: "M2 12 12 17 22 12", stroke: "#54d6bf" });
  vector(svg, "path", { d: "M2 17 12 22 22 17", stroke: "#52aac8" });
}

export function draw_revert_icon(parent) {
  vector(toolbar_icon(parent), "path", {
    d: "M9 3L3 9l6 6M3 9h12a6 6 0 0 1 0 12h-4",
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
  });
}

export function draw_terminal_icon(parent) {
  const svg = toolbar_icon(parent);
  vector(svg, "rect", { x: 2, y: 3, width: 20, height: 18, rx: 4 });
  vector(svg, "path", { d: "M6 8l4 4-4 4M13 16h5", "stroke-linecap": "round" });
}

export function draw_branch_icon(parent) {
  const svg = toolbar_icon(parent);
  vector(svg, "path", { d: "M6 8v8M6 13C6 10 18 15 18 9" });
  vector(svg, "circle", { cx: 6, cy: 5, r: 3 });
  vector(svg, "circle", { cx: 6, cy: 19, r: 3 });
  vector(svg, "circle", { cx: 18, cy: 6, r: 3 });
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

export function tree_layout(root, expanded) {
  const positions = new Map();
  let row = 0;
  function visit(node, depth) {
    positions.set(node, { x: depth * 274, y: row * 56, w: 218, h: 42 });
    if (node.children?.length && expanded.has(node.path)) {
      for (const child of node.children) visit(child, depth + 1);
    } else row++;
  }
  visit(root, 0);
  return positions;
}

export function draw_tree(parent, root, expanded, selected, open) {
  const positions = tree_layout(root, expanded);
  const svg = vector(parent, "svg", { class: "connections", width: 1, height: 1 });
  for (const [node, box] of positions) {
    const item = button(parent, "", node.path || node.name, () => open(node), "node card entry");
    box.item = item;
    item.style.left = box.x + "px";
    item.style.top = box.y + "px";
    item.classList.toggle("selected", node === selected);
    const active = expanded.has(node.path);
    element(item, "b", node.status, node.children ? (active ? "▾" : "▸") : node.status?.[0] || "◇");
    element(item, "strong", "", node.name);
    if (node.children) {
      item.ariaExpanded = String(active);
      element(item, "span", "", String(node.children.length));
    }
    if (!node.parent) continue;
    const start = positions.get(node.parent);
    const x = start.x + start.w,
      y = start.y + start.h / 2;
    const end = box.y + box.h / 2;
    vector(svg, "path", {
      d: `M${x} ${y} H${x + 26} V${end} H${box.x}`,
      fill: "none",
      stroke: node === selected ? mint : "#566879",
      "stroke-width": 1.5,
    });
  }
  return positions;
}
