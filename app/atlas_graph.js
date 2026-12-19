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

export function draw_edges(parent, positions, selected) {
  const svg = vector(parent, "svg", { class: "connections", width: 1, height: 1 });
  for (const [node, box] of positions) {
    const seen = new Set();
    for (const { to } of node.links) {
      if (!positions.has(to) || seen.has(to)) continue;
      seen.add(to);
      const end = positions.get(to),
        vertical = Math.abs(end.x - box.x) < box.w,
        right = vertical ? end.y > box.y : end.x > box.x;
      const x = box.x + (right ? box.w : 0),
        y = box.y + box.h * 0.55;
      const enter_right = vertical ? right : !right;
      const tx = end.x + (enter_right ? end.w : 0),
        ty = end.y + end.h * 0.55;
      const bend =
        (right ? 1 : -1) *
        (vertical
          ? 56 + Math.min(160, Math.abs(ty - y) * 0.18)
          : Math.max(65, Math.abs(tx - x) * 0.52));
      const active = node === selected || to === selected;
      const color = active ? mint : "#55667d";
      vector(svg, "path", {
        d: `M${x} ${y} C${x + bend} ${y} ${tx + (vertical ? bend : -bend)} ${ty} ${tx} ${ty}`,
        stroke: color,
        "stroke-width": active ? 2.5 : 1.5,
        fill: "none",
        class: active ? "flow" : "",
      });
      vector(svg, "path", {
        d: `M${tx} ${ty}l${enter_right ? 10 : -10} -5v10Z`,
        fill: color,
      });
    }
  }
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

export function execution_layout(nodes, selected) {
  const positions = new Map();
  const local = nodes.filter((node) => node.file === selected.file).sort((a, b) => a.line - b.line);
  const external = nodes.filter((node) => node.file !== selected.file);
  const callees = new Set(selected.links.map((edge) => edge.to));
  const left = external.some((node) => !callees.has(node)) ? 370 : 0;
  let y = 0,
    previous = local[0].line,
    right = left;
  for (const node of local) {
    const x = left + (node.depth ?? 0) * 90;
    right = Math.max(right, x);
    y += Math.min(100, (node.line - previous) * 3);
    positions.set(node, { x, y });
    y += 122;
    previous = node.line;
  }
  for (const outgoing of [false, true]) {
    const lane = external.filter((node) => callees.has(node) === outgoing);
    let top = Math.max(0, positions.get(selected).y - (lane.length - 1) * 64);
    for (const node of lane) {
      positions.set(node, { x: outgoing ? right + 370 : 0, y: top });
      top += 128;
    }
  }
  return positions;
}

export function draw_nodes(parent, nodes, selected, select, enter) {
  const positions = execution_layout(nodes, selected);
  const uses = new Set(selected.links.map((edge) => edge.to));
  nodes.forEach((node) => {
    const item = button(parent, "", node.file.path, () => select(node), "node card");
    item.ondblclick = () => enter(node);
    item.classList.toggle("selected", node === selected);
    const kind =
      node.file === selected.file
        ? node.owner
          ? `ƒ   ${node.owner}`
          : "ƒ   FUNCTION"
        : uses.has(node)
          ? "↗   CALLEE"
          : "↙   CALLER";
    element(item, "small", "", kind);
    element(item, "strong", "", node.name + (node.name !== node.file.name ? "( )" : ""));
    element(item, "span", "", `${node.file.name}:${node.line}`);
    Object.assign(positions.get(node), { w: 248, h: 100, item });
  });
  for (const box of positions.values()) {
    box.item.style.left = box.x + "px";
    box.item.style.top = box.y + "px";
  }
  return positions;
}
