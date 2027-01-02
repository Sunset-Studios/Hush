import { BrowserWindow, ipcMain } from "electron";
import path from "node:path";
import { presenter } from "./gateway_display.js";
import { create_metal_presenter } from "./gateway_metal.js";
import { compiler_command, run_compiler, observeMetal } from "./gateway_compiler.js";

const panels = new Map();
const callers = new Map();

ipcMain.handle("hush:preview", async (event, text, display) => {
  const owner = callers.get(event.sender);
  if (!owner || !event.senderFrame || event.senderFrame !== event.sender.mainFrame)
    throw new Error("Invalid preview caller");
  if (owner.closing) return null;
  const { gateway, project, panel } = owner;
  if (text === "close") return panel.close();
  if (text === "minimize") return panel.minimize();
  if (text === "maximize") {
    if (panel.isMaximized()) return panel.unmaximize();
    return panel.maximize();
  }
  if (typeof text !== "string" || text.length > 128) throw new Error("Invalid command");
  if (text === "fallback") {
    owner.present = null;
    text = "frame";
  }
  const session = gateway.compiler_sessions.get(project);
  if (text === "auto-on" || text === "auto-off") {
    if (!session || session.closing) throw Error("No live session");
    session.adaptive = text === "auto-on";
    session.gpuGeneration = (session.gpuGeneration ?? 0) + 1;
    session.gpuProfile = null;
    return session.adaptive;
  }
  if (text.startsWith("event ")) {
    const event = /^event (down|move|up|keydown|keyup) (\d{1,4}) (\d{1,4}) (\d{1,3})$/.exec(text);
    if (!event || +event[2] >= 4096 || +event[3] >= 4096 || +event[4] >= 256)
      throw new Error("Invalid preview event");
    if (!session || session.closing) return; // A final pointer event raced with Stop.
    await session.request(["event", ...event.slice(1)], gateway.controller.signal);
    return;
  }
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
  if (!session || !owner.present || text === "stop") presenter(panel)?.close();
  if (text === "frame" && !session) return null;
  if (command[0] === "rollback" && !gateway.compiler_sessions.has(project))
    throw new Error("Resume the session before rolling back.");
  // Lease a per-panel buffer until Metal has finished reading it.
  const started = performance.timeOrigin + performance.now();
  const staging = text === "frame" ? owner.staging : null;
  if (staging) owner.staging = null;
  let result =
    text === "frame"
      ? await session.request(
          [owner.present ? "graphics" : "surface"],
          gateway.controller.signal,
          staging,
          owner.present
            ? async (data, fd) => {
                if (!owner.present || owner.closing) return { fallback: true };
                try {
                  owner.transfer = owner.present(event.senderFrame, data, fd, display, started);
                  const stats = await owner.transfer;
                  const { draws, ...meta } = data;
                  owner.staging = draws;
                  return { ...meta, ...stats, metal: true, sharedVertices: true };
                } catch (error) {
                  console.warn("Switching to CPU preview", error);
                  owner.present = null;
                  return { fallback: true };
                }
              }
            : null
        )
      : await run_compiler(
          command,
          project,
          null,
          null,
          gateway.controller.signal,
          gateway.compiler_sessions,
          gateway.compiler_daemon
        );
  if (owner.closing) return null;
  // A fallback request can disable Metal while this frame waits for the
  // worker. Discard the stale commands and ask for pixels on the same session.
  if (result?.fallback || (result?.draws && !owner.present))
    result = await session.request(["surface"], gateway.controller.signal);
  if (owner.closing) return null;
  if (result?.draws) {
    try {
      owner.transfer = owner.present(event.senderFrame, result, -1, display, started);
      const stats = await owner.transfer;
      const { draws, ...meta } = result;
      if (result.particles) owner.staging = draws;
      result = { ...meta, ...stats, metal: true };
    } catch (error) {
      if (owner.closing) return null;
      console.warn("Switching to CPU preview", error);
      owner.present = null;
      result = await session.request(["surface"], gateway.controller.signal);
    }
  }
  if (text === "frame" && !result?.nativeFrame) presenter(panel)?.close();
  if (result?.metal) result.automatic = session.adaptive ?? !!session.gpuProfile?.monitor;
  if (result?.metal)
    void observeMetal(gateway, project, session, result).catch((error) => {
      session.performance = "Adaptive GPU check stopped. " + error.message;
    });
  if (!result || result.rgba || result.metal) return result;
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
    if (existing.isMinimized()) existing.restore();
    existing.show();
    existing.focus();
    return;
  }
  const panel = new BrowserWindow({
    title: "Hush Preview · " + path.basename(project),
    width: 820,
    height: 630,
    minWidth: 610,
    minHeight: 480,
    show: false,
    backgroundColor: "#10171f",
    frame: false,
    webPreferences: {
      preload: path.join(import.meta.dirname, "gateway_preview.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  if (process.platform !== "darwin") panel.removeMenu();
  const contents = panel.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (event) => event.preventDefault());
  panels.set(project, panel);
  const owner = { gateway, project, panel };
  callers.set(contents, owner);
  contents.ipc.once("hush:metal-ready", (event) => {
    if (event.senderFrame === contents.mainFrame) owner.present = create_metal_presenter(panel);
  });
  // Stop issuing frames before releasing Chromium's last VideoFrame.
  panel.on("close", (event) => {
    if (!owner.transfer) return;
    event.preventDefault();
    if (owner.closing) return;
    owner.closing = true;
    const drain = async () => {
      await owner.transfer.catch(() => {});
      if (!contents.isDestroyed())
        await contents.executeJavaScript('document.querySelector("canvas").width = 0; void 0');
      await owner.present?.drain();
    };
    Promise.race([drain(), new Promise((resolve) => setTimeout(resolve, 500))])
      .catch(() => {})
      .finally(() => {
        if (!panel.isDestroyed()) panel.destroy();
      });
  });
  const close = () => panel.close();
  gateway.controller.signal.addEventListener("abort", close, { once: true });
  panel.once("closed", () => {
    gateway.controller.signal.removeEventListener("abort", close);
    panels.delete(project);
    callers.delete(contents);
  });
  try {
    await panel.loadFile(path.join(import.meta.dirname, "gateway_preview.html"), {
      query: { project: path.basename(project) },
    });
    panel.show();
  } catch (error) {
    if (!panel.isDestroyed()) panel.destroy();
    throw error;
  }
}
