import { app, dialog, Menu, nativeImage, screen, Tray } from "electron";
import path from "node:path";
import { create_app_window } from "./window.js";

import { get_tray_panel_bounds } from "./tray_bounds.js";

function get_panel_placement(tray, config, linux, wayland) {
  if (wayland) {
    // Wayland does not expose the global cursor position or allow moving windows.
    const area = screen.getPrimaryDisplay().workArea;
    return {
      width: Math.min(config.width, area.width),
      height: Math.min(config.height, area.height),
    };
  }

  const icon_bounds = linux ? null : tray.getBounds();
  const anchor =
    icon_bounds?.width > 0 && icon_bounds.height > 0
      ? icon_bounds
      : { ...screen.getCursorScreenPoint(), width: 0, height: 0 };
  const display = anchor.width
    ? screen.getDisplayMatching(anchor)
    : screen.getDisplayNearestPoint(anchor);
  return get_tray_panel_bounds(anchor, display.workArea, config.width, config.height);
}

async function open_panel(state) {
  if (state.loading) return;

  const { tray, config, linux, wayland, url } = state;
  const bounds = get_panel_placement(tray, config, linux, wayland);
  let panel = state.panel;

  if (!panel) {
    panel = create_app_window(url, {
      ...bounds,
      show: false,
      paintWhenInitiallyHidden: false,
      frame: false,
      resizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      alwaysOnTop: true,
      transparent: true,
      backgroundColor: "#00000000",
      autoHideMenuBar: true,
    });
    state.panel = panel;
    if (process.platform !== "darwin") panel.removeMenu();
    panel.on("closed", () => {
      state.panel = null;
    });
    panel.on("blur", () => panel.hide());
    panel.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && input.key === "Escape") {
        event.preventDefault();
        panel.hide();
      }
    });

    state.loading = true;
    try {
      await panel.loadURL(url);
    } catch (error) {
      if (panel.isDestroyed()) return;
      panel.destroy();
      throw error;
    } finally {
      state.loading = false;
    }
    if (panel.isDestroyed()) return;
  }

  if (!wayland) panel.setBounds(bounds);
  panel.show();
  panel.focus();
}

function request_open_panel(state) {
  open_panel(state).catch((error) => {
    console.error("Failed to open Sundown tray panel:", error);
    dialog.showErrorBox("Sundown could not open the tray panel", error.message);
  });
}

export function start_tray(app_url, config) {
  const panel_url = new URL(app_url);
  panel_url.searchParams.set("tray", "1");
  const url = panel_url.href;

  const icon_path = path.join(app.getAppPath(), config.icon);
  const image = nativeImage.createFromPath(icon_path);
  if (image.isEmpty()) throw new Error(`Unable to load the tray icon: ${icon_path}`);

  const linux = process.platform === "linux";
  const wayland = linux && Boolean(process.env.WAYLAND_DISPLAY);
  const icon = image.resize({ width: linux ? 22 : 16 });
  icon.addRepresentation({
    scaleFactor: 2,
    buffer: image.resize({ width: linux ? 44 : 32 }).toPNG(),
  });

  if (process.platform === "darwin") {
    icon.setTemplateImage(image.isTemplateImage());
    app.setActivationPolicy("accessory");
  }

  const tray = new Tray(icon);
  tray.setToolTip(app.getName());

  const state = { tray, config, linux, wayland, url, panel: null, loading: false };
  const open = request_open_panel.bind(null, state);
  const menu = Menu.buildFromTemplate([
    { label: config.open_label, click: open },
    { type: "separator" },
    { label: config.quit_label, click: () => app.quit() },
  ]);

  if (linux) {
    // StatusNotifier hosts may consume activation themselves instead of emitting click.
    tray.setContextMenu(menu);
  } else {
    tray.on("click", open);
    tray.on("right-click", () => {
      state.panel?.hide();
      tray.popUpContextMenu(menu, screen.getCursorScreenPoint());
    });
  }
  app.once("will-quit", () => tray.destroy());
  return tray;
}
