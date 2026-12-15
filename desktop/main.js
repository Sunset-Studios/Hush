import { app, BrowserWindow, dialog, ipcMain, net, protocol, shell } from "electron";
import path from "node:path";
import { open, readFile, rename, stat, writeFile } from "node:fs/promises";
import {
  current_branch,
  local_branches,
  project_files,
  remote_branches,
  switch_branch,
} from "./gateway_git.js";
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
const projects_file = path.join(app.getPath("userData"), "projects.json");
let projects;

async function load_projects() {
  try {
    const paths = JSON.parse(await readFile(projects_file, "utf8"));
    if (
      !Array.isArray(paths) ||
      !paths.every((item) => typeof item === "string" && path.isAbsolute(item))
    )
      throw new Error("Invalid saved project list.");
    return paths;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    return app.isPackaged ? [] : [app.getAppPath()];
  }
}

// The most recently selected folder is first. Only the native picker can add paths.
async function describe_workspace(paths) {
  const folders = paths.map((folder) => ({ path: folder, name: path.basename(folder) || folder }));
  const workspace = paths[0];
  if (!workspace || !(await project_available(workspace)))
    return { name: "Projects", branch: "", projects: folders, path: null };
  return {
    name: folders[0].name,
    branch: await current_branch(workspace),
    projects: folders,
    path: workspace,
  };
}

async function project_available(folder) {
  try {
    return (await stat(folder)).isDirectory();
  } catch (error) {
    if (["ENOENT", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return false;
    throw error;
  }
}

async function select_project(folder) {
  const paths = [folder, ...projects.filter((item) => item !== folder)];
  const result = await describe_workspace(paths);
  if (!result.path) throw new Error("Project unavailable. Choose another folder.");
  if (folder !== projects[0]) {
    await writeFile(`${projects_file}.tmp`, JSON.stringify(paths), { mode: 0o600 });
    await rename(`${projects_file}.tmp`, projects_file);
    projects = paths;
  }
  return result;
}

async function open_attachment(parent) {
  const result = await dialog.showOpenDialog(parent, { properties: ["openFile"] });
  if (result.canceled) return null;
  const filename = result.filePaths[0];
  const file = await open(filename, "r");
  try {
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 5 * 1024 * 1024) throw new Error("Choose a file up to 5 MB.");
    const bytes = new Uint8Array(stat.size);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset);
      if (!bytesRead) throw new Error("Attachment changed while reading.");
      offset += bytesRead;
    }
    const images = {
      ".png": "image/png",
      ".jpg": "image/jpeg",
      ".jpeg": "image/jpeg",
      ".webp": "image/webp",
    };
    return {
      name: path.basename(filename),
      bytes,
      type: images[path.extname(filename).toLowerCase()] ?? "text/plain",
    };
  } finally {
    await file.close();
  }
}

const session_windows = new Map();

async function open_session(snapshot) {
  const url = new URL(app_url);
  url.searchParams.set("tray", "1");
  url.searchParams.set("session", "1");
  const panel = create_app_window(url.href, {
    width: 820,
    height: 740,
    minWidth: 400,
    minHeight: 300,
    frame: false,
    backgroundColor: "#191f29",
    autoHideMenuBar: true,
    show: false,
  });
  const contents = panel.webContents;
  session_windows.set(contents, snapshot);
  panel.once("closed", () => session_windows.delete(contents));
  try {
    await panel.loadURL(url.href);
    panel.show();
  } catch (error) {
    if (!panel.isDestroyed()) panel.destroy();
    throw error;
  }
}

function start_gateway() {
  gateway = new Gateway(path.join(app.getPath("userData"), "gateway"));
  let switching_branch = false;
  ipcMain.handle("hush:gateway", async (event, action, input) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || frame.url.split(/[?#]/)[0] !== app_url) {
      throw new Error("Invalid Hush caller");
    }
    if (session_windows.has(event.sender)) {
      if (action === "readSession") return session_windows.get(event.sender);
      throw new Error("Session windows are read-only.");
    }
    if (action === "openSession") return open_session(input);
    if (action === "workspace") {
      projects ??= await load_projects();
      return describe_workspace(projects);
    }
    if (
      switching_branch &&
      ["agent", "selectProject", "openFolder", "switchBranch"].includes(action)
    )
      throw new Error("Branch switch in progress.");
    if (["branches", "switchBranch", "projectFiles"].includes(action)) {
      const project = projects?.[0];
      if (!project || input.project !== project)
        throw new Error("Select an available project first.");
      if (action === "projectFiles") return project_files(project);
      if (action === "branches" && input.remote) return remote_branches(project);
      if (action === "branches")
        return { branch: await current_branch(project), branches: await local_branches(project) };
      if (gateway.chat_controller) throw new Error("Wait for the active request to finish.");
      switching_branch = true;
      try {
        return await switch_branch(project, input.branch, input.remote);
      } finally {
        switching_branch = false;
      }
    }
    if (action === "selectProject") {
      if (!projects?.includes(input)) throw new Error("Unknown project.");
      return select_project(input);
    }
    if (action === "agent") {
      const project = projects?.[0];
      if (!project || input.project !== project)
        throw new Error("Select an available project first.");
      const cancel = () => gateway.chat_controller?.abort();
      event.sender.once("destroyed", cancel);
      event.sender.once("did-start-navigation", cancel);
      try {
        return await gateway.invoke(
          action,
          input,
          (progress) => {
            if (!event.sender.isDestroyed()) event.sender.send("hush:activity", progress);
          },
          project
        );
      } finally {
        event.sender.off("destroyed", cancel);
        event.sender.off("did-start-navigation", cancel);
      }
    }
    if (action === "openAttachment")
      return open_attachment(BrowserWindow.fromWebContents(event.sender));
    if (action === "chatgptUsage") return shell.openExternal("https://chatgpt.com/settings/usage");
    if (action === "chatgptLogin")
      return shell.openExternal("https://auth.openai.com/codex/device");
    if (action === "connectAccount")
      return gateway.invoke(action, input, (code) => {
        if (!event.sender.isDestroyed()) event.sender.send("hush:device-code", code);
      });
    if (action === "openFolder") {
      projects ??= await load_projects();
      const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
        properties: ["openDirectory"],
      });
      if (result.canceled) return null;
      return select_project(result.filePaths[0]);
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
