const icon_gap = 6;
export const section_header_height = 42;
export const expanded_actions_height = 164;

export function get_panel_height(sessions, actions, full_height = 632) {
  const composer_and_footer = 232 + 44;
  const actions_height = actions ? expanded_actions_height : section_header_height;
  return sessions
    ? full_height - (expanded_actions_height - actions_height)
    : Math.min(full_height, composer_and_footer + section_header_height + actions_height);
}

// All inputs and outputs are Electron device-independent pixels. Work areas can
// have negative origins when the tray is on a secondary display.
export function get_tray_panel_bounds(anchor, work_area, requested_width, requested_height) {
  const width = Math.min(requested_width, work_area.width);
  const height = Math.min(requested_height, work_area.height);
  const right = work_area.x + work_area.width;
  const bottom = work_area.y + work_area.height;
  const anchor_right = anchor.x + anchor.width;
  const anchor_bottom = anchor.y + anchor.height;

  let x = anchor.x + (anchor.width - width) / 2;
  let y;
  if (anchor_right <= work_area.x || anchor.x >= right) {
    x = anchor_right <= work_area.x ? anchor_right + icon_gap : anchor.x - width - icon_gap;
    y = anchor.y + (anchor.height - height) / 2;
  } else {
    const below = bottom - anchor_bottom - icon_gap;
    const above = anchor.y - work_area.y - icon_gap;
    y = below >= height || below >= above ? anchor_bottom + icon_gap : anchor.y - height - icon_gap;
  }

  return {
    x: Math.round(Math.max(work_area.x, Math.min(x, right - width))),
    y: Math.round(Math.max(work_area.y, Math.min(y, bottom - height))),
    width,
    height,
  };
}
