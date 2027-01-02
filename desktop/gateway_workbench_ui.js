const $ = (id) => document.getElementById(id);
const api = window.workbench;
const request = (action, params = {}) =>
  api.request(action, { folder: project?.folder, ...params });
const icons = {
  plus: "M12 5v14M5 12h14",
  folder: "M3 6h6l2 2h10v12H3z",
  search: "M16 16l5 5M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 0 1 15 0",
  arrow: "M4 12h16M13 5l7 7-7 7",
  edit: "M14 6l4 4M4 20l5-1L21 7l-4-4L5 15z",
  hammer: "M3 19l10-10M10 6l4-4 8 8-4 4zM3 19l2 2L15 11",
  play: "M6 4l13 8L6 20z",
  terminal: "M4 6l6 6-6 6M13 18h7",
  clock: "M12 6v6l4 2M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0",
  refresh: "M4 5v6h6M4 11a8 8 0 1 1 2 7",
  pause: "M8 5v14M16 5v14",
  stop: "M5 5h14v14H5z",
  save: "M4 4h13l3 3v13H4zM8 4v6h8V4M8 20v-6h8v6",
  check: "M3 12l6 6L21 6",
  graph: "M4 4h6v6H4zM14 14h6v6h-6zM7 10v7h7",
  bolt: "M14 2L4 14h7l-1 8 10-12h-7z",
  canvas: "M3 4h18v14H3zM8 21h8M3 15l6-5 4 3 3-2 5 4",
  file: "M5 3h10l4 4v14H5zM9 11h6M9 15h6",
  dots: "M5 12h.5M12 12h.5M19 12h.5",
};
function icon(node, key) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  for (const [k, v] of Object.entries({
    class: "ico",
    viewBox: "0 0 24 24",
    stroke: "currentColor",
    fill: "none",
    "stroke-width": key === "dots" ? 3 : 1.7,
    "stroke-linecap": "round",
    "stroke-linejoin": "round",
    "aria-hidden": true,
  }))
    svg.setAttribute(k, v);
  const path = document.createElementNS(svg.namespaceURI, "path");
  path.setAttribute("d", icons[key]);
  svg.append(path);
  node.prepend(svg);
}
function el(tag, text) {
  const node = document.createElement(tag);
  node.textContent = text;
  return node;
}
function button(text, symbol, action) {
  const node = el("button", text);
  node.type = "button";
  if (symbol) icon(node, symbol);
  node.dataset.go = action;
  return node;
}
document.querySelectorAll("[data-icon]").forEach((n) => icon(n, n.dataset.icon));
let project,
  original = "",
  file = "",
  busy = false,
  template = "tidepool",
  entries = [],
  state = {},
  available = false,
  timer;
const dirty = () => project && $("text").value !== original.replace(/\r\n?/g, "\n");
const message = (e) =>
  (e.message || String(e)).replace(/^Error invoking remote method '[^']+': (Error: )?/, "");
function warn(error) {
  $("alert").textContent = message(error);
  $("alert").hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => ($("alert").hidden = true), 6500);
}
mount_window_actions("Workbench", api.request, warn);
$("alert").onclick = () => ($("alert").hidden = true);
function allow_switch() {
  if (busy) {
    warn("Finish or cancel the current command first.");
    return false;
  }
  return !dirty() || confirm("Discard the unsaved changes to " + file + "?");
}
window.addEventListener("beforeunload", (e) => {
  if (dirty() || busy || (!project && $("brief").value.trim())) {
    e.preventDefault();
    e.returnValue = false;
  }
});
function edited() {
  $("dirty").textContent = dirty() ? "Unsaved" : "Saved";
  $("save").disabled = !dirty() || busy;
}
$("text").oninput = edited;
function list() {
  $("new").classList.toggle("selected", !project);
  $("projects").replaceChildren();
  if (!entries.length) $("projects").append(el("p", "Your hushc projects will appear here."));
  for (const entry of entries) {
    const b = button("", entry.canvas ? "canvas" : "file", "");
    b.removeAttribute("data-go");
    b.append(el("span", entry.name));
    b.title = entry.folder;
    if (entry.folder === project?.folder) {
      b.className = "selected";
      if (state.live) {
        const dot = el("i", "");
        dot.className = "on";
        b.append(dot);
      }
    }
    b.onclick = () => choose("select", entry.folder);
    $("projects").append(b);
  }
}
function show_home() {
  if (!allow_switch()) return;
  project = null;
  state = {};
  $("workspace").hidden = true;
  $("home").hidden = false;
  $("path").textContent = "";
  list();
}
$("new").onclick = show_home;
$("open").onclick = () => choose("open");
for (const card of document.querySelectorAll("[data-template]")) {
  card.onclick = () => {
    template = card.dataset.template;
    for (const other of card.parentNode.children) {
      other.classList.toggle("picked", other === card);
      other.setAttribute("aria-pressed", other === card);
    }
    $("name").value = { tidepool: "Tidepool", blank: "My project" }[template];
    $("type").hidden = $("custom").hidden = template !== "blank";
    $("brief").required = template === "blank";
    $("hint").textContent =
      template === "blank"
        ? "Choose a model in the editor before building."
        : "Includes a saved plan. No model needed for the first build.";
  };
}
$("start").onsubmit = (e) => {
  e.preventDefault();
  choose("create", {
    template,
    name: $("name").value.trim(),
    brief: $("brief").value,
    kind: $("kind").value,
  });
};
async function choose(action, input) {
  if (!allow_switch()) return;
  busy = true;
  try {
    const next = await api.request(action, input);
    if (!next) return;
    project = next;
    if (action === "create" && template === "blank") $("brief").value = "";
    state = {};
    entries = [project, ...entries.filter((e) => e.folder !== next.folder)];
    $("path").textContent = $("title").textContent = project.name;
    $("location").textContent = $("location").title = project.folder;
    $("home").scrollTop = 0;
    $("home").hidden = true;
    $("workspace").hidden = false;
    $("file").replaceChildren(...project.files.map((f) => new Option(f, f)));
    file = "";
    original = $("text").value = "";
    $("runbox").hidden = project.canvas;
    $("session").hidden = !project.canvas;
    $("launch").dataset.go = project.canvas ? "preview" : "run";
    $("launch").textContent = project.canvas ? "Preview" : "Run";
    icon($("launch"), "play");
    $("values").value = project.files.includes("Goal.md") ? "[0,0,3,4]" : "[8,5,2]";
    $("result").textContent = "";
    output("Build to check this specification and generate a native executable.");
    list();
    render_tools();
    await read(project.files[0]);
    if ($("text").value.startsWith("# Tidepool\n")) $("values").value = "[1]";
    await refresh();
  } catch (error) {
    warn(error);
  } finally {
    busy = false;
    edited();
  }
}
async function read(name) {
  const text = await request("read", { file: name });
  original = $("text").value = text;
  file = name;
  $("file").value = name;
  edited();
}
$("file").onchange = async () => {
  const next = $("file").value;
  $("file").value = file;
  if (!allow_switch()) return;
  try {
    await read(next);
  } catch (error) {
    warn(error);
  }
};
async function save() {
  if (!dirty()) return;
  const text = original.includes("\r\n")
    ? $("text").value.replaceAll("\n", "\r\n")
    : $("text").value;
  await request("save", { file, original, text });
  original = text;
  edited();
}
async function compiler() {
  if ($("retry").disabled) return;
  $("retry").disabled = true;
  $("setup").hidden = true;
  $("engine").textContent = "Preparing compiler…";
  try {
    available = await request("compiler");
    if (!available)
      throw new Error(
        "No compatible hushc found. Check your HUSHC_BIN override and Rust installation."
      );
  } catch (error) {
    $("setup-error").textContent = error.message;
  } finally {
    $("retry").disabled = false;
    $("setup").hidden = available;
    $("engine").textContent = available ? "Compiler ready" : "Setup failed";
    document.querySelector(".foot i").classList.toggle("on", available);
  }
}
$("retry").onclick = () => compiler().catch(warn);
async function refresh() {
  if (!project) return;
  const active = project;
  const next = await request("state");
  if (active !== project) return;
  if (JSON.stringify(next) !== JSON.stringify(state)) {
    state = next;
    list();
    render_tools();
    if (available) $("engine").textContent = state.daemon ? "Daemon online" : "Compiler ready";
  }
}
setInterval(() => {
  if (!document.hidden) refresh().catch(() => {});
}, 1100);
document.addEventListener("visibilitychange", () => {
  if (!document.hidden) refresh().catch(warn);
});
function render_tools() {
  const live = $("live");
  live.replaceChildren();
  $("state").textContent = state.label || "Stopped";
  document.querySelector(".status i").classList.toggle("on", state.live);
  if (state.live) {
    live.append(
      button(state.paused ? "Resume" : "Pause", state.paused ? "play" : "pause", "pause"),
      button("Send input", "terminal", "input"),
      button("Checkpoint", "save", "checkpoint"),
      button("Reload build", "refresh", "reload"),
      button("Optimize", "bolt", "optimize"),
      button("Save and stop", "stop", "stop")
    );
    if (state.performance) live.append(button("Optimization status", "clock", "optimization"));
  } else
    live.append(
      button("Start or resume", "play", "live"),
      button("Start fresh", "refresh", "fresh")
    );
  $("tools").replaceChildren(
    button("Run tests", "check", "test"),
    button("Verify build", "check", "verify"),
    button("Inspect graph", "graph", "inspect --graph"),
    button("All commands", "dots", "commands")
  );
}
function output(text) {
  $("output").classList.add("active");
  $("history").classList.remove("active");
  $("versions").hidden = true;
  $("log").hidden = false;
  if (text !== undefined) $("log").textContent = text;
}
$("output").onclick = () => output();
function history_rows(text) {
  $("output").classList.remove("active");
  $("history").classList.add("active");
  $("versions").hidden = false;
  $("log").hidden = true;
  $("versions").replaceChildren();
  for (const line of text.split("\n")) {
    const [id, status, , , stamp] = line.split(" ");
    const row = el("div", "");
    row.className = "version";
    if (/^[0-9a-f]{16}$/.test(id)) {
      row.append(
        el("code", id),
        el("span", new Date(stamp).toLocaleString()),
        status === "published" ? el("b", "Published") : button("Restore", null, "rollback " + id)
      );
    } else row.textContent = line;
    $("versions").append(row);
  }
}
api.progress((text) => {
  $("log").textContent += text + "\n";
  $("log").scrollTop = $("log").scrollHeight;
});
$("cancel").onclick = () => request("cancel").catch(warn);

const questions = {
  input: ["Send input", "Enter a declared action and an optional number.", "drop 310"],
  export: ["Export output", "Choose a file name under the build folder.", "frame.ppm"],
  arguments: [
    "Run with arguments",
    "Enter a list or an operation followed by its arguments.",
    "[8,5,2]",
  ],
  operation: ["Verify an operation", "Enter a single operation name.", "run"],
  "gpu-import": [
    "Replace native session?",
    "Validate the portable checkpoint and replace the stopped native session. It will resume paused.",
  ],
  "gpu-export": [
    "Replace portable checkpoint?",
    "Copy the stopped native session over the portable checkpoint.",
  ],
  fresh: ["Start fresh?", "Replace the saved session with the published build's initial state."],
  rollback: [
    "Restore this build?",
    "A live application will try to migrate. An offline restore starts a new session.",
  ],
  rebuild: [
    "Rebuild from scratch?",
    "Generate new definitions with the selected model. This may use paid model requests.",
  ],
};
function ask(action) {
  const key = action.split(" ")[0];
  const [title, description, value] = questions[key];
  $("question").textContent = title;
  $("detail").textContent =
    description + (key === "rollback" ? " Build " + action.split(" ")[1] : "");
  $("value").hidden = value === undefined;
  $("value").value = value || "";
  $("confirm").textContent = title.replace("?", "");
  return new Promise((resolve) => {
    $("prompt").onclose = () =>
      resolve($("prompt").returnValue === "yes" ? $("value").value.trim() : null);
    $("ask").onsubmit = (e) => {
      e.preventDefault();
      $("prompt").close("yes");
    };
    $("back").onclick = () => $("prompt").close("no");
    $("prompt").returnValue = "no";
    $("prompt").showModal();
    if (value) $("value").select();
  });
}
async function go(action) {
  if (action === "commands") return palette();
  if (action === "new") return show_home();
  if (action === "open") return choose("open");
  if (!project || busy) return;
  const key = action.split(" ")[0];
  if (questions[key]) {
    const value = await ask(action);
    if (value === null) return;
    if (questions[key][2] && !value) return warn("Enter an argument.");
    if (value) action = ({ arguments: "run", operation: "verify" }[key] || action) + " " + value;
  }
  if (key === "preview" && dirty()) return warn("Build your edits before opening the preview.");
  if (action === "run") action += " " + $("values").value.trim();
  if (action === "read" && !allow_switch()) return;
  busy = true;
  $("file").disabled = $("text").readOnly = true;
  const local = ["atlas", "save", "reveal", "read"].includes(action);
  const compile = ["build", "rebuild", "test", "run", "emit", "export"].includes(
    action.split(" ")[0]
  );
  try {
    if (action === "read") return await read(file || project.files[0]);
    if (action === "save" || compile || action === "atlas") await save();
    if ((compile || !local) && !available)
      throw new Error(
        $("retry").disabled ? "Compiler setup is still running." : "Retry compiler setup above."
      );
    if (action === "save") return;
    if (local) return await request(action);
    output("");
    $("result").className = "";
    $("result").textContent = "Running…";
    $("cancel").hidden = !compile;
    const text = await request("command", { command: action, model: $("model").value });
    if (action === "history") history_rows(text);
    else output(text);
    $("result").textContent = text.includes("Reload rolled back") ? "Rolled back" : "Complete";
    if (compile && state.live)
      $("log").textContent += "\n\nChoose Reload build to apply changes to the live session.";
    $("log").scrollTop = $("log").scrollHeight;
  } catch (error) {
    if (local) warn(error);
    else {
      output(message(error));
      $("result").textContent = "Failed";
      $("result").className = "error";
    }
  } finally {
    busy = false;
    $("file").disabled = $("text").readOnly = false;
    $("cancel").hidden = true;
    edited();
    await refresh();
  }
}
$("args").onsubmit = (e) => {
  e.preventDefault();
  go("run").catch(warn);
};
document.addEventListener("click", (event) => {
  const action = event.target.closest("[data-go]")?.dataset.go;
  if (action) {
    $("palette").close();
    go(action).catch(warn);
  }
});

const actions = [
  ["New project", "new"],
  ["Open folder", "open"],
  ["Save specification", "save"],
  ["Reload specification", "read"],
  ["Open in Atlas", "atlas"],
  ["Reveal folder", "reveal"],
  ["Build", "build"],
  ["Run tests", "test"],
  ["Run with arguments", "arguments"],
  ["Verify build", "verify"],
  ["Verify operation", "operation"],
  ["Inspect graph", "inspect --graph"],
  ["Inspect assembly", "inspect --assembly"],
  ["Inspect typed IR", "inspect --ir"],
  ["Inspect manifest", "inspect"],
  ["Emit assembly", "emit"],
  ["Export file", "export"],
  ["Rebuild definitions", "rebuild"],
  ["History and rollback", "history"],
  ["Open preview", "preview"],
  ["Preview with Vulkan", "preview vulkan"],
  ["Preview with WebGPU", "preview webgpu"],
  ["Export stopped session to GPU checkpoint", "gpu-export"],
  ["Import GPU checkpoint to native session", "gpu-import"],
  ["Start or resume", "live"],
  ["Start fresh", "fresh"],
  ["Session status", "status"],
  ["Pause or resume", "pause"],
  ["Send input", "input"],
  ["Save checkpoint", "checkpoint"],
  ["Reload build", "reload"],
  ["Optimize in background", "optimize"],
  ["Optimization status", "optimization"],
  ["Save and stop", "stop"],
];
let cursor = 0;
function matches() {
  const filter = $("query").value.trim().toLowerCase();
  const items = actions.filter(
    ([label, cmd], index) =>
      (project || index < 2) && (label + " " + cmd).toLowerCase().includes(filter)
  );
  $("matches").replaceChildren(
    ...items.map(([label, cmd]) => {
      const b = button(label, null, cmd);
      b.append(el("code", { arguments: "run", operation: "verify" }[cmd] || cmd));
      return b;
    })
  );
  if (!items.length) $("matches").textContent = "No matching commands";
  highlight(0);
}
function highlight(index) {
  const buttons = $("matches").querySelectorAll("button");
  if (!buttons.length) return;
  cursor = (index + buttons.length) % buttons.length;
  buttons.forEach((b, i) => b.classList.toggle("hit", i === cursor));
  buttons[cursor].scrollIntoView({ block: "nearest" });
}
function palette() {
  $("query").value = "";
  $("palette").showModal();
  matches();
  $("query").focus();
}
$("palette").onclose = () => $("matches").replaceChildren();
$("commands").onclick = palette;
$("query").oninput = matches;
$("query").onkeydown = (e) => {
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    e.preventDefault();
    highlight(cursor + (e.key === "ArrowDown" ? 1 : -1));
  }
  if (e.key === "Enter") $("matches").querySelector(".hit")?.click();
};
document.addEventListener("keydown", (e) => {
  if (!(e.metaKey || e.ctrlKey) || document.querySelector("dialog[open]")) return;
  const action = { s: "save", k: "commands", b: "build" }[e.key.toLowerCase()];
  if (action) {
    e.preventDefault();
    go(action).catch(warn);
  }
});
async function init() {
  compiler().catch(warn);
  const library = await request("library");
  entries = library.entries;
  list();
  $("model").add(new Option("Saved plan only", ""));
  let first_load = true;
  async function models() {
    const ids = await request("models");
    const preferred = first_load ? library.model : $("model").value;
    first_load = false;
    $("model").replaceChildren(
      new Option("Saved plan only", ""),
      ...ids.map((id) => new Option(id, id))
    );
    $("model").value = ids.includes(preferred) ? preferred : "";
  }
  $("models").onclick = () =>
    models()
      .then(() => {
        if ($("model").length < 2)
          warn("Connect a model in the Hush tray, then refresh this list.");
      })
      .catch(warn);
  const connect = () =>
    models().catch(() => {
      if (first_load) setTimeout(connect, 5000);
    });
  connect();
  if (!navigator.platform.includes("Mac")) document.querySelector("kbd").textContent = "Ctrl K";
  api.select(async (folder) => {
    if (!available) compiler().catch(warn);
    if (busy || dirty() || (!project && $("brief").value.trim()) || project?.folder === folder)
      return;
    try {
      const library = await request("library");
      if (library.entries.some((item) => item.folder === folder)) await choose("select", folder);
    } catch (error) {
      warn(error);
    }
  });
  window.addEventListener("focus", async () => {
    try {
      const { entries: recent } = await request("library");
      entries = recent;
      list();
    } catch (error) {
      warn(error);
    }
  });
  if (entries.some((entry) => entry.folder === library.selected))
    await choose("select", library.selected);
}
init().catch(warn);
