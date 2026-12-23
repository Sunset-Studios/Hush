import { element, panel_width } from "./atlas_graph.js";
import { AtlasLayout } from "./atlas_layout.js";
import { create_editors, draw_code, draw_diff } from "./atlas_editor.js";
import { draw_preview } from "./atlas_preview.js";

// Panels own their call columns and views, but all working copies share drafts by path.
export function create_panels(
  world,
  status,
  save,
  revert,
  open,
  select,
  start_resize,
  resize_panels
) {
  const drafts = new Map(),
    live = new Map(),
    opened = new Map(),
    mounted = new Map();

  function size(host, layout, box) {
    layout.width = layout.editor_width = box.w;
    layout.editor_height = box.h;
    layout.expanded_height = box.h * 0.72;
    host.style.width = `${box.w}px`;
    host.style.height = `${box.h}px`;
    host.style.setProperty("--expanded-height", `${layout.expanded_height}px`);
  }

  function mount(file, index, state, box) {
    const host = element(world, "section", "code");
    host.ariaLabel = file.path;
    host.onfocusin = host.onpointerdown = () => select(file);
    const content = element(host, "div", "panel-content");
    const grip = element(host, "div", "panel-resize");
    grip.title = "Drag to resize editor";
    grip.onpointerdown = (event) => start_resize(event, file);
    const layout = new AtlasLayout();
    layout.gutter = layout.editor_top = 0;
    size(host, layout, box);
    const editors = create_editors(status, layout, drafts, live, state, (width) => {
      const target = panel_width(width / (layout.center_fraction ?? 1));
      if (state.width != null || target === state.auto_width) return;
      state.auto_width = target;
      resize_panels();
    });
    let cleanup;
    if (file.status) cleanup = draw_diff(content, file, index, editors, save, revert, open);
    else if (file.preview) {
      cleanup = draw_preview(content, file, (text, panel) => {
        const draft = drafts.get(file.path);
        if (draft && draft.original !== text) {
          panel.textContent = "File changed on disk. Your unsaved draft has been retained.";
          return;
        }
        panel.remove();
        const middle = element(content, "div", "center");
        const source = { path: file.path, name: file.name, text };
        editors.mount(middle, { file: source, name: file.name, line: 1 }, save);
      });
    } else cleanup = draw_code(content, file.functions[0], index.functions, editors, save, open);
    return { host, editors, cleanup };
  }

  function layout(positions, index) {
    for (const [file, panel] of mounted) {
      if (positions.get(file)?.panel) continue;
      if (opened.has(file.path)) panel.editors.remember();
      panel.cleanup();
      panel.editors.clear();
      panel.host.remove();
      mounted.delete(file);
    }
    if (!opened.size) return;
    for (const [file, box] of positions) {
      if (!box.panel) continue;
      if (!mounted.has(file))
        mounted.set(file, mount(file, index, opened.get(file.path), box.panel));
      const { host, editors } = mounted.get(file);
      if (editors.layout.width !== box.panel.w || editors.layout.editor_height !== box.panel.h)
        size(host, editors.layout, box.panel);
      host.style.left = `${box.panel.x}px`;
      host.style.top = `${box.panel.y}px`;
    }
  }
  function jump(node) {
    mounted.get(node.file)?.editors.jump(node.line);
  }
  return { drafts, live, opened, layout, jump };
}
