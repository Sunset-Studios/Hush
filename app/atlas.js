import { atlas_search } from "./atlas_search.js";
import { index_sources, filesystem_tree } from "./atlas_index.js";
import { element, resize_panel, tree_layout, zoom_offset, overview_offset } from "./atlas_graph.js";
import { create_panels } from "./atlas_panels.js";
import { mount_terminal } from "./atlas_terminal.js";
import { create_graph } from "./atlas_canvas.js";
import { toolbar, graph_controls, breadcrumbs_bar, status_bar } from "./atlas_shell.js";
import { mount_search } from "./atlas_results.js";
import {
  AtlasLayout,
  header_height,
  footer_height,
  map_width,
  map_height,
} from "./atlas_layout.js";
import "./atlas.css";

export async function mount_atlas() {
  document.title = "Atlas · Hush";
  const root = document.body;
  root.className = "atlas";
  root.replaceChildren();
  const header = element(root, "header", "bar");
  header.style.height = `${header_height}px`;
  const nav = toolbar(header, "navigation", 40);
  const home = nav.add("", "Filesystem", () => go(tree.root), 40, 40, "brand").button;
  home.ariaLabel = "Atlas filesystem";
  home.disabled = true;
  const back = nav.add("←", "Back (Alt+Left)", () => travel(past, future), 33).button;
  const forward = nav.add("→", "Forward (Alt+Right)", () => travel(future, past), 33).button;
  back.disabled = forward.disabled = true;
  const crumb = breadcrumbs_bar(header);
  const actions = toolbar(header, "window-actions", 31, 0);
  actions.add("−", "Minimize", () => window.hush.atlasMinimize(), 34, 31, "window");
  actions.add("□", "Maximize or restore", () => window.hush.atlasMaximize(), 34, 31, "window");
  actions.add("×", "Close Atlas", () => window.close(), 34, 31, "close");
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
  let focus = tree.root;
  let positions = new Map(),
    x = 0,
    y = 0,
    zoom = 1;
  let saving = false;
  const layout = new AtlasLayout();

  const search = mount_search(
    header,
    (text) => (filtered ? changes : full_search).search(text),
    (node) => {
      if (node.file) return open_definition(node);
      if (node.children) expanded.add(node.path);
      go(node);
    }
  );
  const tools = toolbar(header, "tools", 40);
  const discard = tools.add("", "Discard all changes", revert_experiment, 40, 40, "discard").button;
  discard.hidden = true;
  const refresh = tools.add("↻", "Refresh Changes", () => load_changes(), 40, 40, "refresh").button;
  refresh.hidden = true;
  const toggle = tools.add("", "Git changes", toggle_changes, 38, 34, "branch").button;
  toggle.disabled = !project.branch;
  const stage = element(root, "main");
  const canvas = element(stage, "canvas", "filesystem");
  canvas.tabIndex = 0;
  const world = element(stage, "section", "world");
  const panels = create_panels(
    world,
    status,
    save,
    revert,
    open_definition,
    (file) => {
      if (focus === file) return;
      focus = file;
      breadcrumbs();
      graph.select(positions.get(file));
    },
    start_resize,
    resize_panels
  );
  const { opened, drafts, live } = panels;
  const map = element(stage, "canvas", "map");
  map.style.width = `${map_width + 2}px`;
  map.style.height = `${map_height + 2}px`;
  map.hidden = true;
  const graph = create_graph(canvas, map, open_entry, (box) => {
    stop_zoom();
    x = Math.max(16 - box.x * zoom, Math.min(x, layout.width - 16 - (box.x + box.w) * zoom));
    y = Math.max(
      16 - box.y * zoom,
      Math.min(y, layout.stage_height - 156 - (box.y + box.h) * zoom)
    );
    transform();
  });
  const controls = graph_controls(
    stage,
    () => set_folders(true),
    () => set_folders(false),
    () => zoom_to(target_zoom / 1.25),
    () => zoom_to(1),
    () => zoom_to(target_zoom * 1.25)
  );
  let graph_width,
    graph_height,
    target_zoom = zoom,
    zoom_frame,
    anchor_x,
    anchor_y;
  const panel = element(root, "section", "terminal-panel");
  const footer = element(root, "footer");
  footer.style.height = `${footer_height}px`;
  stage.style.top = `${header_height}px`;
  mount_terminal(tools, panel, warn, set_drawer);
  const set_status = status_bar(footer, project.branch || project.name);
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
      path: focus.path,
      directory: !!focus.children,
      x,
      y,
      zoom,
      expanded: [...expanded],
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
    expanded.clear();
    for (const path of view.expanded) expanded.add(path);
    const files = filtered ? changes.files : index.files;
    const file = view.directory
      ? tree.directories.get(view.path)
      : files.find((f) => f.path === view.path);
    focus = file || tree.root;
    ({ x, y, zoom } = view);
    render(true);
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
    go(tree.root, false);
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
      go(tree.root, false);
    } catch (error) {
      warn(error.message);
    } finally {
      toggle.disabled = refresh.disabled = false;
    }
  }
  function status() {
    const message = drafts.size
      ? `${drafts.size} unsaved   /   Ctrl or Cmd S to save`
      : filtered && !changes.files.length
        ? "Working tree clean"
        : "Click a file to expand or collapse   /   Drag to pan   /   Scroll to zoom";
    set_status(
      message,
      filtered
        ? `${changes.files.length} changed`
        : `${index.files.length} files${project.skipped ? "   ·   " + project.skipped + " not indexed" : ""}`
    );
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
    if (!node.children) {
      if (!opened.has(node.path)) return go(node);
      opened.delete(node.path);
    } else if (expanded.has(node.path)) expanded.delete(node.path);
    else expanded.add(node.path);
    focus = node;
    render(true);
    if (expanded.has(node.path)) {
      x = Math.min(x, layout.width - (positions.get(node).x + 492) * zoom);
      transform();
    }
  }
  function go(node, record = true) {
    const file = node.file || node;
    if (record && focus !== file) remember();
    focus = file;
    for (let dir = file.parent; dir; dir = dir.parent) expanded.add(dir.path);
    if (!file.children && !opened.has(file.path)) opened.set(file.path, { show_calls: true });
    render();
    if (node.file) panels.jump(node);
  }
  function breadcrumbs() {
    crumb(
      [project.name, filtered ? "Changes" : "Filesystem", focus.path]
        .filter(Boolean)
        .join("   /   ")
    );
  }
  function transform(in_frame = false) {
    world.style.transform = `translate(${x}px, ${y}px) scale(${zoom})`;
    stage.style.backgroundPosition = `${x}px ${y}px, center`;
    graph.transform(x, y, zoom, layout.width, layout.stage_height, in_frame);
  }
  function measure_editors() {
    for (const view of live.keys()) view.requestMeasure();
  }
  function stop_zoom() {
    if (zoom_frame || target_zoom !== zoom) measure_editors();
    cancelAnimationFrame(zoom_frame);
    zoom_frame = null;
    target_zoom = zoom;
    controls.update(zoom);
  }
  function zoom_to(value, cx = layout.width / 2, cy = layout.stage_height / 2) {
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
    transform(true);
    controls.update(zoom);
    zoom_frame = zoom === target_zoom ? null : requestAnimationFrame(step_zoom);
    if (!zoom_frame) measure_editors();
  }
  stage.addEventListener(
    "wheel",
    (e) => {
      if (!e.deltaY || (!e.ctrlKey && e.target.closest(".cm-editor,.neighbors,.preview-body")))
        return;
      e.preventDefault();
      if (pointer != null) return;

      const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? layout.stage_height : 1;
      const delta = e.deltaY * unit * (e.ctrlKey ? 0.01 : 0.002);
      zoom_to(target_zoom * Math.exp(-delta), e.clientX, e.clientY - header_height);
    },
    { passive: false }
  );
  function layout_graph() {
    map.hidden = positions.size < 2;
    graph_width = graph_height = 0;
    for (const card of positions.values()) {
      const box = card.panel || card;
      graph_width = Math.max(graph_width, box.x + box.w);
      graph_height = Math.max(graph_height, box.y + box.h);
    }
    graph.layout(positions, expanded, focus, graph_width, graph_height);
  }
  function render(keep_position = false) {
    pointer = null;
    resizing = null;
    stop_zoom();
    back.disabled = !past.length;
    forward.disabled = !future.length;
    toggle.ariaPressed = String(filtered);
    discard.hidden = refresh.hidden = !filtered;
    discard.disabled = !filtered || !changes.files.length;
    positions = tree_layout(tree.root, expanded, opened);
    if (!positions.has(focus)) focus = tree.root;
    breadcrumbs();
    status();
    const box = positions.get(focus);
    if (!keep_position) {
      const bounds = box.panel || box;
      const right = (bounds.x + bounds.w) * zoom;
      const bottom = (bounds.y + bounds.h) * zoom;
      const left = box.x * zoom,
        top = box.y * zoom;
      if (box.panel) {
        x = Math.max(24 - left, Math.min(x, layout.width - right - 24));
        y = Math.max(24 - top, Math.min(y, layout.stage_height - bottom - 70));
      } else {
        x = 32 - Math.max(0, right - layout.width + 64);
        y = 40 - Math.max(0, top - (layout.stage_height - 90) / 2);
      }
    }
    layout_graph();
    transform();
    panels.layout(positions, index);
  }
  async function reindex() {
    project = await window.hush.atlasIndex();
    index = index_sources(project.files, project.paths);
    full_tree = filesystem_tree(index.files, project.name, project.directories);
    full_search = atlas_search(full_tree, index.files);
    if (changes) await load_changes({ resume: true });
    else restore(snapshot());
    if (!opened.size) return;
    const paths = new Set(index.files.map((file) => file.path));
    for (const path of opened.keys())
      if (!paths.has(path) && !changes?.files.some((file) => file.path === path))
        opened.delete(path);
  }
  async function filesystem_action(action, file) {
    if (saving) return;
    saving = true;
    try {
      if (await window.hush.atlasFilesystem(action, file, [...drafts.keys()])) {
        await reindex();
      }
    } catch (error) {
      warn(error.message);
    } finally {
      saving = false;
    }
  }
  canvas.oncontextmenu = (e) => {
    e.preventDefault();
    const node = graph.hit(e);
    if (!node) return;
    canvas.focus();
    filesystem_action("menu", node.path);
  };
  async function revert_experiment() {
    if (saving || !filtered || refresh.disabled || !changes.files.length) return;
    saving = true;
    const files = changes.files.map((file) => file.path);
    try {
      if (await window.hush.atlasRevertExperiment(files)) {
        for (const file of files) drafts.delete(file);
        await reindex();
      }
    } catch (error) {
      await reindex();
      warn(error.message);
    } finally {
      saving = false;
    }
  }
  async function revert(file, version) {
    if (saving) return;
    saving = true;
    try {
      if (await window.hush.atlasRevert(file.path, version)) {
        drafts.delete(file.path);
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
    const draft = drafts.get(file.path);
    if (!draft) return;
    if (draft.original !== file.text)
      return warn("File changed on disk. Cannot save a stale draft.");
    saving = true;
    try {
      await window.hush.atlasSave(file.path, draft.text);
      const latest = drafts.get(file.path);
      if (latest === draft) drafts.delete(file.path);
      else if (latest) latest.original = draft.text;
      await reindex();
    } catch (error) {
      warn(error.message);
    } finally {
      saving = false;
    }
  }
  function open_definition(node) {
    if (!filtered) return go(node);
    remember();
    filtered = false;
    tree = full_tree;
    expanded = folders;
    go(node, false);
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
    } else if (
      mod &&
      !e.altKey &&
      !e.target.closest("input,textarea,[contenteditable],.cm-editor,.terminal-panel") &&
      (e.key.toLowerCase() === "z" || (e.ctrlKey && e.key.toLowerCase() === "y"))
    ) {
      e.preventDefault();
      if (!e.repeat) filesystem_action(e.shiftKey || e.key.toLowerCase() === "y" ? "redo" : "undo");
    } else if (mod && e.key === "k") {
      e.preventDefault();
      search.focus();
      search.select();
    } else if (mod && e.key === "s") {
      e.preventDefault();
      for (const [view, file] of live) {
        if (!view.hasFocus) continue;
        if (!view.state.readOnly) save(file);
        return;
      }
      for (const [view, file] of live)
        if (file.path === focus.path && !view.state.readOnly) return save(file);
    } else if (
      e.key === "Escape" &&
      !e.defaultPrevented &&
      !e.target.closest("input,.terminal-panel") &&
      opened.has(focus.path)
    ) {
      open_entry(focus);
      canvas.focus({ preventScroll: true });
    }
  };
  window.onbeforeunload = (e) => {
    if (drafts.size || saving) {
      e.preventDefault();
      e.returnValue = "";
    }
  };
  let pointer, start_x, start_y, origin_x, origin_y, map_drag, moved, pressed;
  let resizing;
  function resize_panels() {
    positions = tree_layout(tree.root, expanded, opened);
    layout_graph();
    panels.layout(positions, index);
  }
  function start_resize(e, file) {
    if (e.button !== 0 || pointer != null) return;
    e.preventDefault();
    stop_zoom();
    pointer = e.pointerId;
    resizing = opened.get(file.path);
    start_x = e.clientX;
    start_y = e.clientY;
    const panel = positions.get(file).panel;
    origin_x = panel.w;
    origin_y = panel.h;
    e.target.setPointerCapture(pointer);
  }
  stage.onpointerdown = (e) => {
    if (e.button !== 0 || pointer != null || world.contains(e.target)) return;
    map_drag = e.target === map;
    pressed = map_drag ? graph.map_hit(e) : e.target === canvas ? graph.hit(e) : null;
    if (!map_drag && pressed) return;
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
    const px = e.offsetX / map_width;
    const py = e.offsetY / map_height;
    const screen_x = x + px * graph_width * zoom;
    const screen_y = y + py * graph_height * zoom;
    if (screen_x < 0 || screen_x > layout.width || screen_y < 0 || screen_y > layout.stage_height) {
      origin_x += layout.width / 2 - screen_x;
      origin_y += layout.stage_height / 2 - screen_y;
      if (!pressed) {
        x = origin_x;
        y = origin_y;
        transform();
      }
    }
  };
  stage.onpointermove = (e) => {
    if (pointer !== e.pointerId) return;
    const dx = e.clientX - start_x,
      dy = e.clientY - start_y;
    if (resizing) {
      if (resize_panel(resizing, origin_x + dx / zoom, origin_y + dy / zoom)) resize_panels();
      return;
    }
    if (map_drag && !moved && Math.hypot(dx, dy) < 3) return;
    moved = true;
    if (map_drag) {
      x = overview_offset(origin_x, dx, map_width, graph_width * zoom, layout.width);
      y = overview_offset(origin_y, dy, map_height, graph_height * zoom, layout.stage_height);
    } else {
      x = origin_x + dx;
      y = origin_y + dy;
    }
    transform();
  };
  stage.onlostpointercapture = (e) => {
    if (pointer === e.pointerId) {
      pointer = null;
      resizing = null;
    }
  };
  canvas.onclick = (e) => {
    if (pressed && pressed === graph.hit(e)) open_entry(pressed);
  };
  map.onclick = () => {
    if (!moved && pressed) go(pressed);
  };
  function apply_layout() {
    stage.style.height = `${layout.stage_height}px`;
    panel.style.top = `${header_height + layout.stage_height}px`;
    panel.style.height = `${layout.terminal_height}px`;
    if (positions.size) transform();
  }

  function set_drawer(visible, pointer_y) {
    const previous = layout.terminal_height;
    layout.set_drawer(visible, pointer_y);
    if (panel.hidden === visible) panel.hidden = !visible;
    if (previous !== layout.terminal_height) apply_layout();
  }

  function resize() {
    layout.resize(window.innerWidth, window.innerHeight);
    footer.style.top = `${layout.footer_top}px`;
    apply_layout();
  }
  resize();
  window.addEventListener("resize", resize);
  if (project.branch) await load_changes({ initial: true });
  if (!filtered) render();
}
