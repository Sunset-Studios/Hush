import { atlas_search } from "./atlas_search.js";
import { index_sources, filesystem_tree } from "./atlas_index.js";
import {
  button,
  element,
  draw_atlas_icon,
  draw_branch_icon,
  draw_tree,
  zoom_offset,
  overview_offset,
} from "./atlas_graph.js";
import { create_editors, draw_code, draw_diff } from "./atlas_editor.js";
import { draw_preview } from "./atlas_preview.js";
import { mount_terminal } from "./atlas_terminal.js";
import "./atlas.css";

const filesystem = 0,
  code = 1;
const levels = ["Filesystem", "Code"];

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
  let full_search = atlas_search(full_tree, index.files);
  const folders = new Set([""]);
  let expanded = folders,
    filtered = false,
    changes;
  const past = [],
    future = [];
  let level = filesystem,
    focus = tree.root,
    cleanup;
  let positions = new Map(),
    x = 0,
    y = 0,
    zoom = 1;
  let saving = false;
  const editors = create_editors(status);
  const search = mount_search(
    header,
    (text) => (filtered ? changes : full_search).search(text),
    (node) => {
      if (node.file) return open_definition(node);
      if (node.children) expanded.add(node.path);
      go(node.children ? filesystem : code, node);
    }
  );
  const refresh = button(header, "↻", "Refresh Changes", () => load_changes(), "refresh");
  refresh.setAttribute("aria-label", "Refresh Changes");
  refresh.hidden = true;
  const toggle = button(header, "", "Git changes", toggle_changes);
  toggle.setAttribute("aria-label", "Git changes");
  toggle.disabled = !project.branch;
  draw_branch_icon(toggle);
  const stage = element(root, "main");
  const world = element(stage, "section", "world");
  const map = element(stage, "div", "map");
  const viewport = element(map, "div", "map-viewport");
  const controls = element(stage, "div", "graph-controls");
  button(controls, "Expand all", "Expand all folders", () => set_folders(true));
  button(controls, "Collapse all", "Collapse all folders", () => set_folders(false));
  button(controls, "−", "Zoom out", () => zoom_to(target_zoom / 1.25));
  const scale = button(controls, "100%", "Reset zoom", () => zoom_to(1), "zoom-value");
  button(controls, "+", "Zoom in", () => zoom_to(target_zoom * 1.25));
  let graph_width,
    graph_height,
    target_zoom = zoom,
    zoom_frame,
    anchor_x,
    anchor_y;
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
      name: focus.file && focus.name,
      line: focus.line,
      x,
      y,
      zoom,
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
    const symbols = view.level === filesystem ? [] : file?.symbols || [];
    focus =
      symbols.find((fn) => fn.name === view.name && fn.line === view.line) ||
      symbols.find((fn) => fn.name === view.name) ||
      (view.name ? file?.functions[0] : null) ||
      file ||
      tree.root;
    level = file ? view.level : filesystem;
    zoom = view.zoom;
    render();
    if (level === filesystem && file) {
      ({ x, y } = view);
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
      const { search } = atlas_search(changed_tree, files, full_search.definitions);
      if (resume) {
        changes = { files, tree: changed_tree, expanded: changes.expanded, search };
        restore(snapshot());
        return;
      }
      if (!filtered && !initial) remember();
      tree = changed_tree;
      expanded = new Set(tree.directories.keys());
      changes = { files, tree, expanded, search };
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
      ? `${editors.drafts.size} unsaved`
      : level === code && focus.preview && !editors.views.size
        ? "Read only   /   Esc to return to filesystem"
        : level === filesystem
          ? "Click a file to open it   /   Drag to pan   /   Scroll to zoom"
          : "⌘ / Ctrl S to save   ·   Esc to return to filesystem";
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
  function set_folders(open) {
    expanded.clear();
    if (open) {
      for (const path of tree.directories.keys()) expanded.add(path);
    } else expanded.add("");
    focus = tree.root;
    render();
  }
  function open_entry(node) {
    if (!node.children) return go(code, node);
    if (expanded.has(node.path)) expanded.delete(node.path);
    else expanded.add(node.path);
    focus = node;
    render(true);
  }
  function go(next, node = focus, record = true) {
    const { file, fn } = context(node);
    if (!file && next !== filesystem) return warn("Select a file first.");
    const changed_level = next !== level;
    if (fn) trail.set(file, fn);
    const target = next === filesystem ? node.file || node : (fn ?? file);
    if (record && (level !== next || focus !== target)) remember();
    focus = target;
    for (let dir = file?.parent; dir; dir = dir.parent) trail.set(dir, file);
    if (next === filesystem) {
      for (let dir = focus.parent; dir; dir = dir.parent) expanded.add(dir.path);
    }
    level = next;
    render();
    if (changed_level) {
      const frames =
        level === code
          ? { opacity: [0.35, 1] }
          : { opacity: [0.35, 1], transform: ["scale(1.16)", "scale(1)"] };
      stage.animate(frames, { duration: 300, easing: "ease-out" });
    }
  }
  function breadcrumbs() {
    const { file, fn } = context();
    crumb.textContent = [
      project.name,
      filtered ? "Changes" : null,
      level ? file.path : focus.path,
      level === code ? fn?.name : null,
      focus.status && level === code
        ? "Diff"
        : focus.preview && level === code && !editors.views.size
          ? "Preview"
          : levels[level],
    ]
      .filter(Boolean)
      .join("   /   ");
    crumb.title = crumb.textContent;
  }
  function transform() {
    world.style.transform = `translate(${x}px,${y}px) scale(${zoom})`;
    stage.style.backgroundPosition = `${x}px ${y}px, center`;
    if (map.hidden) return;
    const width = graph_width * zoom,
      height = graph_height * zoom;
    const left = Math.max(0, -x / width),
      top = Math.max(0, -y / height);
    const right = Math.min(1, (stage.clientWidth - x) / width);
    const bottom = Math.min(1, (stage.clientHeight - y) / height);
    viewport.hidden = right <= left || bottom <= top;
    viewport.style.left = `${100 * left}%`;
    viewport.style.top = `${100 * top}%`;
    viewport.style.width = `${100 * Math.max(0, right - left)}%`;
    viewport.style.height = `${100 * Math.max(0, bottom - top)}%`;
  }
  function stop_zoom() {
    cancelAnimationFrame(zoom_frame);
    zoom_frame = null;
    target_zoom = zoom;
    scale.textContent = `${Math.round(zoom * 100)}%`;
  }
  function zoom_to(value, cx = stage.clientWidth / 2, cy = stage.clientHeight / 2) {
    target_zoom = Math.min(3, Math.max(0.1, value));
    anchor_x = cx;
    anchor_y = cy;
    if (!zoom_frame) zoom_frame = requestAnimationFrame(step_zoom);
  }
  function step_zoom() {
    const next =
      Math.abs(target_zoom - zoom) < 0.001 ? target_zoom : zoom + (target_zoom - zoom) * 0.3;
    x = zoom_offset(x, anchor_x, zoom, next);
    y = zoom_offset(y, anchor_y, zoom, next);
    zoom = next;
    transform();
    scale.textContent = `${Math.round(zoom * 100)}%`;
    zoom_frame = zoom === target_zoom ? null : requestAnimationFrame(step_zoom);
  }
  stage.addEventListener(
    "wheel",
    (e) => {
      if (level !== filesystem || !e.deltaY) return;
      e.preventDefault();
      if (pointer != null) return;
      const rect = stage.getBoundingClientRect();
      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? rect.height : 1;
      const delta = e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.002);
      zoom_to(target_zoom * Math.exp(-delta), e.clientX - rect.left, e.clientY - rect.top);
    },
    { passive: false }
  );
  function minimap() {
    map.replaceChildren();
    map.hidden = positions.size < 2;
    if (map.hidden) return;
    graph_width = graph_height = 0;
    for (const box of positions.values()) {
      graph_width = Math.max(graph_width, box.x + box.w);
      graph_height = Math.max(graph_height, box.y + box.h);
    }
    for (const [node, box] of positions) {
      const dot = button(
        map,
        "",
        node.name,
        () => go(node.children ? filesystem : code, node),
        node === focus ? "active" : ""
      );
      Object.assign(dot.style, {
        left: (100 * box.x) / graph_width + "%",
        top: (100 * box.y) / graph_height + "%",
        width: (90 * box.w) / graph_width + "%",
        height: (90 * box.h) / graph_height + "%",
      });
    }
    map.append(viewport);
  }
  function render(keep_position = false) {
    pointer = null;
    stop_zoom();
    controls.hidden = level !== filesystem;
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
    world.classList.toggle("code", level === code);
    map.hidden = level === code;
    if (level === code) {
      for (const animation of stage.getAnimations()) animation.cancel();
      world.style.transform = "";
      if (focus.status) {
        cleanup = draw_diff(world, focus, index, editors, save, revert, open_definition);
        return;
      }
      if (focus.preview) {
        cleanup = draw_preview(world, focus, (text, panel) => {
          const draft = editors.drafts.get(focus.path);
          if (draft && draft.original !== text) {
            panel.textContent = "File changed on disk. Your unsaved draft has been retained.";
            return;
          }
          panel.remove();
          const middle = element(world, "div", "center");
          const file = { path: focus.path, name: focus.name, text };
          editors.mount(middle, { file, name: file.name, line: 1 }, save);
          breadcrumbs();
          status();
        });
        return;
      }
      cleanup = draw_code(world, focus, index.functions, editors, save, (node) => go(level, node));
      return;
    }
    const width = stage.clientWidth,
      height = stage.clientHeight - 90;
    positions = draw_tree(world, tree.root, expanded, focus, open_entry);
    const box = positions.get(focus);
    if (!keep_position) {
      x = 32 - Math.max(0, (box.x + box.w) * zoom - width + 64);
      y = 40 - Math.max(0, box.y * zoom - height / 2);
    } else if (expanded.has(focus.path)) {
      x = Math.min(x, width - (box.x + 492) * zoom);
    }
    minimap();
    transform();
  }
  async function reindex() {
    project = await window.hush.atlasIndex();
    index = index_sources(project.files, project.paths);
    full_tree = filesystem_tree(index.files, project.name, project.directories);
    full_search = atlas_search(full_tree, index.files);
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
  function open_definition(node) {
    if (!filtered) return go(code, node);
    remember();
    filtered = false;
    tree = full_tree;
    expanded = folders;
    go(code, node, false);
  }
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
    } else if (mod && e.key === "s") {
      e.preventDefault();
      for (const [fn, view] of editors.views)
        if (view.hasFocus) {
          if (!view.state.readOnly) save(fn.file);
          return;
        }
      if (level === code) {
        const main = editors.views.entries().next().value;
        if (main && !main[1].state.readOnly) save(main[0].file);
      } else if (!filtered) save(context().file);
    } else if (e.key === "Escape") {
      if (level === code) go(filesystem);
    } else if (e.key === "Enter" && document.activeElement === root && level === filesystem)
      go(code);
  };
  window.onbeforeunload = (e) => {
    if (editors.drafts.size || saving) {
      e.preventDefault();
      e.returnValue = "";
    }
  };
  let pointer, start_x, start_y, origin_x, origin_y, map_drag, moved;
  stage.onpointerdown = (e) => {
    if (level !== filesystem || e.button !== 0 || pointer != null) return;
    map_drag = map.contains(e.target);
    if (!map_drag && e.target.closest("button,.graph-controls")) return;
    stop_zoom();
    pointer = e.pointerId;
    moved = false;
    start_x = e.clientX;
    start_y = e.clientY;
    origin_x = x;
    origin_y = y;
    (map_drag ? e.target : stage).setPointerCapture(pointer);
    if (!map_drag) return;
    const rect = map.getBoundingClientRect();
    const px = (start_x - rect.left - map.clientLeft) / map.clientWidth;
    const py = (start_y - rect.top - map.clientTop) / map.clientHeight;
    const screen_x = x + px * graph_width * zoom;
    const screen_y = y + py * graph_height * zoom;
    if (
      screen_x < 0 ||
      screen_x > stage.clientWidth ||
      screen_y < 0 ||
      screen_y > stage.clientHeight
    ) {
      origin_x += stage.clientWidth / 2 - screen_x;
      origin_y += stage.clientHeight / 2 - screen_y;
      if (e.target === map) {
        x = origin_x;
        y = origin_y;
        transform();
      }
    }
  };
  stage.onpointermove = (e) => {
    if (pointer !== e.pointerId || level !== filesystem) return;
    const dx = e.clientX - start_x,
      dy = e.clientY - start_y;
    if (map_drag && !moved && Math.hypot(dx, dy) < 3) return;
    moved = true;
    if (map_drag) {
      x = overview_offset(origin_x, dx, map.clientWidth, graph_width * zoom, stage.clientWidth);
      y = overview_offset(origin_y, dy, map.clientHeight, graph_height * zoom, stage.clientHeight);
    } else {
      x = origin_x + dx;
      y = origin_y + dy;
    }
    transform();
  };
  stage.onlostpointercapture = (e) => {
    if (pointer === e.pointerId) pointer = null;
  };
  map.addEventListener(
    "click",
    (e) => {
      if (moved && e.detail) e.stopPropagation();
    },
    true
  );
  new ResizeObserver(() => {
    if (level === filesystem) transform();
  }).observe(stage);
  if (project.branch) await load_changes({ initial: true });
  if (!filtered) render();
}

function highlight(parent, text, query) {
  const start = query ? text.toLowerCase().indexOf(query) : -1;
  if (start < 0) {
    parent.textContent = text;
    return;
  }
  parent.append(text.slice(0, start));
  element(parent, "mark", "", text.slice(start, start + query.length));
  parent.append(text.slice(start + query.length));
}

function mount_search(header, lookup, open) {
  const box = element(header, "div", "search-box");
  const search = element(box, "input");
  search.placeholder = "Files or @symbols…   ⌘ K";
  search.type = "search";
  search.role = "combobox";
  search.setAttribute("aria-label", "Search files, folders and definitions");
  search.setAttribute("aria-autocomplete", "list");
  const results = element(box, "div", "results");
  const list = element(results, "div", "search-list");
  list.id = "atlas-results";
  list.role = "listbox";
  list.setAttribute("aria-label", "Search results");
  search.setAttribute("aria-controls", list.id);
  const empty = element(results, "div", "search-empty");
  empty.role = "status";
  const hints = element(results, "div", "search-hints");
  for (const [key, action] of [
    ["↑ ↓", "Move"],
    ["Enter", "Open"],
    ["Esc", "Close"],
    ["@", "Symbols"],
  ]) {
    element(hints, "kbd", "", key);
    hints.append(action);
  }

  let active = -1;
  function select(index) {
    list.children[active]?.setAttribute("aria-selected", "false");
    active = index;
    const row = list.children[index];
    if (!row) return search.removeAttribute("aria-activedescendant");
    row.setAttribute("aria-selected", "true");
    search.setAttribute("aria-activedescendant", row.id);
  }

  function close() {
    results.hidden = true;
    search.setAttribute("aria-expanded", "false");
    select(-1);
  }
  close();

  function find() {
    const matches = lookup(search.value);
    const text = search.value.trim().toLowerCase();
    const query = text.replace(/^@\s*/, "");
    list.replaceChildren();
    for (const [index, node] of matches.entries()) {
      const name = node.owner ? `${node.owner}.${node.name}` : node.name;
      const kind = node.file
        ? node.method
          ? "method"
          : node.kind
        : node.children
          ? "folder"
          : "file";
      const path = node.file ? `${node.file.path}:${node.line}` : node.path || "Project root";
      const row = element(list, "div", "search-row");
      row.id = `atlas-result-${index}`;
      row.role = "option";
      row.title = `${name} · ${kind} · ${path}`;
      row.onpointermove = () => {
        if (active !== index) select(index);
      };
      row.onclick = () => {
        search.blur();
        open(node);
      };
      const label = element(row, "div");
      highlight(element(label, "strong"), name, query);
      const detail = element(label, "small");
      highlight(element(detail, "bdi"), path, node.file ? "" : query);
      const badge = element(row, "span", "search-kind", kind);
      badge.dataset.kind = kind;
    }
    empty.hidden = matches.length > 0;
    empty.textContent = matches.length
      ? ""
      : text.startsWith("@")
        ? "No definitions found. Remove @ to include files and folders."
        : "No matches. Try a shorter name or part of a path.";
    results.hidden = false;
    search.setAttribute("aria-expanded", "true");
    list.scrollTop = 0;
    select(matches.length ? 0 : -1);
  }

  results.onmousedown = (event) => event.preventDefault();
  search.onfocus = search.oninput = find;
  search.onblur = close;
  search.onkeydown = (event) => {
    if (event.isComposing) return;
    const count = list.childElementCount;
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      search.blur();
    } else if (event.key === "Enter") {
      event.preventDefault();
      event.stopPropagation();
      list.children[active]?.click();
    } else if (count && ["ArrowUp", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      select((active + (event.key === "ArrowDown" ? 1 : -1) + count) % count);
      list.children[active].scrollIntoView({ block: "nearest" });
    }
  };
  return search;
}
