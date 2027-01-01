import { preview_gpu } from "./gateway_gpu.js";
import { BrowserWindow, dialog, shell } from "electron";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { compiler_binary, compiler_command, run_compiler } from "./gateway_compiler.js";

const starters = new Map([
  ["pendulum", ["examples/pendulum", "Physics.md"]],
  ["scores", ["templates", "Project.md"]],
]);
const spec = /^(Project|Canvas|Physics|Goal|Task|Application)\.md$/;
const compile = new Set(["build", "run", "emit", "test", "rebuild", "export"]);

async function describe(folder, explicit = false) {
  if (!path.isAbsolute(folder) || path.resolve(folder) === homedir())
    throw new Error("Choose a dedicated project folder.");
  const entries = await readdir(folder, { withFileTypes: true });
  const files = entries
    .filter((e) => e.isFile() && e.name.endsWith(".md"))
    .map((e) => e.name)
    .sort((a, b) => Number(spec.test(b)) - Number(spec.test(a)) || a.localeCompare(b));
  if (
    !explicit &&
    !files.some((f) => spec.test(f)) &&
    !entries.some((e) => e.name === ".hush" && e.isDirectory())
  )
    return;
  if (!files.length) throw new Error("Choose a folder containing a Markdown specification.");
  const cache = entries.find((e) => e.name === ".hush");
  if (cache && !cache.isDirectory()) throw new Error("Unexpected project cache path.");
  return {
    folder,
    name: path.basename(folder),
    files,
    canvas: files.some((f) => ["Physics.md", "Canvas.md", "Application.md"].includes(f)),
  };
}

export async function create_project(parent, { name, template, kind, brief }) {
  if (
    typeof name !== "string" ||
    !name.trim() ||
    name.length > 90 ||
    /^[.]|[\\/:\x00-\x1f]/.test(name) ||
    name !== name.trim()
  )
    throw new Error("Use a short project name without path separators.");
  let file, text, lock;
  if (starters.has(template)) {
    const [source, filename] = starters.get(template);
    const dir = path.join(import.meta.dirname, "../compiler", source);
    file = filename;
    text = await readFile(path.join(dir, file), "utf8");
    lock = await readFile(path.join(dir, "hushc.lock"));
  } else {
    if (
      template !== "blank" ||
      !["Project", "Canvas", "Goal"].includes(kind) ||
      typeof brief !== "string" ||
      !brief.trim() ||
      Buffer.byteLength(brief) > 65536
    )
      throw new Error("Enter a description up to 64 KiB.");
    file = kind + ".md";
    text = brief;
  }
  const folder = path.join(parent, name);
  try {
    await mkdir(folder);
  } catch (error) {
    if (error.code === "EEXIST")
      throw new Error(
        "A folder with that name already exists. Choose another name or open the folder."
      );
    throw error;
  }
  await writeFile(path.join(folder, file), text, { flag: "wx" });
  if (lock) {
    // The CLI and Hush bridge read plans from different locations.
    await writeFile(path.join(folder, "hushc.lock"), lock, { flag: "wx" });
    await mkdir(path.join(folder, ".hush"));
    await writeFile(path.join(folder, ".hush", "hushc.lock"), lock, { flag: "wx" });
  }
  return folder;
}

async function document_text(folder, name) {
  if (typeof name !== "string" || path.basename(name) !== name || !name.endsWith(".md"))
    throw new Error("Select a project specification.");
  const filename = path.join(folder, name);
  const stat = await lstat(filename);
  if (!stat.isFile() || stat.size > 65536)
    throw new Error("Choose a regular Markdown file up to 64 KiB.");
  return readFile(filename, "utf8");
}

export async function save_document(folder, { file, original, text }) {
  if (typeof text !== "string" || Buffer.byteLength(text) > 65536)
    throw new Error("Specifications are limited to 64 KiB.");
  const target = path.join(folder, file);
  const temp = path.join(folder, ".hushc-" + randomUUID());
  if ((await document_text(folder, file)) !== original)
    throw new Error("File changed on disk. Copy your edits and reload the file.");
  try {
    await writeFile(temp, text, { flag: "wx", mode: (await lstat(target)).mode });
    await rename(temp, target);
  } finally {
    await rm(temp, { force: true });
  }
}

export function create_workbench(host) {
  const panel = new BrowserWindow({
    title: "hushc Workbench",
    width: 1140,
    height: 772,
    minWidth: 900,
    minHeight: 650,
    show: false,
    frame: false,
    backgroundColor: "#101820",
    webPreferences: {
      preload: path.join(import.meta.dirname, "gateway_workbench.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (process.platform !== "darwin") panel.removeMenu();
  const contents = panel.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  contents.on("will-prevent-unload", (event) => {
    if (
      dialog.showMessageBoxSync(panel, {
        message: "Close Workbench and discard unsaved changes?",
        buttons: ["Cancel", "Discard"],
        cancelId: 0,
      }) === 1
    )
      event.preventDefault();
    else host.cancelQuit?.();
  });
  let project, running;
  const allowed = new Set();
  const models = new Set();
  panel.once("closed", () => running?.abort());
  const progress = (text) => {
    if (!contents.isDestroyed()) contents.send("hush:workbench-progress", text);
  };
  contents.ipc.handle("hush:workbench", async (event, action, input) => {
    if (event.sender !== contents || !event.senderFrame || event.senderFrame !== contents.mainFrame)
      throw new Error("Invalid caller.");
    if (action === "close") return panel.close();
    if (action === "minimize") return panel.minimize();
    if (action === "maximize") {
      if (panel.isMaximized()) return panel.unmaximize();
      return panel.maximize();
    }
    const gateway = host.gateway();
    if (action === "library") {
      const paths = await host.folders();
      const list = await Promise.all(
        paths.map((folder) => describe(folder, allowed.has(folder)).catch(() => null))
      );
      const entries = list.filter(Boolean);
      for (const entry of entries) allowed.add(entry.folder);
      return { entries, selected: paths[0], model: host.model };
    }
    if (action === "models") {
      const list = await gateway.invoke("models");
      models.clear();
      for (const { id } of list.data)
        if (!id.startsWith("account/") && (!id.startsWith("free/") || id.endsWith(":free")))
          models.add(id);
      return [...models];
    }
    if (action === "compiler") {
      await gateway.compiler_daemon?.ensureInstalled?.();
      const bin = compiler_binary();
      if (!path.isAbsolute(bin)) return false;
      try {
        return (await promisify(execFile)(bin, ["--help"], { timeout: 5000 })).stdout.includes(
          "  daemon "
        );
      } catch {
        return false;
      }
    }
    if (action === "cancel") {
      running?.abort();
      return;
    }
    if (action === "open" || action === "create" || action === "select") {
      if (running) throw new Error("Finish or cancel the current command first.");
      let folder = input;
      if (action === "select") {
        if (!allowed.has(folder)) throw new Error("Unknown project.");
      } else {
        const create = action === "create";
        const choice = await dialog.showOpenDialog(panel, {
          title: create ? "Choose a parent folder for the new project" : "Open a hushc project",
          buttonLabel: create ? "Create here" : "Open project",
          properties: ["openDirectory", "createDirectory"],
        });
        if (choice.canceled) return null;
        folder = choice.filePaths[0];
        if (create) folder = await create_project(folder, input);
      }
      const next = await describe(folder, true);
      if (action !== "select") await host.register(folder);
      allowed.add(folder);
      project = next;
      return next;
    }
    if (!project || input?.folder !== project.folder) throw new Error("Select a project first.");
    const { folder } = project;
    if (["read", "save"].includes(action) && !project.files.includes(input.file))
      throw new Error("Select an existing specification.");
    if (action === "read") return document_text(folder, input.file);
    if (action === "save") return save_document(folder, input);
    if (action === "atlas") return host.atlas(folder);
    if (action === "reveal") return shell.showItemInFolder(path.join(folder, project.files[0]));
    if (action === "state") {
      const session = gateway.compiler_sessions.get(folder);
      return {
        live: Boolean(session),
        paused: session?.paused,
        label: session?.label,
        performance: session?.performance,
        daemon: gateway.compiler_daemon.pid,
      };
    }
    if (
      action !== "command" ||
      running ||
      typeof input.command !== "string" ||
      input.command.length > 8192
    )
      throw new Error("Invalid or busy command.");
    if (["preview vulkan", "preview webgpu"].includes(input.command)) {
      const backend = input.command.split(" ")[1];
      return preview_gpu(gateway, folder, backend);
    }
    const messages = [{ role: "user", content: "/hushc " + input.command }];
    const command = compiler_command(messages);
    if (!command) throw new Error("Invalid compiler command.");
    const controller = new AbortController();
    running = controller;
    const signal = AbortSignal.any([gateway.controller.signal, controller.signal]);
    const run_id = "workbench-" + randomUUID();
    const activity = (event) => {
      if (event.label) progress(event.label);
    };
    try {
      let result;
      if (compile.has(command[0]) && input.model) {
        if (!models.has(input.model)) throw new Error("Select a connected model.");
        controller.signal.addEventListener(
          "abort",
          () => gateway.runs.get(run_id)?.controller.abort(),
          { once: true }
        );
        result = await gateway.invoke(
          "agent",
          { project: folder, run_id, model: input.model, messages },
          activity,
          folder
        );
      } else {
        const preview = command[0] === "preview";
        const local = preview
          ? [gateway.compiler_sessions.has(folder) ? "status" : "live"]
          : command;
        result = await run_compiler(
          local,
          folder,
          async () => {
            throw new Error("Choose a connected model for new or changed descriptions.");
          },
          activity,
          signal,
          gateway.compiler_sessions,
          gateway.compiler_daemon
        );
        if (preview) await gateway.open_preview(folder);
      }
      return result.choices[0].message.content;
    } finally {
      running = null;
    }
  });
  panel
    .loadFile(path.join(import.meta.dirname, "gateway_workbench.html"))
    .then(() => {
      if (!panel.isDestroyed()) panel.show();
    })
    .catch((error) => {
      if (!panel.isDestroyed()) {
        panel.destroy();
        dialog.showErrorBox("hushc Workbench", error.message);
      }
    });
  return panel;
}
