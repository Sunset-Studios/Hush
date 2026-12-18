import { create_widgets, mint, muted, white, ink, line, inset, surface } from "./widgets.js";
import { action_icons, actions_key, load_actions } from "./quick_actions.js";

export function mount_action_editor() {
  const edit = new URLSearchParams(location.search).get("edit");
  const index = edit === null ? null : Number(edit);
  const existing = index === null ? null : load_actions()[index];
  document.title = index === null ? "New Quick Action" : "Edit Quick Action";
  const { button, label, box, icon, field, focus, controls, redraw, scroll_list } = create_widgets(
    draw,
    existing && { name: existing.name, system: existing.prompt }
  );
  const scopes = [{ name: "Current scope", path: null }];
  const scroll = { offset: 0 };
  let scope = existing?.project ? { name: existing.project, path: existing.project } : scopes[0];
  let selecting = false;
  let ask = existing?.ask ?? false;
  let transient = existing?.transient ?? false;
  let symbol = existing?.icon ?? "bolt";
  let error = index !== null && !existing ? "This action no longer exists." : "";
  focus("name");
  window.hush
    ?.workspace()
    .then(({ projects }) => {
      scopes.push(...projects);
      scope = scopes.find((item) => item.path === scope.path) ?? scope;
      redraw();
    })
    .catch((reason) => {
      error = reason.message;
      redraw();
    });

  function save() {
    const name = controls.name.value.trim();
    const prompt = controls.system.value.trim();
    if (!name || !prompt) {
      error = "Enter a name and system prompt.";
      focus(name ? "system" : "name");
      return;
    }
    persist({ name, prompt, project: scope.path, ask, transient, icon: symbol });
  }

  function delete_action() {
    if (window.confirm(`Delete Quick Action "${existing.name}"? This cannot be undone.`)) {
      persist(null);
    }
  }

  function persist(action) {
    try {
      const actions = load_actions();
      if (index === null) actions.push(action);
      else if (!existing || JSON.stringify(actions[index]) !== JSON.stringify(existing)) {
        error = "Action changed or removed. Reopen the editor.";
        return;
      } else if (action === null) actions.splice(index, 1);
      else actions[index] = action;
      localStorage.setItem(actions_key, JSON.stringify(actions));
      window.close();
    } catch {
      error = `Could not ${action === null ? "delete" : "save"} this action on this device.`;
    }
  }

  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape") {
      if (selecting) selecting = false;
      else window.close();
      redraw();
    }
  });

  function draw_scopes(w, h) {
    button("Back", 10, 10, 34, 34, () => (selecting = false));
    icon("back", 27, 27, 17, muted);
    label("Run in", 52, 27, 16, white, 620);
    scroll_list(scroll, 54, h - 70, scopes.length, 52, (index, y, start, visible) => {
      const item = scopes[index];
      button(
        item.name,
        16,
        start,
        w - 36,
        visible,
        () => {
          scope = item;
          selecting = false;
        },
        item === scope ? "#203933" : null
      );
      label(item.name, 28, y + 16, 14, item === scope ? mint : white, 550, w - 60);
      label(item.path || "Use the active project or chat", 28, y + 35, 12, muted, 400, w - 60);
    });
  }

  function draw(w, h) {
    if (selecting) return draw_scopes(w, h);
    const width = w - 40;
    label("Action name", 20, 24, 13, muted, 550);
    field("name", "Review changes", 20, 40, width, 36, 14, "text");
    label("System prompt", 20, 98, 13, muted, 550);
    box(20, 114, width, h - 438, inset, controls.system?.is_focused ? mint : line, 8);
    field("system", "Review the current diff for regressions…", 31, 124, width - 56, h - 458);
    label("Project", 20, h - 302, 13, muted, 550);
    button("Choose project", 20, h - 286, width, 36, () => (selecting = true), inset, line);
    icon("folder", 39, h - 268, 16, muted);
    label(scope.name, 56, h - 268, 14, white, 500, width - 108);
    icon("down", w - 40, h - 268, 14, muted);
    button("Prompt for additional info", 16, h - 240, w - 32, 36, () => (ask = !ask));
    box(21, h - 231, 18, 18, ask ? mint : inset, ask ? mint : line, 5);
    if (ask) icon("check", 30, h - 222, 14, ink, 3);
    label("Prompt for additional info before running", 50, h - 222, 13, white, 500);
    button("Transient Session", 16, h - 204, w - 32, 36, () => (transient = !transient));
    box(21, h - 195, 18, 18, transient ? mint : inset, transient ? mint : line, 5);
    if (transient) icon("check", 30, h - 186, 14, ink, 3);
    label("Transient Session", 50, h - 186, 13, white, 500);
    label("Remove from Sessions when done", 174, h - 186, 12, muted, 400, w - 194);
    label("Icon", 20, h - 145, 13, muted, 550);
    const icons = Object.entries(action_icons);
    const step = (width + 6) / icons.length;
    icons.forEach(([name, color], index) => {
      const x = 20 + index * step;
      button(
        name,
        x,
        h - 129,
        step - 6,
        38,
        () => (symbol = name),
        symbol === name ? color + "22" : surface,
        symbol === name ? color : line
      );
      icon(name, x + (step - 6) / 2, h - 110, 19, color);
    });
    label(error, 20, h - 73, 12, "#ffadab", 450, width);
    if (existing) {
      button("Delete action", 20, h - 54, 104, 36, delete_action);
      label("Delete action", 20, h - 36, 13, "#ffadab", 550, 104, false, "center");
    }
    button("Cancel", w - 232, h - 54, 80, 36, () => window.close());
    label("Cancel", w - 232, h - 36, 13, muted, 550, 80, false, "center");
    button("Save action", w - 142, h - 54, 122, 36, save, mint);
    label("Save action", w - 142, h - 36, 13, ink, 650, 122, false, "center");
  }
}
