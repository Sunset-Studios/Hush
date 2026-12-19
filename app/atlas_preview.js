import { button, element } from "./atlas_graph.js";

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
  const head = element(panel, "div", "bar");
  element(head, "strong", "grow", file.path);
  const label = element(head, "span");
  const history = [];
  let offset = 0,
    end = 0,
    url;
  const previous = button(head, "‹", "Previous page", () => load(history.pop()));
  const next = button(head, "›", "Next page", () => {
    history.push(offset);
    load(end);
  });
  const content = element(panel, "pre");
  async function load(start, initial = false) {
    offset = start;
    previous.disabled = next.disabled = true;
    content.textContent = "Loading…";
    try {
      const result = initial
        ? await window.hush.atlasOpen(file.path)
        : await window.hush.atlasPreview(file.path, start);
      if (!panel.isConnected) return;
      if (result.text !== undefined) {
        edit(result.text, panel);
        return;
      }
      const { link, bytes, size, image } = result;
      if (link !== undefined) {
        content.textContent = `Symbolic link → ${link}`;
        return;
      }
      end = start + bytes.length;
      content.scrollTop = content.scrollLeft = 0;
      if (image) {
        content.replaceChildren();
        const img = element(content, "img");
        const type = /\.svg$/i.test(file.path) ? "image/svg+xml" : "";
        url = URL.createObjectURL(new Blob([bytes], { type }));
        img.onerror = () => {
          content.textContent = hex_dump(bytes.subarray(0, 65536), 0);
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
          content.textContent = size ? text : "Empty file";
        } catch {
          content.textContent = hex_dump(bytes, start);
        }
      }
      update(size);
    } catch (error) {
      content.textContent = error.message;
    }
  }
  function update(size) {
    previous.disabled = !history.length;
    next.disabled = end >= size || end <= offset;
    label.textContent = `${offset ? offset + "–" : ""}${end} / ${size} bytes · Read only`;
  }
  load(0, true);
  return () => {
    if (url) URL.revokeObjectURL(url);
  };
}
