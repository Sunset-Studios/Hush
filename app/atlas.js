import { atlas_search } from "./atlas_search.js";
import { index_sources, filesystem_tree } from "./atlas_index.js";
import { element, tree_layout, zoom_offset, overview_offset } from "./atlas_graph.js";
import { create_editors, draw_code, draw_diff } from "./atlas_editor.js";
import { draw_preview } from "./atlas_preview.js";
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

const filesystem = 0,
  code = 1;
const levels = ["Filesystem", "Code"];

export async function mount_atlas() {
  document.title = "Atlas · Hush";
  const root = document.body;
  root.className = "atlas";
  root.replaceChildren();
  const header = element(root, "header", "bar");
  header.style.height = `${header_height}px`;
  const nav = toolbar(header, "navigation", 40);
  const home = nav.add("", "Filesystem", () => go(filesystem, tree.root), 40, 40, "brand").button;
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
  let level = filesystem,
    focus = tree.root,
    cleanup;
  let positions = new Map(),
    x = 0,
    y = 0,
    zoom = 1;
  let saving = false;
  const layout = new AtlasLayout();
  const editors = create_editors(status, layout);
  const search = mount_search(
    header,
    (text) => (filtered ? changes : full_search).search(text),
    (node) => {
      if (node.file) return open_definition(node);
      if (node.children) expanded.add(node.path);
      go(node.children ? filesystem : code, node);
    }
  );
  const tools = toolbar(header, "tools", 40);
  const discard = tools.add("", "Revert Experiment", revert_experiment, 40, 40, "discard").button;
  discard.hidden = true;
  const refresh = tools.add("↻", "Refresh Changes", () => load_changes(), 40, 40, "refresh").button;
  refresh.hidden = true;
  const toggle = tools.add("", "Git changes", toggle_changes, 38, 34, "branch").button;
  toggle.disabled = !project.branch;
  const stage = element(root, "main");
  const world = element(stage, "section", "world");
  const canvas = element(stage, "canvas", "filesystem");
  canvas.tabIndex = 0;
  const map = element(stage, "canvas", "map");
  map.style.width = `${map_width + 2}px`;
  map.style.height = `${map_height + 2}px`;
  canvas.hidden = map.hidden = true;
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
    let message = editors.drafts.size
      ? `${editors.drafts.size} unsaved`
      : level === code && focus.preview && !editors.views.size
        ? "Read only   /   Esc to return to filesystem"
        : level === filesystem
          ? "Click a file to open it   /   Drag to pan   /   Scroll to zoom"
          : "⌘ / Ctrl S to save   ·   Esc to return to filesystem";
    if (filtered) {
      message =
        level === code
          ? `${editors.drafts.size ? editors.drafts.size + " unsaved   /   " : ""}Esc to return to Changes`
          : changes.files.length
            ? "On-disk changes   /   Click a file to review its diff"
            : "Working tree clean";
      set_status(message, `${changes.files.length} changed`);
      return;
    }
    set_status(
      message,
      `${index.files.length} files${project.skipped ? "   ·   " + project.skipped + " not indexed" : ""}`
    );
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
    crumb(
      [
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
        .join("   /   ")
    );
  }
  function transform(in_frame = false) {
    stage.style.backgroundPosition = `${x}px ${y}px, center`;
    graph.transform(x, y, zoom, layout.width, layout.stage_height, in_frame);
  }
  function stop_zoom() {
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
  }
  stage.addEventListener(
    "wheel",
    (e) => {
      if (level !== filesystem || !e.deltaY) return;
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
    for (const box of positions.values()) {
      graph_width = Math.max(graph_width, box.x + box.w);
      graph_height = Math.max(graph_height, box.y + box.h);
    }
    graph.layout(positions, expanded, focus, graph_width, graph_height);
  }
  function render(keep_position = false) {
    pointer = null;
    stop_zoom();
    controls.canvas.hidden = level !== filesystem;
    back.disabled = !past.length;
    forward.disabled = !future.length;
    toggle.ariaPressed = String(filtered);
    discard.hidden = refresh.hidden = !filtered;
    discard.disabled = !filtered || !changes.files.length;
    cleanup?.();
    cleanup = null;
    editors.clear();
    world.replaceChildren();
    positions.clear();
    breadcrumbs();
    status();
    world.classList.toggle("code", level === code);
    canvas.hidden = map.hidden = level === code;
    if (level === code) {
      for (const animation of stage.getAnimations()) animation.cancel();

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
    const width = layout.width,
      height = layout.stage_height - 90;
    positions = tree_layout(tree.root, expanded);
    const box = positions.get(focus);
    if (!keep_position) {
      x = 32 - Math.max(0, (box.x + box.w) * zoom - width + 64);
      y = 40 - Math.max(0, box.y * zoom - height / 2);
    } else if (expanded.has(focus.path)) {
      x = Math.min(x, width - (box.x + 492) * zoom);
    }
    layout_graph();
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
  async function filesystem_action(action, file) {
    if (saving || level !== filesystem) return;
    saving = true;
    try {
      if (await window.hush.atlasFilesystem(action, file, [...editors.drafts.keys()])) {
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
        for (const file of files) editors.drafts.delete(file);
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
    } else if (
      mod &&
      !e.altKey &&
      level === filesystem &&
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
  let pointer, start_x, start_y, origin_x, origin_y, map_drag, moved, pressed;
  stage.onpointerdown = (e) => {
    if (level !== filesystem || e.button !== 0 || pointer != null) return;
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
    if (pointer !== e.pointerId || level !== filesystem) return;
    const dx = e.clientX - start_x,
      dy = e.clientY - start_y;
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
    if (pointer === e.pointerId) pointer = null;
  };
  canvas.onclick = (e) => {
    if (pressed && pressed === graph.hit(e)) open_entry(pressed);
  };
  map.onclick = () => {
    if (!moved && pressed) go(pressed.children ? filesystem : code, pressed);
  };
  function apply_layout() {
    stage.style.height = `${layout.stage_height}px`;
    panel.style.top = `${header_height + layout.stage_height}px`;
    panel.style.height = `${layout.terminal_height}px`;
    world.style.setProperty("--editor-height", `${layout.editor_height}px`);
    if (level === filesystem && positions.size) transform();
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
    world.style.setProperty("--editor-top", `${layout.editor_top}px`);
    world.style.setProperty("--gutter", `${layout.gutter}px`);
    world.style.setProperty("--expanded-height", `${layout.expanded_height}px`);
    apply_layout();
  }
  resize();
  window.addEventListener("resize", resize);
  if (project.branch) await load_changes({ initial: true });
  if (!filtered) render();
}
