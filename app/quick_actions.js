import { mint, muted, white, line, surface, inset } from "./widgets.js";

export const actions_key = "hush.quickActions";
export const action_icons = {
  bolt: "#ffd478",
  search: "#80ceff",
  check: mint,
  branch: "#c6a1ff",
  chart: "#ff9e79",
  layers: "#7ce2e6",
  reply: "#ff96ba",
  gear: "#98aaff",
};

export function load_actions() {
  return JSON.parse(localStorage.getItem(actions_key) || "[]");
}

export function create_quick_actions(widgets, launch, report) {
  const { button, label, icon, box, decorate, redraw, horizontal_pager } = widgets;
  const register_dash = [5, 4];
  let actions = load_actions();
  let page = 0;
  const page_count = () => Math.ceil(actions.length / 6);
  window.addEventListener("storage", (event) => {
    if (event.key !== actions_key) return;
    const previous_count = actions.length;
    actions = load_actions();
    const last_page = Math.max(0, page_count() - 1);
    page = actions.length > previous_count ? last_page : Math.min(page, last_page);
    redraw();
  });

  function open_editor(index) {
    if (window.hush) return window.hush.openActionEditor(index).catch(report);
    const popup = window.open(
      "?tray=1&quick-action=1" + (index == null ? "" : `&edit=${index}`),
      "quick-action",
      "popup,width=440,height=552"
    );
    if (!popup) report(new Error("Allow popups to open the Quick Action editor."));
    else popup.focus();
  }

  let last_scroll = -Infinity;
  function scroll(event) {
    const delta = Math.abs(event.deltaX) > Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
    const elapsed = event.timeStamp - last_scroll;
    last_scroll = event.timeStamp;
    if (elapsed < 150) return;
    page = Math.max(0, Math.min(page_count() - 1, page + Math.sign(delta)));
    redraw();
  }

  return function draw_actions(w, top, height, expanded, toggle) {
    const paging = expanded && page_count() > 1;
    widgets.section_header(
      "Quick Actions",
      "bolt",
      top,
      paging ? w - 230 : w - 115,
      expanded,
      toggle
    );
    button("New action", w - 115, top + 5, 103, 32, open_editor);
    icon("add", w - 102, top + 21, 15, mint);
    label("New action", w - 89, top + 21, 13, mint, 550);
    if (!expanded || height < 100) return;
    if (paging) {
      horizontal_pager(top, top + height, scroll);
      if (page > 0) button("Previous", w - 230, top + 5, 32, 32, () => page--);
      icon("back", w - 214, top + 21, 15, page ? white : line);
      label(
        `${page + 1} / ${page_count()}`,
        w - 198,
        top + 21,
        12,
        muted,
        500,
        48,
        false,
        "center"
      );
      const next = page + 1 < page_count();
      if (next) button("Next", w - 150, top + 5, 32, 32, () => page++);
      icon("next", w - 134, top + 21, 15, next ? white : line);
    }
    let hovered = null;
    const width = (w - 40) / 2;
    const row = (height - 44) / 3;
    for (let i = 0; i < 6; i++) {
      const index = page * 6 + i;
      const action = actions[index];
      const x = 16 + (i % 2) * (width + 8);
      const y = top + 40 + Math.floor(i / 2) * row;
      const center = y + (row - 5) / 2;
      if (index === actions.length) {
        const active = button(
          "Register Action",
          x,
          y,
          width,
          row - 5,
          open_editor,
          "#ffffff03",
          null,
          8
        );
        const color = active ? mint : muted;
        decorate((ctx) => {
          ctx.save();
          ctx.strokeStyle = color;
          ctx.lineWidth = 1;
          ctx.setLineDash(register_dash);
          ctx.beginPath();
          ctx.roundRect(x + 0.5, y + 0.5, width - 1, row - 6, 8);
          ctx.stroke();
          ctx.restore();
        });
        label("Register Action", x, center, 13, color, 550, width, false, "center");
        continue;
      }
      if (!action) {
        box(x, y, width, row - 5, "#ffffff03", "#ffffff0c", 8);
        continue;
      }
      const edit_x = x + width - 30;
      box(x, y, width, row - 5, surface, line, 8);
      if (button(action.name, x, y, width - 30, row - 5, () => launch(action))) hovered = action;
      const editing = button("Edit action", edit_x, y, 30, row - 5, () => open_editor(index));
      icon("edit", edit_x + 15, center, 14, editing ? mint : muted);
      icon(action.icon, x + 19, center, 17, action_icons[action.icon]);
      label(action.name, x + 36, center, 13, white, 550, width - (action.project ? 90 : 70));
      if (action.project) icon("folder", edit_x - 12, center, 13, muted);
    }
    if (hovered?.project) {
      box(16, top - 31, w - 32, 30, inset, line, 7);
      label(`Run in: ${hovered.project}`, 28, top - 16, 12, white, 500, w - 56);
    }
  };
}
