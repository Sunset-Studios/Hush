import * as UI from "../engine/src/ui/2d/immediate.js";
import "./hush.css";

export const mint = "#92efc5";
export const white = "#f2f5f9";
export const muted = "#a6b0c0";
export const ink = "#10251f";
export const line = "#36404d";
export const inset = "#11161e";
export const surface = "#232c38";
const family = '"Inter Variable", system-ui, sans-serif';
const paths = {
  logo: "M2 10v4M7 6v12M12 3v18M17 6v12M22 10v4",
  folder: "M2 6Q2 4 4 4H9L12 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18Z",
  branch:
    "M6 8v8M6 13C6 10 18 15 18 9M6 2a3 3 0 1 0 .01 0M6 16a3 3 0 1 0 .01 0M18 3a3 3 0 1 0 .01 0",
  down: "M5 9l7 7 7-7",
  history: "M2 5v5h5M2 10a10 10 0 1 1 2 8M12 6v6l4 3",
  more: "M4 12h.1M12 12h.1M20 12h.1",
  attach: "M20 11 11 20A6 6 0 0 1 2.5 11.5L12 2a4 4 0 0 1 5.7 5.7L8.5 17a2 2 0 0 1-2.8-2.8L14 6",
  add: "M5 12h14M12 5v14",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5 5",
  account: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2q0-5 8-5t8 5v2",
  key: "M14 13a6 6 0 1 0-4-4L2 17v5h5v-3h3v-3ZM16 7h.5",
  gemini: "M12 1Q13 11 23 12Q13 13 12 23Q11 13 1 12Q11 11 12 1Z",
  anthropic: "M12 2v20M2 12h20M5 5l14 14M5 19 19 5M8 3l8 18M3 16l18-8M3 8l18 8M8 21l8-18",
  openai: "M12 1 22 7v10l-10 6-10-6V7ZM2 7l10 6 10-6M12 13v10M7 4l10 6v10",
  layers: "M1 7l11-5 11 5-11 5ZM1 12l11 5 11-5M1 17l11 5 11-5",
  enter: "M21 4v8q0 3-3 3H3m5-5-5 5 5 5",
  close: "M5 5l14 14M19 5L5 19",
  stop: "M5 4h14q1 0 1 1v14q0 1-1 1H5q-1 0-1-1V5q0-1 1-1Z",
  check: "M4 12l5 5L20 6",
  next: "M9 5l7 7-7 7",
  back: "M15 5l-7 7 7 7",
  spinner: "M2 12a10 10 0 1 1 13 9.5",
};
for (const key in paths) paths[key] = new Path2D(paths[key]);

export function create_widgets(draw) {
  document.getElementById("gpu-canvas").remove();
  const panel = document.createElement("main");
  const canvas = document.getElementById("ui-canvas");
  document.body.append(panel);
  panel.append(canvas);
  const ctx = canvas.getContext("2d");
  const input = UI.UIContext.input_state;
  const controls = new Map();
  const decorations = [];
  let frame = 0;
  let clicked = null;
  let focus = null;
  let list = null;
  let drag_offset = null;
  let scrollbar_click = false;

  function redraw() {
    if (!frame) frame = requestAnimationFrame(paint);
  }

  function paint() {
    frame = 0;
    const w = panel.clientWidth,
      h = panel.clientHeight,
      scale = devicePixelRatio;
    if (canvas.width !== Math.round(w * scale)) canvas.width = Math.round(w * scale);
    if (canvas.height !== Math.round(h * scale)) canvas.height = Math.round(h * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, w, h);
    canvas.style.cursor = "";
    canvas.title = "";
    decorations.length = 0;
    list = null;
    for (const field of controls.values()) field.used = false;
    UI.reset_ui(w, h);
    UI.panel(
      {
        x: 0,
        y: 0,
        width: w,
        height: h,
        layout: "absolute",
        background_color: "#191f29",
        corner_radius: 16,
        border: "2px solid #46505e",
      },
      () => draw(w, h)
    );
    UI.flush_ui(ctx);
    for (const decorate of decorations) decorate(ctx);
    for (const field of controls.values()) field.hidden = !field.used;
    if (focus && controls.get(focus)?.used) controls.get(focus).focus();
    focus = null;
    input.clicked = false;
    if (clicked) {
      const action = clicked;
      clicked = null;
      action();
      redraw();
    }
  }

  function box(x, y, width, height, color, border, radius = 10) {
    UI.label("", {
      x,
      y,
      width,
      height,
      background_color: color,
      border: border && `1px solid ${border}`,
      corner_radius: radius,
    });
  }

  function label(
    text,
    x,
    y,
    size = 13,
    color = white,
    weight = 450,
    width = panel.clientWidth - x,
    mono = false,
    align = "left"
  ) {
    if (width <= 0) return 0;
    if (text.length > 256) text = text.slice(0, 256) + "…";
    const font = `${weight} ${size}px ${mono ? "Menlo, monospace" : family}`;
    ctx.font = font;
    if (ctx.measureText(text).width > width) {
      while (text && ctx.measureText(text + "…").width > width) text = text.slice(0, -1);
      text += "…";
    }
    UI.label(text, {
      x,
      y: y - 17,
      height: 34,
      width,
      font,
      text_valign: "middle",
      text_align: align,
      text_color: color,
    });
    return ctx.measureText(text).width;
  }

  function button(title, x, y, width, height, action, fill, outline, radius = 7) {
    const style = {
      x,
      y,
      width,
      height,
      corner_radius: radius,
      background_color: fill,
      border: outline && `1px solid ${outline}`,
    };
    const hit = UI.button("", style);
    if (hit.hovered) {
      canvas.style.cursor = "pointer";
      canvas.title = title;
      style.background_color =
        fill === white
          ? "#dae0e8"
          : fill === mint
            ? "#b0ffdb"
            : fill === "#203933"
              ? "#284940"
              : fill === "#2c3846"
                ? "#354354"
                : "#ffffff12";
    }
    if (hit.clicked) clicked = action;
  }

  function icon(name, x, y, size = 24, color = white, weight = 1.85) {
    decorations.push((ctx) => {
      ctx.save();
      ctx.translate(x, y);
      if (name === "spinner") ctx.rotate(performance.now() / 200);
      ctx.scale(size / 24, size / 24);
      ctx.translate(-12, -12);
      ctx.strokeStyle = color;
      ctx.lineWidth = weight;
      ctx.lineCap = ctx.lineJoin = "round";
      ctx.stroke(paths[name]);
      ctx.restore();
    });
  }

  // Native editing preserves IME, selection, undo and password masking inside the immediate layout.
  function field(id, placeholder, x, y, width, height, size = 14, type = "textarea") {
    let el = controls.get(id);
    if (!el) {
      el = document.createElement(type === "textarea" ? "textarea" : "input");
      if (type !== "textarea") el.type = type;
      el.autocomplete = "off";
      el.spellcheck = false;
      controls.set(id, el);
      panel.append(el);
    }
    el.used = true;
    el.placeholder = placeholder;
    el.setAttribute("aria-label", placeholder);
    el.style.cssText = `left:${x}px;top:${y}px;width:${width}px;height:${height}px;font-size:${size}px`;
    return el;
  }
  function scroll_list(state, top, height, count, row_height, draw_row) {
    const width = panel.clientWidth;
    const limit = Math.max(0, count * row_height - height);
    state.offset = Math.max(0, Math.min(limit, state.offset));
    const first = Math.floor(state.offset / row_height);
    const end = Math.min(count, Math.ceil((state.offset + height) / row_height));
    UI.panel({ x: 0, y: top, width, height, layout: "absolute", clip: true }, () => {
      for (let index = first; index < end; index++) {
        const y = index * row_height - state.offset;
        const start = Math.max(0, y);
        draw_row(index, y, start, Math.min(height, y + row_height) - start);
      }
    });
    if (!limit) return;
    const thumb = Math.max(22, (height * height) / (count * row_height));
    const ratio = (height - thumb) / limit;
    const y = top + state.offset * ratio;
    list = { state, top, height, limit, row_height, thumb, ratio, y };
    box(width - 11, top, 4, height, "#293440", null, 2);
    box(width - 11, y, 4, thumb, drag_offset === null ? "#718090" : muted, null, 2);
  }

  panel.addEventListener(
    "wheel",
    (event) => {
      if (!list || event.ctrlKey) return;
      event.preventDefault();
      const unit =
        event.deltaMode === 1 ? list.row_height : event.deltaMode === 2 ? list.height : 1;
      list.state.offset = Math.max(
        0,
        Math.min(list.limit, list.state.offset + event.deltaY * unit)
      );
      redraw();
    },
    { passive: false }
  );
  canvas.onpointerdown = (event) => {
    scrollbar_click = false;
    if (!list || event.button !== 0 || event.offsetX < panel.clientWidth - 18) return;
    const y = event.offsetY;
    if (y < list.top || y > list.top + list.height) return;
    scrollbar_click = true;
    drag_offset = y >= list.y && y <= list.y + list.thumb ? y - list.y : list.thumb / 2;
    canvas.setPointerCapture(event.pointerId);
    pointer(event);
  };
  canvas.onlostpointercapture = () => {
    drag_offset = null;
    redraw();
  };
  function pointer(event) {
    if (list && drag_offset !== null) {
      list.state.offset = (event.offsetY - list.top - drag_offset) / list.ratio;
    }
    input.x = event.offsetX;
    input.y = event.offsetY;
    redraw();
  }
  canvas.onpointermove = pointer;
  canvas.onpointerleave = () => {
    input.x = input.y = -1;
    redraw();
  };
  canvas.onclick = (event) => {
    if (scrollbar_click) {
      scrollbar_click = false;
      return;
    }
    pointer(event);
    input.clicked = true;
    cancelAnimationFrame(frame);
    paint();
  };
  window.addEventListener("resize", redraw);
  document.fonts.load(`450 16px ${family}`).then(redraw);
  redraw();
  return {
    box,
    label,
    button,
    icon,
    field,
    scroll_list,
    controls,
    redraw,
    focus: (id) => {
      focus = id;
      redraw();
    },
    decorate: (fn) => decorations.push(fn),
  };
}
