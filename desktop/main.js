import { app, BrowserWindow, dialog, ipcMain, Menu, net, protocol, shell } from "electron";
import path from "node:path";
import { prune_projects } from "./gateway_projects.js";
import { open, readFile, rename, stat, writeFile } from "node:fs/promises";
import {
  current_branch,
  experiment_info,
  local_branches,
  project_files,
  remote_branches,
  select_branch,
  worktrees,
  validate_worktree,
} from "./gateway_git.js";
import { experiment } from "./gateway_experiments.js";
import { tray_config } from "./config.js";
import { serve_asset } from "./protocol.js";
import { SmokeSequenceSession, SmokeSession } from "./smoke.js";
import { application_menu, start_tray } from "./tray.js";
import { create_app_window } from "./window.js";
import { GatewaySessions } from "./gateway_sessions.js";
import { atlas_terminals } from "./gateway_terminal.js";
import { atlas_project } from "./gateway_atlas.js";
import { create_workbench } from "./gateway_workbench.js";
import { preview_gpu } from "./gateway_gpu.js";
import { open_preview } from "./gateway_preview.js";
import { compiler_installer } from "./gateway_compiler.js";
import { Gateway } from "./gateway.js";

const development = !app.isPackaged && process.argv.includes("--development");
const launch_workbench = development && process.argv.includes("--workbench");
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
const home_folder = app.getPath("home");
let projects;
let tray;
function refresh_applications() {
  if (tray && !tray.isDestroyed()) tray.emit("applications-changed");
}

async function load_projects() {
  let paths;
  try {
    paths = JSON.parse(await readFile(projects_file, "utf8"));
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    paths = app.isPackaged ? [] : [home_folder, app.getAppPath()];
  }
  if (!Array.isArray(paths)) throw new Error("Invalid saved project list.");
  const entries = [];
  let has_home = false;
  for (const item of paths) {
    const entry = typeof item === "string" ? { folder: item } : item;
    if (typeof entry?.folder !== "string" || !path.isAbsolute(entry.folder))
      throw new Error("Invalid saved project folder.");
    if (path.relative(home_folder, entry.folder) === "") {
      if (!has_home) entries.push({ folder: home_folder });
      has_home = true;
    } else entries.push(entry);
  }
  if (!has_home) entries.push({ folder: home_folder });
  return entries;
}

async function refresh_projects() {
  projects ??= await load_projects();
  const snapshot = projects;
  const remaining = await prune_projects(snapshot, home_folder);
  // A selection or registration may have replaced the list during stat calls.
  if (remaining === snapshot || projects !== snapshot || switching_project) return;
  switching_project = true;
  try {
    await save_projects(remaining);
  } finally {
    switching_project = false;
  }
}

async function describe_workspace(paths) {
  const folders = [{ path: home_folder, name: "Home" }];
  for (const { folder } of paths) {
    if (folder !== home_folder)
      folders.push({ path: folder, name: path.basename(folder) || folder });
  }
  const entry = paths[0];
  if (!entry || !(await project_available(entry.folder)))
    return { name: "Projects", branch: "", projects: folders, path: null };
  const { folder } = entry;
  const branch = folder === home_folder ? "" : await current_branch(folder);
  const trees =
    branch && entry.selected && entry.selected !== folder ? await worktrees(folder) : [];
  if (
    entry.selected &&
    entry.selected !== folder &&
    (!trees.some((tree) => tree.path === entry.selected) ||
      !(await project_available(entry.selected)))
  )
    delete entry.selected;
  const active = entry.selected || folder;
  if (active !== folder) await validate_worktree(folder, active, trees);
  return {
    name: folder === home_folder ? "Home" : path.basename(folder) || folder,
    branch: active === folder ? branch : await current_branch(active),
    projects: folders,
    folder,
    path: active,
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

async function save_projects(paths) {
  await writeFile(`${projects_file}.tmp`, JSON.stringify(paths), { mode: 0o600 });
  await rename(`${projects_file}.tmp`, projects_file);
  projects = paths;
  refresh_applications();
}

async function select_project(folder, selected) {
  if (path.relative(home_folder, folder) === "") folder = home_folder;
  const entry = projects.find((item) => item.folder === folder) || { folder };
  const paths = [
    selected ? { folder, selected } : { ...entry },
    ...projects.filter((item) => item.folder !== folder),
  ];
  const result = await describe_workspace(paths);
  if (!result.path || (selected && result.path !== selected))
    throw new Error("Project unavailable. Choose another folder.");
  await save_projects(paths);
  return result;
}

async function open_attachment(parent) {
  const result = await dialog.showOpenDialog(parent, {
    properties: ["openFile", "multiSelections"],
  });
  const files = [];
  if (!result.canceled) {
    for (const filename of result.filePaths) files.push(await read_attachment(filename));
  }
  return files;
}

async function read_attachment(filename) {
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
let active_atlas = null;
let workbench = null;
let quitting_workbench = false;

function update_activation_policy() {
  if (!tray_mode || process.platform !== "darwin" || quitting) return;
  app.setActivationPolicy(
    workbench || active_atlas || session_windows.size ? "regular" : "accessory"
  );
}

let action_editor;

async function open_action_editor(owner, index) {
  if (action_editor) {
    action_editor.show();
    return;
  }
  const url = new URL(app_url);
  url.searchParams.set("tray", "1");
  url.searchParams.set("quick-action", "1");
  if (index != null) {
    if (!Number.isSafeInteger(index) || index < 0) throw new Error("Invalid action index.");
    url.searchParams.set("edit", String(index));
  }
  const panel = create_app_window(url.href, {
    width: 440,
    height: 552,
    useContentSize: true,
    resizable: false,
    backgroundColor: "#191f29",
    autoHideMenuBar: true,
    show: false,
  });
  action_editor = panel;
  panel.once("closed", () => {
    action_editor = null;
    if (!quitting && owner && !owner.isDestroyed()) owner.show();
  });
  try {
    await panel.loadURL(url.href);
    panel.show();
  } catch (error) {
    if (!panel.isDestroyed()) panel.destroy();
    throw error;
  }
}

async function open_session(owner, snapshot) {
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
  session_windows.set(contents, { owner, snapshot, listening: false });
  panel.once("closed", () => {
    session_windows.delete(contents);
    update_activation_policy();
  });
  update_activation_policy();
  try {
    await panel.loadURL(url.href);
    panel.show();
  } catch (error) {
    if (!panel.isDestroyed()) panel.destroy();
    throw error;
  }
}

const atlas_cleanups = new Set();

app.on("will-quit", (event) => {
  if (!atlas_cleanups.size) return;
  event.preventDefault();
  Promise.allSettled(atlas_cleanups).then(() => app.quit());
});

async function open_atlas(project) {
  if (active_atlas && !active_atlas.panel.isDestroyed()) {
    const { panel } = active_atlas;
    if (panel.isMinimized()) panel.restore();
    panel.show();
    panel.focus();
    return;
  }

  const url = new URL(app_url);
  url.searchParams.set("atlas", "1");
  const panel = create_app_window(url.href, {
    width: 1440,
    height: 930,
    minWidth: 800,
    minHeight: 580,
    backgroundColor: "#191f29",
    frame: false,
  });
  if (process.platform !== "darwin") panel.removeMenu();
  const contents = panel.webContents;
  const terminals = atlas_terminals(project, (event) => {
    if (!contents.isDestroyed()) contents.send("hush:terminal", event);
  });
  contents.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) terminals.dispose();
  });
  contents.on("render-process-gone", terminals.dispose);
  contents.once("destroyed", terminals.dispose);
  const atlas = { project, panel, contents, terminals };
  active_atlas = atlas;
  update_activation_policy();
  panel.once("closed", () => {
    if (active_atlas === atlas) active_atlas = null;
    update_activation_policy();
    if (!atlas.filesystem) return;
    const cleanup = atlas.filesystem.dispose(shell.trashItem).catch(console.error);
    atlas_cleanups.add(cleanup);
    cleanup.finally(() => atlas_cleanups.delete(cleanup));
  });
  contents.on("will-prevent-unload", (event) => {
    if (
      dialog.showMessageBoxSync(panel, {
        message: "Discard unsaved Atlas edits?",
        buttons: ["Cancel", "Discard"],
        cancelId: 0,
      }) === 1
    )
      event.preventDefault();
  });
  try {
    await panel.loadURL(url.href);
  } catch (error) {
    if (!panel.isDestroyed()) panel.destroy();
    throw error;
  }
}

function filesystem_menu(panel, item) {
  const manager =
    process.platform === "darwin"
      ? "Finder"
      : process.platform === "win32"
        ? "Explorer"
        : "File Manager";
  return new Promise((resolve) => {
    const menu = Menu.buildFromTemplate([
      { label: `Open In ${manager}`, enabled: item.exists, click: () => resolve("reveal") },
      {
        label: item.directory ? "Delete Folder..." : "Delete File...",
        enabled: item.deletable,
        click: () => resolve("delete"),
      },
      { type: "separator" },
      {
        label: item.undo ? `Undo ${item.undo}` : "Undo",
        enabled: !!item.undo,
        accelerator: "CmdOrCtrl+Z",
        click: () => resolve("undo"),
      },
      {
        label: item.redo ? `Redo ${item.redo}` : "Redo",
        enabled: !!item.redo,
        accelerator: "CmdOrCtrl+Shift+Z",
        click: () => resolve("redo"),
      },
    ]);
    menu.popup({ window: panel, callback: () => setImmediate(resolve, null) });
  });
}

async function atlas_filesystem(atlas, { file, action, drafts }) {
  const index = await atlas.index;
  atlas.filesystem = index;
  if (action === "menu") action = await filesystem_menu(atlas.panel, index.item(file));
  if (!action) return false;
  if (action === "reveal") {
    shell.showItemInFolder(await index.reveal(file));
    return false;
  }
  return index.transact(action, file, async (target, directory) => {
    if (drafts.some((name) => name === target || name.startsWith(target + "/")))
      throw new Error("Save unsaved edits in this item before deleting it.");
    const { response } = await dialog.showMessageBox(atlas.panel, {
      type: "warning",
      message: directory ? "Delete this folder and all its contents?" : "Delete this file?",
      detail: `${target}\n\nYou can undo this deletion until you close Atlas.`,
      buttons: ["Cancel", "Delete"],
      defaultId: 0,
      cancelId: 0,
    });
    return response === 1;
  });
}

async function atlas_request(atlas, action, input) {
  if (action === "atlasTerminal") return atlas.terminals.request(input);
  if (action === "atlasMinimize") return atlas.panel.minimize();
  if (action === "atlasMaximize") {
    if (atlas.panel.isMaximized()) return atlas.panel.unmaximize();
    return atlas.panel.maximize();
  }
  if (action === "atlasIndex") {
    atlas.index ??= atlas_project(atlas.project);
    return (await atlas.index).snapshot;
  }
  if (action === "atlasFilesystem" && atlas.index) return atlas_filesystem(atlas, input);
  if (action === "atlasChanges" && atlas.index) return (await atlas.index).changes();
  if (action === "atlasDiff" && atlas.index) return (await atlas.index).diff(input.file);
  if (action === "atlasRevertExperiment" && atlas.index) {
    return (await atlas.index).revert_experiment(input.files, async (count) => {
      const { response } = await dialog.showMessageBox(atlas.panel, {
        type: "warning",
        message: "Discard all changes?",
        detail: `${atlas.project}\n\nRevert all ${count} changed ${count === 1 ? "file" : "files"} to HEAD? This permanently discards staged, unstaged and unsaved Atlas edits to these files and deletes new files, including untracked files. This cannot be undone.`,
        buttons: ["Cancel", "Discard changes"],
        defaultId: 0,
        cancelId: 0,
      });
      return response === 1;
    });
  }
  if (action === "atlasRevert" && atlas.index) {
    return (await atlas.index).revert(input.file, input.version, async (added) => {
      const { response } = await dialog.showMessageBox(atlas.panel, {
        type: "warning",
        message: added ? "Permanently delete this new file?" : "Revert this file to HEAD?",
        detail: `${input.file}\n\nAll staged, unstaged and unsaved Atlas edits to this file will be lost. This cannot be undone.`,
        buttons: ["Cancel", added ? "Delete file" : "Revert file"],
        defaultId: 0,
        cancelId: 0,
      });
      return response === 1;
    });
  }
  if (action === "atlasOpen" && atlas.index) return (await atlas.index).open(input.file);
  if (action === "atlasPreview" && atlas.index)
    return (await atlas.index).preview(input.file, input.offset);
  if (action === "atlasSave" && atlas.index)
    return (await atlas.index).save(input.file, input.text);
  throw new Error("Invalid Atlas request");
}

let sessions;

let switching_project = false;
async function open_workbench(model) {
  if (workbench) {
    if (workbench.isMinimized()) workbench.restore();
    workbench.show();
    workbench.focus();
    workbench.webContents.send(
      "hush:workbench-select",
      projects?.[0]?.selected || projects?.[0]?.folder
    );
    return;
  }
  workbench = create_workbench({
    cancelQuit: () => {
      quitting_workbench = false;
    },
    gateway: () => gateway,
    model,
    folders: async () => {
      await refresh_projects();
      return projects.map((p) => p.selected || p.folder);
    },
    register: async (folder) => {
      if (switching_project) throw new Error("Project selection in progress.");
      switching_project = true;
      try {
        projects ??= await load_projects();
        if (!projects.some((p) => p.folder === folder || p.selected === folder))
          await save_projects([...projects, { folder }]);
      } finally {
        switching_project = false;
      }
    },
    atlas: async (folder) => {
      if (active_atlas && active_atlas.project !== folder)
        throw new Error("Close the other Atlas project first.");
      return open_atlas(folder);
    },
  });
  workbench.once("closed", () => {
    workbench = null;
    update_activation_policy();
    if (quitting_workbench) {
      quitting_workbench = false;
      app.quit();
    }
  });
  update_activation_policy();
}

function start_gateway() {
  let closing = false;
  const ensure_compiler = compiler_installer(
    app.isPackaged ? process.resourcesPath : app.getAppPath(),
    app.isPackaged ? path.join(app.getPath("userData"), "compiler-target") : undefined
  );
  void ensure_compiler().catch((error) => console.warn(error.message));

  function create_gateway(root) {
    const instance = new Gateway(root);
    instance.compiler_daemon.ensureInstalled = ensure_compiler;
    instance.compiler_sessions.changed = refresh_applications;
    instance.open_gpu = (project, backend) => preview_gpu(instance, project, backend);
    instance.open_preview = (project) => open_preview(instance, project);
    return instance;
  }
  async function restart(failed) {
    await failed.stop();
    if (closing) return null;
    const next = create_gateway(failed.root);
    gateway = next;
    refresh_applications();
    await next.start();
    return closing ? null : next;
  }

  gateway = create_gateway(path.join(app.getPath("userData"), "gateway"));
  sessions = new GatewaySessions(
    gateway,
    path.join(app.getPath("userData"), development ? "pending-dev" : "pending"),
    restart,
    (notification) => tray?.emit("session-notification", notification)
  );
  ipcMain.handle("hush:gateway", async (event, action, input) => {
    const frame = event.senderFrame;
    if (!frame || frame !== event.sender.mainFrame || frame.url.split(/[?#]/)[0] !== app_url) {
      throw new Error("Invalid Hush caller");
    }
    if (active_atlas?.contents === event.sender) return atlas_request(active_atlas, action, input);
    if (session_windows.has(event.sender)) {
      if (action === "readSession") {
        const viewer = session_windows.get(event.sender);
        viewer.listening = true;
        return event.sender.send("hush:session", viewer.snapshot);
      }
      throw new Error("Session windows are read-only.");
    }

    if (action === "workspace") {
      await refresh_projects();
      return describe_workspace(projects);
    }
    if (event.sender === action_editor?.webContents)
      throw new Error("Editor can only read projects.");
    if (action === "openWorkbench") return open_workbench(input);
    if (action === "openActionEditor")
      return open_action_editor(BrowserWindow.fromWebContents(event.sender), input);
    if (action === "openSession") return open_session(event.sender, input);
    if (action === "updateSession") {
      for (const [contents, viewer] of session_windows) {
        const { owner, snapshot } = viewer;
        if (owner !== event.sender || snapshot.id !== input.id || contents.isDestroyed()) continue;
        snapshot.model = input.model;
        snapshot.turns[input.index] = input.turn;
        if (viewer.listening) contents.send("hush:session", input);
      }
      return;
    }
    const changing = ["selectProject", "openFolder", "selectBranch"].includes(action);
    if (changing || ["agent", "build", "openAtlas", "resumeSession"].includes(action)) {
      if (switching_project) throw new Error("Project or branch selection in progress.");
    }
    const entry =
      action === "build" ? projects?.find((item) => item.folder === input.folder) : projects?.[0];
    const project = entry?.selected || entry?.folder;
    if (
      ["branches", "selectBranch", "projectFiles", "agent", "openAtlas"].includes(action) &&
      (!project || input.project !== project)
    )
      throw new Error("Select an available project first.");
    if (action === "openAtlas") return open_atlas(project);
    if (action === "projectFiles") return project_files(project);
    if (project === home_folder && (action === "branches" || action === "selectBranch"))
      throw new Error("Home does not support branch switching.");
    if (action === "branches") {
      if (input.remote) return remote_branches(project);
      const trees = await worktrees(entry.folder);
      for (const tree of trees) {
        const data = await experiment_info(entry.folder, tree);
        if (data) tree.experiment = { name: data.name, source: data.source };
      }
      return {
        branch: await current_branch(project),
        primary_branch: trees.find((tree) => tree.primary)?.branch,
        branches: await local_branches(project),
        worktrees: trees.filter((tree) => !tree.primary && tree.branch),
      };
    }
    if (changing) {
      switching_project = true;
      try {
        if (action === "selectBranch") {
          if (sessions.restoring()) throw new Error("Wait for pending sessions to restart.");
          if (input.choice.action === "experiment") {
            const request = input.choice.request;
            if (active_atlas && !["review", "start"].includes(request.action))
              throw new Error("Save your edits and close Atlas first.");
            const result = await experiment(project, entry.folder, request, gateway.runs);
            if (request.action === "review") return result;
            return await select_project(entry.folder, result.selected);
          }
          let warning = "";
          const selected = await select_branch(
            project,
            input.choice,
            entry.folder,
            (message) => {
              warning = message;
            },
            gateway.runs
          );
          return { ...(await select_project(entry.folder, selected)), warning };
        }
        if (action === "selectProject") {
          if (!projects?.some((item) => item.folder === input)) throw new Error("Unknown project.");
          return await select_project(input);
        }
        projects ??= await load_projects();
        const result = await dialog.showOpenDialog(BrowserWindow.fromWebContents(event.sender), {
          properties: ["openDirectory"],
        });
        if (result.canceled) return null;
        return await select_project(result.filePaths[0]);
      } finally {
        switching_project = false;
      }
    }
    if (action === "answerTask") return sessions.answer(event.sender, input);
    if (action === "pendingSessions") return sessions.pending();
    if (action === "savedSession") {
      if (!sessions.records.get(input)?.data.completed) return;
      event.sender.session.flushStorageData();
      return sessions.finish(event.sender, input);
    }
    if (action === "build") {
      const id = input.run_id;
      if (typeof id !== "string" || !id) throw new Error("Missing session ID.");
      input.run_id = `${event.sender.id}:${id}`;
      const cancel = () => gateway.runs.get(input.run_id)?.controller.abort();
      event.sender.once("destroyed", cancel);
      event.sender.once("did-start-navigation", cancel);
      try {
        return await gateway.invoke(
          action,
          input,
          (progress) => {
            if (!event.sender.isDestroyed())
              event.sender.send("hush:activity", { ...progress, id });
          },
          project
        );
      } finally {
        event.sender.off("destroyed", cancel);
        event.sender.off("did-start-navigation", cancel);
      }
    }
    if (action === "stop" && input !== undefined) {
      if (sessions.records.has(input)) return sessions.stop(event.sender, input);
      return gateway.invoke("stop", `${event.sender.id}:${input}`);
    }
    if (["agent", "chat", "resumeSession"].includes(action))
      return sessions.run(event.sender, action, input, projects);
    if (action === "openAttachment")
      return open_attachment(BrowserWindow.fromWebContents(event.sender));
    if (action === "openRouterKeys")
      return shell.openExternal("https://openrouter.ai/settings/keys");
    if (action === "chatgptUsage") return shell.openExternal("https://chatgpt.com/settings/usage");
    if (action === "chatgptLogin")
      return shell.openExternal("https://auth.openai.com/codex/device");
    if (action === "connectAccount")
      return gateway.invoke(action, input, (code) => {
        if (!event.sender.isDestroyed()) event.sender.send("hush:device-code", code);
      });
    return gateway.invoke(action, input);
  });
  void gateway.start();
  app.on("before-quit", (event) => {
    if (quitting) return;
    event.preventDefault();
    // Let the editor resolve unsaved changes before shutting down the gateway.
    if (workbench) {
      if (!quitting_workbench) {
        quitting_workbench = true;
        workbench.close();
      }
      return;
    }
    closing = true;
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

if (process.platform === "win32") app.setAppUserModelId("com.ajadr.hush");

app
  .whenReady()
  .then(async () => {
    if (!smoke) {
      if (!app.requestSingleInstanceLock()) return app.quit();
      if (development && process.send) {
        if (!process.connected) return app.quit();
        process.once("disconnect", () => app.quit());
      }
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
      try {
        await refresh_projects();
      } catch (error) {
        console.error("Unable to load tray projects", error);
      }
      tray = start_tray(
        app_url,
        tray_config,
        sessions.records.size > 0,
        () => {
          const current = projects?.[0];
          const selected = current?.selected || current?.folder;
          return application_menu(gateway, selected === home_folder ? null : selected);
        },
        open_workbench
      );
      if (launch_workbench) await open_workbench();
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
