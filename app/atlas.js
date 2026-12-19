import { index_sources, filesystem_tree } from "./atlas_index.js";
import { button, element, draw_atlas_icon, draw_branch_icon, draw_tree } from "./atlas_graph.js";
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
      name: focus.file && focus.name,
      line: focus.line,
      x,
      y,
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
      ? `${editors.drafts.size} unsaved`
      : level === code && focus.preview && !editors.views.size
        ? "Read only   /   Esc to return to filesystem"
        : level === filesystem
          ? "Click a file to open it   /   Drag to pan"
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
    world.style.transform = `translate(${x}px,${y}px)`;
    stage.style.backgroundPosition = `${x}px ${y}px`;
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
        () => go(node.children ? filesystem : code, node),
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
    world.classList.toggle("code", level === code);
    map.hidden = level === code;
    if (level === code) {
      for (const animation of stage.getAnimations()) animation.cancel();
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
      x = 32 - Math.max(0, box.x + box.w - width + 64);
      y = 40 - Math.max(0, box.y - height / 2);
    } else if (expanded.has(focus.path)) {
      x = Math.min(x, width - box.x - 492);
    }
    transform();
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
          go(node.children ? filesystem : code, node);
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
      if (level === code) {
        const main = editors.views.entries().next().value;
        if (main && !main[1].state.readOnly) save(main[0].file);
      } else if (!filtered) save(context().file);
    } else if (e.key === "Escape") {
      if (!results.hidden) {
        results.hidden = true;
        search.blur();
      } else if (level === code) go(filesystem);
    } else if (e.key === "Enter" && document.activeElement === root && level === filesystem)
      go(code);
  };
  window.onbeforeunload = (e) => {
    if (editors.drafts.size || saving) {
      e.preventDefault();
      e.returnValue = "";
    }
  };
  let dragging = false;
  stage.onpointerdown = (e) => {
    if (level === code || e.target.closest("button,.map")) return;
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
    if (level === filesystem) render();
  };
  if (project.branch) await load_changes({ initial: true });
  if (!filtered) render();
}
