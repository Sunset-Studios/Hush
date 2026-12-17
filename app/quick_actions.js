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
    actions = load_actions();
    page = Math.max(0, page_count() - 1);
    redraw();
  });

  function create() {
    if (window.hush) return window.hush.openActionEditor().catch(report);
    const popup = window.open(
      "?tray=1&quick-action=1",
      "quick-action",
      "popup,width=440,height=516"
    );
    if (!popup) report(new Error("Allow popups to create a Quick Action."));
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

  return function draw_actions(w, top, height, busy) {
    box(12, top, w - 24, 1, line, null, 0);
    icon("bolt", 28, top + 21, 16, muted);
    label("Quick Actions", 44, top + 21, 13, muted, 600);
    button("New action", w - 115, top + 5, 103, 32, create);
    icon("add", w - 102, top + 21, 15, mint);
    label("New action", w - 89, top + 21, 13, mint, 550);
    if (page_count() > 1) {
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
          create,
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
      if (busy) box(x, y, width, row - 5, surface, line, 8);
      else if (button(action.name, x, y, width, row - 5, () => launch(action), surface, line, 8))
        hovered = action;
      icon(action.icon, x + 19, center, 17, busy ? muted : action_icons[action.icon]);
      label(action.name, x + 36, center, 13, busy ? muted : white, 550, width - 64);
      if (action.project) icon("folder", x + width - 16, center, 13, muted);
    }
    if (hovered?.project) {
      box(16, top - 31, w - 32, 30, inset, line, 7);
      label(`Run in: ${hovered.project}`, 28, top - 16, 12, white, 500, w - 56);
    }
  };
}
