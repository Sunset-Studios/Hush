import { mint, muted, white, line } from "./widgets.js";

const row_height = 36;

function filter_files(picker) {
  const query = picker.query.toLowerCase();
  picker.index = 0;
  picker.offset = 0;
  if (!query) {
    picker.matches = picker.files;
    return;
  }
  const names = [];
  const paths = [];
  for (const file of picker.files) {
    if (file.search.startsWith(query, file.search.lastIndexOf("/") + 1)) names.push(file);
    else if (file.search.includes(query)) paths.push(file);
  }
  picker.matches = names.concat(paths);
}

export function create_file_picker(widgets, project, list_files) {
  const { controls, replace_input, redraw, box, button, label, scroll_list } = widgets;
  let picker = null;

  function close() {
    if (!picker) return;
    picker = null;
    redraw();
  }

  async function load(request) {
    try {
      const paths = await list_files(request.project);
      if (request !== picker) return;
      request.files = paths.sort().map((path) => {
        const split = path.lastIndexOf("/") + 1;
        return {
          path,
          search: path.toLowerCase(),
          name: path.slice(split),
          folder: path.slice(0, split),
        };
      });
      filter_files(request);
      request.status = paths.length ? "No matching files" : "No project files";
    } catch (error) {
      if (request !== picker) return;
      request.status = `Cannot list files: ${error.message}`;
    }
    redraw();
  }

  function change(value) {
    const { start, end } = controls.prompt;
    const match = /@([^@\s]*)$/.exec(value.slice(0, end));
    if (!project() || start !== end || !match) return close();
    if (!picker || picker.start !== match.index || picker.project !== project()) {
      picker = {
        project: project(),
        start: match.index,
        end,
        query: match[1],
        files: [],
        matches: [],
        index: 0,
        offset: 0,
        height: 0,
        status: "Finding files…",
      };
      load(picker);
    } else {
      picker.end = end;
      picker.query = match[1];
      filter_files(picker);
    }
  }

  function active() {
    if (!picker) return false;
    const field = controls.prompt;
    if (
      !field.is_focused ||
      field.start !== picker.end ||
      field.end !== picker.end ||
      field.value[picker.start] !== "@" ||
      project() !== picker.project
    )
      close();
    return !!picker;
  }

  function choose(index) {
    if (!active()) return;
    const file = picker.matches[index];
    if (!file) return;
    const path = /[\s"\\]/.test(file.path) ? JSON.stringify(file.path) : file.path;
    const { start, end } = picker;
    const next = controls.prompt.value[end];
    const space = next === "\n" || next === "\t" ? "" : " ";
    replace_input(controls.prompt, `@${path}${space}`, start, next === " " ? end + 1 : end);
    close();
  }

  function keydown(event) {
    if (event.isComposing || event.shiftKey || event.metaKey || event.ctrlKey || !active()) return;
    const { key } = event;
    if (key === "Escape") close();
    else if (key === "Enter" || key === "Tab") choose(picker.index);
    else if (key === "ArrowUp" || key === "ArrowDown") {
      const count = picker.matches.length;
      if (count) {
        picker.index = (picker.index + (key === "ArrowUp" ? -1 : 1) + count) % count;
        const y = picker.index * row_height;
        picker.offset = Math.max(y + row_height - picker.height, Math.min(y, picker.offset));
        redraw();
      }
    } else return;
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function draw(w, top, height) {
    if (!active()) return false;
    box(12, top, w - 24, 1, line, null, 0);
    label("Project files", 24, top + 18, 13, mint, 600);
    label(
      "↑ ↓  Navigate     ↵  Select     Esc  Close",
      122,
      top + 18,
      12,
      muted,
      450,
      w - 146,
      false,
      "right"
    );
    picker.height = height - 44;
    if (!picker.matches.length) {
      label(picker.status, 24, top + height / 2 + 12, 14, muted, 450, w - 48, false, "center");
      return true;
    }
    scroll_list(
      picker,
      top + 36,
      picker.height,
      picker.matches.length,
      row_height,
      (index, y, start, visible) => {
        const file = picker.matches[index];
        const selected = picker.index === index;
        button(
          file.path,
          14,
          start,
          w - 32,
          visible,
          () => choose(index),
          selected ? "#203933" : null
        );
        const width = label(
          file.name,
          25,
          y + 18,
          14,
          selected ? mint : white,
          550,
          file.folder ? w * 0.52 : w - 52
        );
        label(file.folder, 36 + width, y + 18, 12, muted, 400, w - width - 64);
      }
    );
    return true;
  }

  return { change, close, active, draw, keydown };
}
