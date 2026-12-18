import * as UI from "../engine/src/ui/2d/immediate.js";
import wallpaper_url from "./dusk.jpg";
import robot_url from "../desktop/icons/hush.png";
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
  terminal: "M4 5l7 7-7 7M13 19h8",
  play: "M6 3L21 12L6 21Z",
  edit: "M4 16 17 3l4 4L8 20l-5 1ZM14 6l4 4",
  bolt: "M14 2 4 14h7l-1 8 10-12h-7Z",
  up: "M5 15l7-7 7 7",
  folder: "M2 6Q2 4 4 4H9L12 7H20Q22 7 22 9V18Q22 20 20 20H4Q2 20 2 18Z",
  branch:
    "M6 8v8M6 13C6 10 18 15 18 9M6 2a3 3 0 1 0 .01 0M6 16a3 3 0 1 0 .01 0M18 3a3 3 0 1 0 .01 0",
  down: "M5 9l7 7 7-7",
  history: "M2 5v5h5M2 10a10 10 0 1 1 2 8M12 6v6l4 3",
  archive: "M3 4h18v4H3ZM5 8v12h14V8M10 12h4",
  popout: "M10 5H5Q3 5 3 7V19Q3 21 5 21H17Q19 21 19 19V14M11 13L21 3M14 3H21V10",
  reply: "M10 5 3 12l7 7v-4q8 0 11 5Q21 9 10 9Z",
  gear: "M10 2h4l.6 2.5 1.7.7 2.2-1.3 2.6 2.6-1.3 2.2.7 1.7L23 11v3l-2.5.6-.7 1.7 1.3 2.2-2.6 2.6-2.2-1.3-1.7.7L14 23h-4l-.6-2.5-1.7-.7-2.2 1.3-2.6-2.6 1.3-2.2-.7-1.7L1 14v-3l2.5-.6.7-1.7-1.3-2.2 2.6-2.6 2.2 1.3 1.7-.7ZM16 12.5a4 4 0 1 1-8 0 4 4 0 1 1 8 0Z",
  chart: "M3 3v18h18M8 16v-5M13 16V5M18 16V8",
  attach: "M20 11 11 20A6 6 0 0 1 2.5 11.5L12 2a4 4 0 0 1 5.7 5.7L8.5 17a2 2 0 0 1-2.8-2.8L14 6",
  add: "M5 12h14M12 5v14",
  search: "M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0M16 16l5 5",
  account: "M16 7a4 4 0 1 1-8 0 4 4 0 1 1 8 0M4 21v-2q0-5 8-5t8 5v2",
  key: "M14 13a6 6 0 1 0-4-4L2 17v5h5v-3h3v-3ZM16 7h.5",
  gemini: "M12 1Q13 11 23 12Q13 13 12 23Q11 13 1 12Q11 11 12 1Z",
  anthropic: "M12 2v20M2 12h20M5 5l14 14M5 19 19 5M8 3l8 18M3 16l18-8M3 8l18 8M8 21l8-18",
  openai: "M12 1 22 7v10l-10 6-10-6V7ZM2 7l10 6 10-6M12 13v10M7 4l10 6v10",
  trash: "M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7M14 10v7",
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

export function create_widgets(draw, initial_values = null) {
  const tray = new URLSearchParams(location.search).has("tray");
  const canvas = document.getElementById("ui-canvas");
  const ctx = canvas.getContext("2d");
  const input = UI.UIContext.input_state;
  const controls = UI.UIContext.input_field_state;
  const robot = new Image();
  robot.src = robot_url;
  UI.bind_text_input(canvas, redraw);
  let wallpaper = null,
    origin_x = 0,
    origin_y = 0,
    w = 0,
    h = 0;
  let frame = 0;
  let clicked = null;
  let shift_click = false;
  let tooltip = "";
  let list = null;
  let pager = null;
  let drag_offset = null;
  let suppress_click = false;

  function redraw() {
    if (!frame) frame = requestAnimationFrame(paint);
  }

  const ready = Promise.all([
    robot.decode().then(redraw),
    document.fonts.load(`450 16px ${family}`).then(() => {
      for (const field of UI.UIContext.text_input.visible) field.dirty = true;
      redraw();
    }),
    !tray &&
      fetch(wallpaper_url)
        .then((response) => response.blob())
        .then(createImageBitmap.bind(window))
        .then((image) => {
          wallpaper = image;
          redraw();
        }),
  ]);

  function backdrop(ctx) {
    ctx.save();
    const width = canvas.clientWidth,
      height = canvas.clientHeight;
    if (wallpaper) {
      const zoom = Math.max(width / wallpaper.width, height / wallpaper.height);
      const dw = wallpaper.width * zoom,
        dh = wallpaper.height * zoom;
      ctx.drawImage(wallpaper, (w - dw) / 2, (h - dh) / 2, dw, dh);
    } else {
      ctx.fillStyle = "#364661";
      ctx.fillRect(-origin_x, -origin_y, width, height);
    }
    ctx.shadowColor = "#04112299";
    ctx.shadowBlur = 50 * devicePixelRatio;
    ctx.shadowOffsetY = 18 * devicePixelRatio;
    ctx.fillStyle = "#191f29";
    ctx.beginPath();
    ctx.roundRect(0, 0, w, h, 16);
    ctx.fill();
    ctx.restore();
  }

  function paint() {
    frame = 0;
    const width = canvas.clientWidth,
      height = canvas.clientHeight,
      scale = devicePixelRatio;
    w = tray ? width : Math.min(520, Math.max(1, width - 20));
    h = tray ? height : Math.min(588, Math.max(358, height - 20));
    const x = Math.floor((width - w) / 2);
    const y = Math.floor((height - h) / 2);
    if (origin_x !== x || origin_y !== y) {
      origin_x = x;
      origin_y = y;
      document.body.style.setProperty("--panel-x", `${x}px`);
      document.body.style.setProperty("--panel-y", `${y}px`);
    }
    if (canvas.width !== Math.round(width * scale)) canvas.width = Math.round(width * scale);
    if (canvas.height !== Math.round(height * scale)) canvas.height = Math.round(height * scale);
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.translate(origin_x, origin_y);
    canvas.style.cursor = "";
    tooltip = "";
    list = pager = null;
    UI.reset_ui(w, h);
    if (!tray) UI.push_draw_command(backdrop);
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
    if (canvas.title !== tooltip) canvas.title = tooltip;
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
    width = w - x,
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
    return hit.hovered;
  }

  function icon(name, x, y, size = 24, color = white, weight = 1.85) {
    UI.push_draw_command((ctx) => {
      if (name === "logo") {
        if (robot.naturalWidth) ctx.drawImage(robot, x - size / 2, y - size / 2, size, size);
        return;
      }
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

  function field(
    id,
    placeholder,
    x,
    y,
    width,
    height,
    size = 14,
    type = "multiline",
    read_only = false,
    on_change = null
  ) {
    const multiline = type === "multiline" || type === "log",
      search = type === "search";
    const state = UI.input(id, {
      text_edit: true,
      value: initial_values?.[id],
      read_only,
      on_change,
      action_width: search && controls[id]?.value ? 30 : 0,
      x,
      y,
      width,
      height,
      origin_x,
      origin_y,
      multiline,
      secret: type === "password",
      placeholder,
      font: `420 ${size}px ${type === "command" || type === "log" ? "Menlo, monospace" : family}`,
      line_height: Math.round(size * 1.5),
      padding_left: multiline ? 0 : search ? 34 : 11,
      padding_right: multiline ? 5 : search ? 32 : 11,
      background_color: multiline ? null : inset,
      corner_radius: 8,
      border: multiline ? null : "1px solid #3b4655",
      focus_border: multiline ? null : "1px solid #70c8a5",
      text_color: white,
      placeholder_color: "#929fb2",
      cursor_color: mint,
      selection_color: "#34624f",
      scroll_color: "#657283",
    });
    if (state.hovered) canvas.style.cursor = "text";
    if (search && state.value) {
      button("Clear search", x + width - 30, y + 3, 27, height - 6, () => {
        UI.set_input_value(id, "");
        on_change?.("");
        UI.focus_input(id);
      });
      icon("close", x + width - 16, y + height / 2, 13, muted);
    }
    return state;
  }
  function scroll_list(state, top, height, count, row_height, draw_row) {
    const width = w;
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

  canvas.addEventListener(
    "wheel",
    (event) => {
      if (event.ctrlKey) return;
      const x = event.offsetX - origin_x;
      const y = event.offsetY - origin_y;
      if (pager && x >= 0 && x < w && y >= pager.top && y < pager.bottom) {
        event.preventDefault();
        pager.scroll(event);
        return;
      }
      if (!list || x < 0 || x >= w || y < list.top || y >= list.top + list.height) {
        if (UI.scroll_input(x, y, event)) event.preventDefault();
        return;
      }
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
    suppress_click = false;
    if (event.button !== 0) return;
    const x = event.offsetX - origin_x,
      y = event.offsetY - origin_y;
    if (UI.input_pointer_down(x, y, event.shiftKey)) {
      suppress_click = true;
      canvas.setPointerCapture(event.pointerId);
      return;
    }
    if (!list || x < w - 18 || x >= w) return;
    if (y < list.top || y > list.top + list.height) return;
    suppress_click = true;
    drag_offset = y >= list.y && y <= list.y + list.thumb ? y - list.y : list.thumb / 2;
    canvas.setPointerCapture(event.pointerId);
    pointer(event);
  };
  canvas.onlostpointercapture = () => {
    drag_offset = null;
    redraw();
  };
  function pointer(event) {
    input.x = event.offsetX - origin_x;
    input.y = event.offsetY - origin_y;
    UI.input_pointer_move(input.x, input.y);
    if (list && drag_offset !== null) {
      list.state.offset = (input.y - list.top - drag_offset) / list.ratio;
    }
    redraw();
  }
  canvas.onpointermove = pointer;
  canvas.onpointerleave = () => {
    input.x = input.y = -1;
    redraw();
  };
  canvas.onclick = (event) => {
    if (suppress_click) {
      suppress_click = false;
      return;
    }
    pointer(event);
    shift_click = event.shiftKey;
    input.clicked = true;
    cancelAnimationFrame(frame);
    paint();
  };
  window.addEventListener("resize", redraw);
  canvas.focus();
  redraw();
  return {
    box,
    label,
    button,
    icon,
    field,
    scroll_list,
    get shift_click() {
      return shift_click;
    },
    tooltip(text) {
      tooltip = text;
    },
    horizontal_pager(top, bottom, scroll) {
      pager = { top, bottom, scroll };
    },
    controls,
    ready,
    redraw,
    focus: UI.focus_input,
    set_value: UI.set_input_value,
    replace_input: UI.replace_input,
    decorate: UI.push_draw_command,
  };
}
