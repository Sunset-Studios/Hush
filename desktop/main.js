import { app, BrowserWindow, dialog, ipcMain, net, protocol, shell, safeStorage } from "electron";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { tray_config } from "./config.js";
import { serve_asset } from "./protocol.js";
import { SmokeSequenceSession, SmokeSession } from "./smoke.js";
import { start_tray } from "./tray.js";
import { create_app_window } from "./window.js";
import { Gateway } from "./gateway.js";

const development = !app.isPackaged && process.argv.includes("--development");
const smoke = process.argv.includes("--smoke");
const tray_mode = !smoke && (tray_config.enabled || process.argv.includes("--tray"));
const smoke_options = smoke ? JSON.parse(process.env.SUNDOWN_SMOKE_OPTIONS || "{}") : null;
const app_url = smoke
  ? smoke_options.url || "sundown://app/?smoke=1"
  : development
    ? "http://localhost:3000/"
    : "sundown://app/";
let main_window = null;
let smoke_session = null;
let gateway = null;
let quitting = false;
let workspace = app.isPackaged ? null : app.getAppPath();

async function describe_workspace() {
  if (!workspace) return { name: "Open folder", branch: "" };
  let branch = "";
  try {
    const result = await promisify(execFile)("git", ["branch", "--show-current"], {
      cwd: workspace,
      timeout: 3000,
      windowsHide: true,
    });
    branch = result.stdout.trim();
  } catch (error) {
    if (error.code !== 128 && error.code !== "ENOENT") throw error;
  }
  return { name: path.basename(workspace), branch };
}

function start_gateway() {
  gateway = new Gateway(path.join(app.getPath("userData"), "gateway"), {
    safeStorage,
    open_browser: (url) => shell.openExternal(url),
  });
  ipcMain.handle("hush:gateway", async (event, action, input) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || frame.url.split(/[?#]/)[0] !== app_url) {
      throw new Error("Invalid Hush caller");
    }
    if (action === "workspace") return describe_workspace();
    if (action === "chatgptUsage") return shell.openExternal("https://chatgpt.com/settings/usage");
    if (action === "openFolder") {
      const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        properties: ["openDirectory"],
      });
      if (result.canceled) return null;
      workspace = result.filePaths[0];
      return describe_workspace();
    }
    return gateway.invoke(action, input);
  });
  void gateway.start();
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    gateway.stop().then(() => {
      quitting = true;
      app.quit();
    });
  });
  process.once("SIGTERM", () => app.quit());
  process.once("SIGINT", () => app.quit());
}

// Preserve browser security boundaries while supporting modules, fetch and workers.
protocol.registerSchemesAsPrivileged([
  {
    scheme: "sundown",
    privileges: {
      standard: true,
      secure: true,
      supportFetchAPI: true,
      corsEnabled: true,
      stream: true,
      codeCache: true,
    },
  },
]);

async function create_window() {
  const window_preferences = smoke
    ? {
        preload: path.join(app.getAppPath(), "desktop/smoke_preload.cjs"),
        backgroundThrottling: false,
      }
    : {};
  main_window = create_app_window(app_url, { width: 1280, height: 720 }, window_preferences);
  main_window.on("closed", () => {
    main_window = null;
  });

  if (smoke) {
    const session_options = {
      url: app_url,
      output: smoke_options.output || path.resolve("diagnostics.json"),
      timeout_ms: smoke_options.timeout_ms || 60000,
      frames: smoke_options.frames || 5,
    };
    smoke_session = smoke_options.scene_switching
      ? new SmokeSequenceSession(app, main_window, ipcMain, {
          ...session_options,
          scenes: smoke_options.scenes,
        })
      : new SmokeSession(app, main_window, ipcMain, session_options);
  }

  await main_window.loadURL(app_url);
}

app
  .whenReady()
  .then(async () => {
    if (!smoke) {
      if (!app.requestSingleInstanceLock()) return app.quit();
      start_gateway();
    }
    if (!development) {
      const asset_root = path.join(
        app.isPackaged ? process.resourcesPath : app.getAppPath(),
        "dist"
      );
      protocol.handle("sundown", (request) => serve_asset(request, asset_root, net.fetch));
    }

    if (tray_mode) {
      start_tray(app_url, tray_config);
      return;
    }

    await create_window();
    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        create_window().catch(report_startup_error);
      }
    });
  })
  .catch(report_startup_error);

app.on("window-all-closed", () => {
  if (!tray_mode && process.platform !== "darwin") app.quit();
});

function report_startup_error(startup_error) {
  if (smoke) {
    smoke_session.fail("startup", startup_error.stack || startup_error.message);
    return;
  }
  console.error("Failed to start Sundown:", startup_error);
  dialog.showErrorBox("Sundown failed to start", startup_error.message);
  if (gateway) void gateway.stop().then(() => app.exit(1));
  else app.exit(1);
}
