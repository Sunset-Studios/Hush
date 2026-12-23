import { countColumn } from "@codemirror/state";

export const header_height = 58;
export const footer_height = 34;
export const map_width = 198;
export const map_height = 122;

export function widest_line(lines, tab_size) {
  let columns = 0;
  for (const line of lines) {
    const width = /^[ -~]*$/.test(line) ? line.length : countColumn(line, tab_size);
    columns = Math.max(columns, width);
  }
  return columns;
}

// Share CSS-pixel bounds between immediate drawing, input and native hosts without layout reads.
export class AtlasLayout {
  terminal_request = null;
  terminal_visible = false;

  resize(width, height) {
    this.width = width;
    this.height = height;
    this.footer_top = Math.max(header_height, height - footer_height);
    this.gutter = width * 0.025;
    this.editor_width = width - 2 * this.gutter;
    this.editor_top = height * 0.04;
    this.expanded_height = height * 0.46;
    this.update_drawer();
  }

  set_drawer(visible, pointer_y) {
    this.terminal_visible = visible;
    if (pointer_y !== undefined) this.terminal_request = this.footer_top - pointer_y;
    this.update_drawer();
  }

  update_drawer() {
    const available = this.footer_top - header_height;
    const preferred = this.terminal_request ?? this.height * 0.34;
    this.terminal_height = this.terminal_visible
      ? Math.min(available, Math.max(160, Math.min(preferred, this.height - 300)))
      : 0;
    this.stage_height = available - this.terminal_height;
    this.editor_height = Math.max(0, this.stage_height - this.height * 0.13);
  }

  columns(left, right, reveal) {
    this.gap = this.editor_width * 0.04 * reveal;
    this.left_width = this.editor_width * left;
    this.right_width = this.editor_width * right;
    this.right_x = this.gutter + this.editor_width - this.right_width;
    this.center_x = this.gutter + this.left_width + this.gap;
    this.center_width = this.right_x - this.gap - this.center_x;
    this.center_fraction = this.center_width / this.editor_width;
  }
}
