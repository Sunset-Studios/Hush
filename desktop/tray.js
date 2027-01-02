import { app, dialog, Menu, Notification, nativeImage, nativeTheme, screen, Tray } from "electron";
import path from "node:path";
import { run_compiler } from "./gateway_compiler.js";
import { create_app_window } from "./window.js";

import { get_panel_height, get_tray_panel_bounds } from "./tray_bounds.js";

function get_panel_placement(state, opening = false) {
  const { tray, config, linux, wayland, height } = state;
  if (wayland) {
    // Wayland does not expose the global cursor position or allow moving windows.
    const area = screen.getPrimaryDisplay().workArea;
    return {
      width: Math.min(config.width, area.width),
      height: Math.min(height, area.height),
    };
  }

  if (opening) {
    const icon_bounds = linux ? null : tray.getBounds();
    state.anchor =
      icon_bounds?.width > 0 && icon_bounds.height > 0
        ? icon_bounds
        : { ...screen.getCursorScreenPoint(), width: 0, height: 0 };
  }
  const { anchor } = state;
  const display = anchor.width
    ? screen.getDisplayMatching(anchor)
    : screen.getDisplayNearestPoint(anchor);
  return get_tray_panel_bounds(anchor, display.workArea, config.width, height);
}

async function open_panel(state, hidden = false) {
  if (state.loading) {
    if (!hidden) state.show_when_loaded = true;
    return;
  }
  state.show_when_loaded = !hidden;

  const { config, wayland, url } = state;
  const bounds = get_panel_placement(state, true);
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
      state.height = get_panel_height(false, false, config.height);
      state.set_status("idle");
    });
    panel.on("focus", state.acknowledge);
    panel.on("blur", state.acknowledge);
    panel.webContents.on("did-start-loading", () => state.set_status("idle"));
    panel.webContents.on("render-process-gone", () => state.set_status("idle"));
    panel.webContents.ipc.on("hush:session-status", (event, status) => {
      if (event.senderFrame !== panel.webContents.mainFrame) return;
      if (!["running", "ready", "idle", "waiting"].includes(status)) return;
      state.set_status(status);
    });
    panel.on("blur", () => panel.hide());
    panel.webContents.ipc.on("hush:hide-panel", () => panel.hide());

    panel.webContents.ipc.on("hush:panel-sections", (event, sessions, actions) => {
      if (event.senderFrame !== panel.webContents.mainFrame) return;
      if (typeof sessions !== "boolean" || typeof actions !== "boolean") return;
      state.height = get_panel_height(sessions, actions, config.height);
      const next = get_panel_placement(state);
      if (wayland) panel.setSize(next.width, next.height);
      else panel.setBounds(next);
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

  if (!state.show_when_loaded) return;
  if (!wayland) panel.setBounds(get_panel_placement(state));
  panel.show();
  panel.focus();
}

function request_open_panel(state, hidden = false) {
  open_panel(state, hidden).catch((error) => {
    console.error("Failed to open Sundown tray panel:", error);
    dialog.showErrorBox("Sundown could not open the tray panel", error.message);
  });
}

function load_icon(file, linux) {
  const icon_path = path.join(app.getAppPath(), file);
  const image = nativeImage.createFromPath(icon_path);
  if (image.isEmpty()) throw new Error(`Unable to load the tray icon: ${icon_path}`);

  const icon = image.resize({ width: linux ? 22 : 16 });
  icon.addRepresentation({
    scaleFactor: 2,
    buffer: image.resize({ width: linux ? 44 : 32 }).toPNG(),
  });

  if (process.platform === "darwin") icon.setTemplateImage(image.isTemplateImage());
  return icon;
}

// Bind each native menu item to the exact checkout and supervisor that
// were visible when the menu opened, even if chat switches worktrees.
export function application_menu(gateway, selected, report = application_notice) {
  const sessions = gateway.compiler_sessions;
  const projects = new Set(sessions.keys());
  if (selected) projects.add(selected);
  if (!projects.size) return [{ label: "Select a project in Hush", enabled: false }];
  return [...projects].map((project) => {
    const session = sessions.get(project);
    const paused = session?.paused;
    const item = (label, action) => ({
      label,
      click: async () => {
        try {
          if (
            gateway.controller.signal.aborted ||
            session !== sessions.get(project) ||
            (action === "pause" && paused !== session.paused)
          )
            throw new Error("The session changed. Reopen the tray menu.");
          if (action === "preview") return await gateway.open_preview(project);
          const result = await run_compiler(
            [action],
            project,
            null,
            null,
            gateway.controller.signal,
            sessions,
            gateway.compiler_daemon
          );
          const text = result.choices[0].message.content;
          report(project, text, text.startsWith("Reload rolled back"));
        } catch (error) {
          report(project, error.message, true);
        }
      },
    });
    const submenu = [{ label: project, enabled: false }, { type: "separator" }];
    if (session) {
      submenu.push(
        { label: session.label || "Starting…", enabled: false },
        item("Open preview", "preview"),
        item(paused ? "Resume" : "Pause", "pause"),
        item("Save checkpoint", "checkpoint"),
        item("Reload published build", "reload"),
        {
          ...item("Optimize in background", "optimize"),
          enabled: !gateway.compiler_daemon.optimizing,
        },
        { ...item("Optimization status", "optimization"), enabled: Boolean(session.performance) },
        { type: "separator" },
        item("Save and stop", "stop")
      );
    } else {
      submenu.push(item("Start or resume", "live"));
    }
    const name = path.basename(project);
    const duplicate = [...projects].some(
      (other) => other !== project && path.basename(other) === name
    );
    return { label: (duplicate ? project : name).replaceAll("&", "&&"), submenu };
  });
}

function application_notice(project, body, failed) {
  const title = "Hush · " + path.basename(project);
  if (failed) dialog.showErrorBox(title, body);
  else if (Notification.isSupported()) new Notification({ title, body, silent: true }).show();
}

export function start_tray(app_url, config, recover = false, applications, workbench) {
  const panel_url = new URL(app_url);
  panel_url.searchParams.set("tray", "1");
  const url = panel_url.href;

  const linux = process.platform === "linux";
  const wayland = linux && Boolean(process.env.WAYLAND_DISPLAY);
  const mac = process.platform === "darwin";
  if (mac) app.setActivationPolicy("accessory");

  const icons = { idle: load_icon(config.icon, linux) };
  for (const suffix of mac ? ["Light", "Dark"] : [""]) {
    for (const status of ["running", "ready"]) {
      const key = status + suffix;
      icons[key] = load_icon(`desktop/icons/${key}.png`, linux);
    }
  }
  const tray = new Tray(icons.idle);
  const name = app.getName();
  tray.setToolTip(name);

  let status = "idle";

  function update_icon() {
    if (tray.isDestroyed()) return;
    const suffix =
      mac && status !== "idle" ? (nativeTheme.shouldUseDarkColors ? "Dark" : "Light") : "";
    tray.setImage(icons[(status === "waiting" ? "ready" : status) + suffix]);
  }

  if (mac) nativeTheme.on("updated", update_icon);

  function set_status(next) {
    if (tray.isDestroyed() || status === next) return;
    status = next;
    update_icon();
    tray.setToolTip(
      next === "waiting"
        ? `${name}: Needs input`
        : next === "idle"
          ? name
          : `${name}: Session ${next}`
    );
  }

  function acknowledge() {
    if (status === "ready") set_status("idle");
  }

  const state = {
    tray,
    config,
    linux,
    wayland,
    url,
    set_status,
    acknowledge,
    panel: null,
    anchor: null,
    height: get_panel_height(false, false, config.height),
    loading: false,
  };
  const open = request_open_panel.bind(null, state, false);
  const notifications = new Set();
  tray.on("session-notification", ({ outcome, preview }) => {
    if (!Notification.isSupported())
      return;
    const labels = {
      waiting: "A task needs your input",
      blocked: "A task is blocked",
      completed: "Task completed",
      reply: "Your reply is ready",
      conflict: "Your project has unresolved Git conflicts",
      paused: "A session paused and needs attention",
      failed: "A task failed",
    };
    if (!Object.hasOwn(labels, outcome)) return;
    try {
      const text = Array.from(preview?.trim().replace(/\s+/g, " ") || "");
      const notification = new Notification({
        title: `Hush — ${labels[outcome]}`,
        body: text.length > 180 ? `${text.slice(0, 179).join("")}…` : text.join(""),
        silent: true,
      });
      notifications.add(notification);
      const release = () => notifications.delete(notification);
      notification.once("close", release);
      notification.once("failed", release);
      notification.once("click", open);
      notification.on("failed", (_, error) => console.warn("Session notification failed:", error));
      notification.show();
    } catch (error) {
      console.warn("Session notification unavailable:", error);
    }
  });
  if (recover) request_open_panel(state, true);
  const menu = () =>
    Menu.buildFromTemplate([
      { label: config.open_label, click: open },
      ...(workbench
        ? [
            {
              label: "hushc Workbench…",
              click: () =>
                workbench().catch((error) => dialog.showErrorBox("hushc Workbench", error.message)),
            },
          ]
        : []),
      ...(applications ? [{ label: "Live applications", submenu: applications() }] : []),
      { type: "separator" },
      { label: config.quit_label, click: () => app.quit() },
    ]);

  if (linux) {
    // StatusNotifier hosts may consume activation themselves instead of emitting click.
    tray.setContextMenu(menu());
    tray.on("applications-changed", () => tray.setContextMenu(menu()));
  } else {
    tray.on("click", open);
    tray.on("right-click", () => {
      state.panel?.hide();
      tray.popUpContextMenu(menu(), screen.getCursorScreenPoint());
    });
  }
  app.once("will-quit", () => {
    if (mac) nativeTheme.off("updated", update_icon);
    tray.destroy();
  });
  return tray;
}
