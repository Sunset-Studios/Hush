import { BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { compiler_command, run_compiler } from "./gateway_compiler.js";

const panels = new Map();
const callers = new Map();

ipcMain.handle("hush:preview", async (event, text) => {
  const owner = callers.get(event.sender);
  if (!owner || !event.senderFrame || event.senderFrame !== event.sender.mainFrame)
    throw new Error("Invalid preview caller");
  const { gateway, project } = owner;
  if (typeof text !== "string" || text.length > 128) throw new Error("Invalid command");
  const command =
    text === "frame" ? ["frame"] : compiler_command([{ role: "user", content: "/hushc " + text }]);
  if (
    ![
      "frame",
      "live",
      "history",
      "pause",
      "checkpoint",
      "input",
      "reload",
      "rollback",
      "stop",
    ].includes(command?.[0])
  )
    throw new Error("Unsupported preview command");
  if (text === "frame" && !gateway.compiler_sessions.has(project)) return null;
  if (command[0] === "rollback" && !gateway.compiler_sessions.has(project))
    throw new Error("Resume the session before rolling back.");
  const result = await run_compiler(
    command,
    project,
    null,
    null,
    gateway.controller.signal,
    gateway.compiler_sessions
  );
  const content = result.choices[0].message.content;
  if (text !== "frame") return content;
  const [id, kind, w, h, tick, paused, hex] = content.split(" ");
  if (kind !== "frame" || hex?.length !== Number(w) * Number(h) * 6)
    throw new Error("Incomplete frame");
  return {
    id,
    width: Number(w),
    height: Number(h),
    tick,
    paused: paused === "true",
    rgb: Buffer.from(hex, "hex"),
  };
});

export async function open_preview(gateway, project) {
  const existing = panels.get(project);
  if (existing) {
    existing.show();
    return;
  }
  const panel = new BrowserWindow({
    title: "Hush Preview · " + path.basename(project),
    width: 820,
    height: 630,
    minWidth: 610,
    minHeight: 480,
    show: false,
    backgroundColor: "#101219",
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(import.meta.dirname, "gateway_preview.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  const contents = panel.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  panels.set(project, panel);
  callers.set(contents, { gateway, project });
  const close = () => panel.destroy();
  gateway.controller.signal.addEventListener("abort", close, { once: true });
  panel.once("closed", () => {
    gateway.controller.signal.removeEventListener("abort", close);
    panels.delete(project);
    callers.delete(contents);
  });
  try {
    await panel.loadFile(path.join(import.meta.dirname, "gateway_preview.html"));
    panel.show();
  } catch (error) {
    if (!panel.isDestroyed()) panel.destroy();
    throw error;
  }
}
