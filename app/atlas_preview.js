import { element } from "./atlas_graph.js";
import { toolbar } from "./atlas_shell.js";
import { family, surface_renderer } from "./atlas_canvas.js";
import { muted, white } from "./widgets.js";

function hex_dump(bytes, offset) {
  const rows = [];
  for (let i = 0; i < bytes.length; i += 16) {
    const row = Array.from(bytes.subarray(i, i + 16));
    const hex = row.map((b) => b.toString(16).padStart(2, "0")).join(" ");
    const chars = row.map((b) => (b >= 32 && b < 127 ? String.fromCharCode(b) : ".")).join("");
    rows.push(`${(offset + i).toString(16).padStart(8, "0")}   ${hex.padEnd(47)}   ${chars}`);
  }
  return rows.join("\n");
}

export function draw_preview(parent, file, edit) {
  const panel = element(parent, "article", "preview");
  const head = toolbar(panel, "preview-tools", 32);
  head.caption(file.path, muted, true, `700 13px ${family}`);
  const label = head.caption("");
  const history = [];
  let offset = 0,
    end = 0,
    url;
  const previous = head.add("‹", "Previous page", () => load(history.pop())).button;
  const next = head.add("›", "Next page", () => {
    history.push(offset);
    load(end);
  }).button;
  const body = element(panel, "div", "preview-body");
  const content = element(body, "pre");
  const canvas = element(body, "canvas");
  canvas.ariaHidden = "true";
  const style = getComputedStyle(content);
  const font = style.fontSize + " " + style.fontFamily;
  // Match Chromium’s 1/64px line boxes so the selection stays aligned on long pages.
  const line_height = Math.round(parseFloat(style.lineHeight) * 64) / 64;
  let lines = [],
    picture;
  const invalidate = surface_renderer(canvas, (ctx, width, height) => {
    if (picture) {
      const scale = Math.min(
        1,
        (width - 40) / picture.naturalWidth,
        (height - 40) / picture.naturalHeight
      );
      if (scale <= 0) return;
      const w = picture.naturalWidth * scale;
      ctx.drawImage(picture, (width - w) / 2, 20, w, picture.naturalHeight * scale);
      return;
    }
    ctx.font = font;
    ctx.fillStyle = white;
    const top = 20 - content.scrollTop;
    const left = 20 - content.scrollLeft;
    const first = Math.max(0, Math.floor(-top / line_height));
    const last = Math.min(lines.length, Math.ceil((height - top) / line_height));
    for (let i = first; i < last; i++) ctx.fillText(lines[i], left, top + (i + 0.5) * line_height);
  });
  content.onscroll = invalidate;

  // A single transparent text run preserves browser selection, copy and accessibility.
  function show_text(text) {
    content.textContent = text;
    const native = /[\t\r\u0590-\u08ff\u202a-\u202e\u2066-\u2069]/.test(text);
    content.classList.toggle("native", native);
    lines = native ? [] : text.split("\n");
    invalidate();
  }

  function dispose() {
    invalidate.dispose();
    head.invalidate.dispose();
    if (url) URL.revokeObjectURL(url);
  }
  async function load(start, initial = false) {
    offset = start;
    previous.disabled = next.disabled = true;
    show_text("Loading…");
    try {
      const result = initial
        ? await window.hush.atlasOpen(file.path)
        : await window.hush.atlasPreview(file.path, start);
      if (!panel.isConnected) return;
      if (result.text !== undefined) {
        dispose();
        edit(result.text, panel);
        return;
      }
      const { link, bytes, size, image } = result;
      if (link !== undefined) {
        show_text(`Symbolic link → ${link}`);
        return;
      }
      end = start + bytes.length;
      content.scrollTop = content.scrollLeft = 0;
      if (image) {
        show_text("");
        const img = new Image();
        img.alt = file.path;
        img.onload = () => {
          if (!panel.isConnected) return;
          if (/\.(gif|webp|svg|avif)$/i.test(file.path) || animated_png(bytes)) {
            content.append(img);
          } else {
            picture = img;
            content.ariaLabel = file.path;
            invalidate();
          }
        };
        const type = /\.svg$/i.test(file.path) ? "image/svg+xml" : "";
        url = URL.createObjectURL(new Blob([bytes], { type }));
        img.onerror = () => {
          if (!panel.isConnected) return;
          show_text(hex_dump(bytes.subarray(0, 65536), 0));
          end = Math.min(65536, size);
          update(size);
        };
        img.src = url;
      } else {
        try {
          const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
          const text = decoder.decode(bytes, { stream: end < size });
          if (text.includes("\0")) throw new Error("Binary");
          if (end < size) end = start + new TextEncoder().encode(text).length;
          show_text(size ? text : "Empty file");
        } catch {
          show_text(hex_dump(bytes, start));
        }
      }
      update(size);
    } catch (error) {
      show_text(error.message);
    }
  }
  function update(size) {
    previous.disabled = !history.length;
    next.disabled = end >= size || end <= offset;
    label.text =
      label.button.textContent = `${offset ? offset + "–" : ""}${end} / ${size} bytes · Read only`;
    head.layout();
  }
  load(0, true);
  return dispose;
}

// Canvas drawImage freezes animations. APNG declares acTL before the first IDAT.
function animated_png(bytes) {
  const data = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (data.byteLength < 8 || data.getUint32(0) !== 0x89504e47) return false;
  for (let i = 8; i + 12 <= data.byteLength; i += 12 + data.getUint32(i)) {
    const type = data.getUint32(i + 4);
    if (type === 0x6163544c) return true;
    if (type === 0x49444154) return false;
  }
  return false;
}
