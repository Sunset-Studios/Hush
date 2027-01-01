// Loaded by both sandboxed panels. Each request stays on its own window's IPC channel.
function mount_window_actions(title, request, report) {
  const group = document.createElement("div");
  group.className = "window-actions";
  group.setAttribute("role", "group");
  group.setAttribute("aria-label", "Window controls");
  for (const [id, label, d] of [
    ["minimize", "Minimize", "M5 12h14"],
    ["maximize", "Maximize or restore", "M5 5h14v14H5z"],
    ["close", "Close " + title, "M5 5l14 14M19 5L5 19"],
  ]) {
    const button = document.createElement("button");
    button.id = id;
    button.type = "button";
    button.title = label;
    button.setAttribute("aria-label", label);
    button.onclick = () => request(id).catch(report);
    const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    const path = document.createElementNS(svg.namespaceURI, "path");
    path.setAttribute("d", d);
    path.setAttribute("fill", "none");
    path.setAttribute("stroke", "currentColor");
    path.setAttribute("stroke-width", "1.7");
    path.setAttribute("stroke-linecap", "round");
    path.setAttribute("stroke-linejoin", "round");
    svg.append(path);
    button.append(svg);
    group.append(button);
  }
  document.querySelector("header").append(group);
}
