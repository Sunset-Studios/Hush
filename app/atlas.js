import { index_sources, filesystem_tree } from "./atlas_index.js";
import {
  button,
  element,
  draw_atlas_icon,
  draw_branch_icon,
  draw_tree,
  draw_nodes,
  draw_edges,
} from "./atlas_graph.js";
import { create_editors, draw_code, draw_diff } from "./atlas_editor.js";
import { draw_preview } from "./atlas_preview.js";
import { mount_terminal } from "./atlas_terminal.js";
import "./atlas.css";

const filesystem = 0,
  execution = 1,
  code = 2;
const levels = ["Filesystem", "Execution", "Code"];
const clamp = (n, min, max) => Math.min(max, Math.max(min, n));
function neighborhood(nodes, focus) {
  return [
    ...new Set([
      focus,
      ...focus.links.map((edge) => edge.to),
      ...nodes.filter((node) => node.links.some((edge) => edge.to === focus)),
    ]),
  ];
}

export async function mount_atlas() {
  document.title = "Atlas · Hush";
  const root = document.body;
  root.className = "atlas";
  root.replaceChildren();
  const header = element(root, "header", "bar");
  const home = button(header, "", "Filesystem", () => go(filesystem, tree.root), "brand");
  home.setAttribute("aria-label", "Atlas filesystem");
  draw_atlas_icon(home);
  home.disabled = true;
  const back = button(header, "←", "Back (Alt+Left)", () => travel(past, future));
  const forward = button(header, "→", "Forward (Alt+Right)", () => travel(future, past));
  back.disabled = forward.disabled = true;
  const crumb = element(header, "div", "grow");
  const actions = element(header, "div", "window-actions");
  button(actions, "−", "Minimize", () => window.hush.atlasMinimize());
  button(actions, "□", "Maximize or restore", () => window.hush.atlasMaximize());
  button(actions, "×", "Close Atlas", () => window.close(), "close");
  const loading = element(root, "div", "loading", "Indexing checkout…");
  let project;
  try {
    project = await window.hush.atlasIndex();
  } catch (error) {
    loading.textContent = error.message;
    return;
  }
  loading.remove();
  home.disabled = false;
  document.title = `${project.name} · Atlas`;
  let index = index_sources(project.files, project.paths);
  let full_tree = filesystem_tree(index.files, project.name, project.directories),
    tree = full_tree;
  const folders = new Set([""]);
  let expanded = folders,
    filtered = false,
    changes;
  const past = [],
    future = [];
  let level = filesystem,
    focus = tree.root,
    isolate = false,
    graph_origin,
    cleanup;
  let positions = new Map(),
    scale = 1,
    x = 0,
    y = 0;
  let saving = false;
  const editors = create_editors(status);
  const search = element(header, "input");
  search.placeholder = "Find symbol…      ⌘ K";
  search.type = "search";
  const results = element(header, "div", "results");
  results.hidden = true;
  const refresh = button(header, "↻", "Refresh Changes", () => load_changes(), "refresh");
  refresh.setAttribute("aria-label", "Refresh Changes");
  refresh.hidden = true;
  const toggle = button(header, "", "Git changes", toggle_changes);
  toggle.setAttribute("aria-label", "Git changes");
  toggle.disabled = !project.branch;
  draw_branch_icon(toggle);
  const stage = element(root, "main");
  const world = element(stage, "section", "world");
  const details = element(stage, "aside");
  const map = element(stage, "div", "map");
  mount_terminal(header, root, warn);
  const footer = element(root, "footer", "bar");
  element(footer, "span", "", project.branch || project.name);
  const message = element(footer, "span", "grow");
  const counts = element(footer, "span");
  const notice = element(root, "div", "notice");
  notice.hidden = true;
  notice.onclick = () => (notice.hidden = true);
  function warn(text) {
    notice.hidden = false;
    notice.textContent = text + "    ×";
  }
  if (project.errors.length) warn(project.errors.join("\n"));
  function snapshot() {
    return {
      filtered,
      level,
      path: focus.file?.path ?? focus.path,
      directory: !!focus.children,
      origin:
        level === execution && graph_origin !== focus
          ? { path: graph_origin.file.path, name: graph_origin.name, line: graph_origin.line }
          : null,
      name: focus.file && focus.name,
      line: focus.line,
      isolate,
      x,
      y,
      scale,
      expanded: level === filesystem ? [...expanded] : null,
    };
  }
  function remember() {
    past.push(snapshot());
    if (past.length > 100) past.shift();
    future.length = 0;
  }
  function restore(view) {
    filtered = view.filtered;
    tree = filtered ? changes.tree : full_tree;
    expanded = filtered ? changes.expanded : folders;
    if (view.expanded) {
      expanded.clear();
      for (const path of view.expanded) expanded.add(path);
    }
    const files = filtered ? changes.files : index.files;
    const file = view.directory
      ? tree.directories.get(view.path)
      : files.find((f) => f.path === view.path);
    const functions = view.level === filesystem ? [] : file?.functions || [];
    focus =
      functions.find((fn) => fn.name === view.name && fn.line === view.line) ||
      functions.find((fn) => fn.name === view.name) ||
      (view.name ? functions[0] : null) ||
      file ||
      tree.root;
    level = file ? view.level : filesystem;
    isolate = view.isolate;
    const selected = focus;
    if (view.origin) {
      focus =
        index.functions.find(
          (fn) =>
            fn.file.path === view.origin.path &&
            fn.name === view.origin.name &&
            fn.line === view.origin.line
        ) || selected;
    }
    render();
    if (positions.has(selected)) select(selected);
    if (level < code && file) {
      ({ x, y, scale } = view);
      transform();
    }
  }
  function travel(from, to) {
    if (!from.length) return;
    to.push(snapshot());
    restore(from.pop());
  }
  function toggle_changes() {
    if (!filtered) return load_changes();
    remember();
    filtered = false;
    tree = full_tree;
    expanded = folders;
    go(filesystem, tree.root, false);
  }
  async function load_changes({ resume = false, initial = false } = {}) {
    toggle.disabled = refresh.disabled = true;
    try {
      const rows = await window.hush.atlasChanges();
      const files = rows.map(({ path, status }) => ({
        path,
        status,
        name: path.split("/").at(-1),
        preview: true,
        functions: [],
      }));
      const changed_tree = filesystem_tree(files, project.name);
      if (resume) {
        changes = { files, tree: changed_tree, expanded: changes.expanded };
        restore(snapshot());
        return;
      }
      if (!filtered && !initial) remember();
      tree = changed_tree;
      expanded = changes?.expanded || new Set([""]);
      changes = { files, tree, expanded };
      filtered = true;
      go(filesystem, tree.root, false);
    } catch (error) {
      warn(error.message);
    } finally {
      toggle.disabled = refresh.disabled = false;
    }
  }
  function status() {
    message.textContent = editors.drafts.size
      ? `${editors.drafts.size} unsaved · graph reflects disk`
      : level === code && focus.preview
        ? "Read only   /   Esc to return to filesystem"
        : level === filesystem
          ? "Click a file for execution or preview   /   Drag to pan"
          : level < code
            ? "Drag to pan   /   Double-click to enter   /   Esc to step back"
            : "⌘ / Ctrl S to save   ·   Esc to step back";
    if (filtered) {
      message.textContent =
        level === code
          ? `${editors.drafts.size ? editors.drafts.size + " unsaved   /   " : ""}Esc to return to Changes`
          : changes.files.length
            ? "On-disk changes   /   Click a file to review its diff"
            : "Working tree clean";
      counts.textContent = `${changes.files.length} changed`;
      return;
    }
    counts.textContent = `${index.files.length} files${project.skipped ? "   ·   " + project.skipped + " not indexed" : ""}`;
  }
  const trail = new Map();
  function context(node = focus) {
    let file = node.file || node;
    while (file?.children)
      file = trail.get(file) || file.children.find((child) => !child.children) || file.children[0];
    if (!file) return {};
    const fn = node.file ? node : trail.get(file) || file.functions[0];
    return { file, fn };
  }
  function open_entry(node) {
    if (!node.children) return go(execution, node);
    if (expanded.has(node.path)) expanded.delete(node.path);
    else expanded.add(node.path);
    focus = node;
    render(true);
  }
  function go(next, node = focus, record = true) {
    if (next < filesystem || next >= levels.length) return;
    const { file, fn } = context(node);
    if (!file && next !== filesystem) return warn("Select a file first.");
    if (file?.preview && next === execution) next = code;
    const anchor = positions.get(node)?.item.getBoundingClientRect();
    const direction = next - level;
    if (fn) trail.set(file, fn);
    const target = next === filesystem ? node.file || node : (fn ?? file);
    if (record && (level !== next || focus !== target)) remember();
    focus = target;
    for (let dir = file?.parent; dir; dir = dir.parent) trail.set(dir, file);
    if (next === filesystem) {
      for (let dir = focus.parent; dir; dir = dir.parent) expanded.add(dir.path);
    }
    level = next;
    isolate = false;
    render();
    if (direction) {
      const rect = stage.getBoundingClientRect();
      const origin = anchor
        ? `${anchor.left + anchor.width / 2 - rect.left}px ${anchor.top + anchor.height / 2 - rect.top}px`
        : "50% 50%";
      stage.animate(
        [
          {
            opacity: 0.35,
            transformOrigin: origin,
            transform: `scale(${direction > 0 ? 0.78 : 1.16})`,
          },
          { opacity: 1, transformOrigin: origin, transform: "scale(1)" },
        ],
        { duration: 300, easing: "ease-out" }
      );
    }
  }
  function select(node) {
    if (node === focus) return;
    positions.get(focus)?.item.classList.remove("selected");
    const path = context(node);
    trail.set(path.file, path.fn);
    focus = node;
    positions.get(node).item.classList.add("selected");
    world.querySelector(".connections")?.remove();
    draw_edges(world, positions, focus);
    inspect();
    breadcrumbs();
    minimap();
  }
  function breadcrumbs() {
    const { file, fn } = context();
    crumb.textContent = [
      project.name,
      filtered ? "Changes" : null,
      level ? file.path : focus.path,
      level >= execution ? fn?.name : null,
      focus.status && level === code
        ? "Diff"
        : focus.preview && level === code
          ? "Preview"
          : levels[level],
    ]
      .filter(Boolean)
      .join("   /   ");
    crumb.title = crumb.textContent;
  }
  function inspect() {
    details.replaceChildren();
    element(details, "small", "", levels[level].toUpperCase());
    element(details, "h2", "", focus.name);
    element(details, "span", "", focus.path || `${focus.file.path}:${focus.line}`);
    const list = element(details, "div", "list");
    const unique = new Set(focus.links.map((edge) => edge.to));
    for (const other of unique)
      button(list, `↗   ${other.name}`, other.name, () => go(level, other));
    button(
      details,
      isolate ? "Show file" : "Isolate calls",
      "Toggle direct callers and callees",
      () => {
        isolate = !isolate;
        render();
      }
    );
    button(details, "Open code   ↵", "Enter", () => go(level + 1), "primary");
  }
  function transform() {
    world.style.transform = `translate(${x}px,${y}px) scale(${scale})`;
    stage.style.backgroundPosition = `${x}px ${y}px`;
  }
  function center(box) {
    x = (stage.clientWidth - 248) / 2 - scale * (box.x + box.w / 2);
    y = stage.clientHeight / 2 - scale * (box.y + box.h / 2);
    transform();
  }
  function minimap() {
    map.replaceChildren();
    map.hidden = positions.size < 2;
    if (map.hidden) return;
    const boxes = [...positions.values()];
    const width = Math.max(...boxes.map((b) => b.x + b.w)),
      height = Math.max(...boxes.map((b) => b.y + b.h));
    for (const [node, box] of positions) {
      const dot = button(
        map,
        "",
        node.name,
        () => {
          if (level === filesystem) node.children ? go(filesystem, node) : open_entry(node);
          else {
            select(node);
            center(box);
          }
        },
        node === focus ? "active" : ""
      );
      Object.assign(dot.style, {
        left: (100 * box.x) / width + "%",
        top: (100 * box.y) / height + "%",
        width: (90 * box.w) / width + "%",
        height: (90 * box.h) / height + "%",
      });
    }
  }
  function render(keep_position = false) {
    back.disabled = !past.length;
    forward.disabled = !future.length;
    toggle.classList.toggle("active", filtered);
    toggle.ariaPressed = String(filtered);
    refresh.hidden = !filtered;
    cleanup?.();
    cleanup = null;
    editors.clear();
    world.replaceChildren();
    positions.clear();
    breadcrumbs();
    status();
    world.classList.toggle("code", level >= code);
    details.hidden = level !== execution;
    map.hidden = level >= code;
    if (level >= code) {
      world.style.transform = "";
      if (focus.status) {
        cleanup = draw_diff(world, focus, index, editors, save, revert, (node) => {
          remember();
          filtered = false;
          tree = full_tree;
          expanded = folders;
          go(code, node, false);
        });
        return;
      }
      if (focus.preview) {
        cleanup = draw_preview(world, focus);
        return;
      }
      cleanup = draw_code(world, focus, index.functions, editors, save, (node) => go(level, node));
      return;
    }
    const width = stage.clientWidth - (level === execution ? 270 : 0),
      height = stage.clientHeight - 90;
    if (level === filesystem) {
      positions = draw_tree(world, tree.root, expanded, focus, open_entry);
      const box = positions.get(focus);
      scale = 1;
      if (!keep_position) {
        x = 32 - Math.max(0, box.x + box.w - width + 64);
        y = 40 - Math.max(0, box.y - height / 2);
      } else if (expanded.has(focus.path)) {
        x = Math.min(x, width - box.x - 492);
      }
      transform();
      minimap();
      return;
    }
    inspect();
    const { file } = context();
    graph_origin = focus;
    const neighbors = neighborhood(index.functions, focus);
    const nodes = isolate ? neighbors : [...new Set([...file.functions, ...neighbors])];
    positions = draw_nodes(world, nodes, focus, select, (node) => go(level + 1, node));
    draw_edges(world, positions, focus);
    const boxes = [...positions.values()];
    const w = Math.max(...boxes.map((b) => b.x + b.w)),
      h = Math.max(...boxes.map((b) => b.y + b.h));
    scale = clamp(Math.min(width / w, height / h), 0.75, 1.45);
    if (w * scale > width || h * scale > height) center(positions.get(focus));
    else {
      x = 12 + (width - w * scale) / 2;
      y = (stage.clientHeight - h * scale) / 2;
      transform();
    }
    minimap();
  }
  async function reindex() {
    project = await window.hush.atlasIndex();
    index = index_sources(project.files, project.paths);
    full_tree = filesystem_tree(index.files, project.name, project.directories);
    trail.clear();
    if (changes) await load_changes({ resume: true });
    else restore(snapshot());
  }
  async function revert(file, version) {
    if (saving) return;
    saving = true;
    try {
      if (await window.hush.atlasRevert(file.path, version)) {
        editors.drafts.delete(file.path);
        await reindex();
      }
    } catch (error) {
      warn(error.message);
    } finally {
      saving = false;
    }
  }
  async function save(file) {
    if (saving || !file) return;
    const draft = editors.drafts.get(file.path);
    if (!draft) return;
    if (draft.original !== file.text)
      return warn("File changed on disk. Cannot save a stale draft.");
    saving = true;
    try {
      await window.hush.atlasSave(file.path, draft.text);
      const latest = editors.drafts.get(file.path);
      if (latest === draft) editors.drafts.delete(file.path);
      else if (latest) latest.original = draft.text;
      await reindex();
    } catch (error) {
      warn(error.message);
    } finally {
      saving = false;
    }
  }
  function find() {
    const query = search.value.toLowerCase().trim();
    results.replaceChildren();
    results.hidden = false;
    const nodes = filtered ? changes.files : [...index.files, ...index.functions];
    for (const node of [...tree.directories.values(), ...nodes]) {
      const label = node.path || node.name;
      if (!label.toLowerCase().includes(query)) continue;
      button(
        results,
        label + (node.file ? `    ·    ${node.file.path}:${node.line}` : ""),
        label,
        () => {
          search.blur();
          results.hidden = true;
          if (node.children) expanded.add(node.path);
          go(node.children ? filesystem : node.path ? execution : code, node);
        }
      );
      if (results.childElementCount >= 25) break;
    }
    if (!results.childElementCount) results.textContent = "No matches";
  }
  search.onfocus = search.oninput = find;
  search.onkeydown = (e) => {
    if (e.key === "Enter") results.firstElementChild?.click();
  };
  document.onpointerdown = (e) => {
    if (e.target !== search && !results.contains(e.target)) results.hidden = true;
  };
  window.onkeydown = (e) => {
    const mod = e.metaKey || e.ctrlKey;
    if (
      e.altKey &&
      ["ArrowLeft", "ArrowRight"].includes(e.key) &&
      !e.target.closest("input,.cm-editor")
    ) {
      e.preventDefault();
      (e.key === "ArrowLeft" ? back : forward).click();
    } else if (mod && e.key === "k") {
      e.preventDefault();
      search.focus();
      search.select();
      find();
    } else if (mod && e.key === "s") {
      e.preventDefault();
      for (const [fn, view] of editors.views)
        if (view.hasFocus) {
          if (!view.state.readOnly) save(fn.file);
          return;
        }
      if (filtered && level === code) {
        const main = editors.views.entries().next().value;
        if (main && !main[1].state.readOnly) save(main[0].file);
      } else if (!filtered) save(context().file);
    } else if (e.key === "Escape") {
      if (!results.hidden) {
        results.hidden = true;
        search.blur();
      } else go(level === code && focus.preview ? filesystem : level - 1);
    } else if (e.key === "Enter" && document.activeElement === root) go(level + 1);
  };
  window.onbeforeunload = (e) => {
    if (editors.drafts.size || saving) {
      e.preventDefault();
      e.returnValue = "";
    }
  };
  let dragging = false;
  stage.onpointerdown = (e) => {
    if (level >= code || e.target.closest("aside,button,.map")) return;
    stage.setPointerCapture(e.pointerId);
    dragging = true;
  };
  stage.onpointermove = (e) => {
    if (dragging) {
      x += e.movementX;
      y += e.movementY;
      transform();
    }
  };
  stage.onlostpointercapture = () => (dragging = false);
  window.onresize = () => {
    if (level < code) render();
  };
  if (project.branch) await load_changes({ initial: true });
  if (!filtered) render();
}
