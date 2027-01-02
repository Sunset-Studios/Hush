import { displayWindow } from "../compiler/portable/adaptive.mjs";
import { app, ipcMain } from "electron";
import { createRequire } from "node:module";
import path from "node:path";

const panels = new WeakMap();
const bounds = new WeakMap();
const unavailable = new WeakSet();
ipcMain.on("hush:viewport", (event, rect) => {
  if (
    event.senderFrame !== event.sender.mainFrame ||
    !Array.isArray(rect) ||
    rect.length !== 4 ||
    rect.some((v) => !Number.isFinite(v) || v < 0 || v > 1)
  )
    return;
  bounds.set(event.sender, rect);
  panels.get(event.sender)?.resize(rect);
});

// Bound extra source storage above 1080p. The display itself always has
// two drawables. Source capacity does not set the number of queued frames.
export const sourceDepth = (width, height) => (width * height <= 1920 * 1080 ? 5 : 3);
export function presenter(panel) {
  return panels.get(panel.webContents);
}
export function openDisplay(panel, width, height) {
  if (process.platform !== "darwin" || process.env.HUSHC_NATIVE_PRESENT === "0") return;
  const contents = panel.webContents;
  if (unavailable.has(contents)) return;
  const current = panels.get(contents);
  if (current?.width === width && current.height === height) return current;
  current?.close();
  const file = app.isPackaged
    ? path.join(process.resourcesPath, "metal_preview.node")
    : path.resolve(import.meta.dirname, "../out/metal_preview.node");
  let native, handle;
  try {
    native = createRequire(import.meta.url)(file);
    handle = native.openPanel(panel.getNativeWindowHandle(), width, height);
  } catch (error) {
    if (process.env.HUSHC_NATIVE_PRESENT === "1") throw error;
    unavailable.add(contents);
    console.warn("Native presentation unavailable", error.message);
    return;
  }
  let closed = false,
    serial = 0,
    failure;
  const display = {
    width,
    height,
    get serial() {
      return serial;
    },
    resize(rect) {
      native.panelBounds(handle, ...rect);
    },
    // Keep the producer interval separate from the native queue timestamps.
    // Both ends of this interval use epoch-relative performance clocks.
    producerMs: new Float64Array(16384).fill(NaN),
    async submit(source, upload, release, started, fixedStep = false) {
      // Return credit only after a blit fence. Both the renderer and the
      // native thread may be ahead without ever overwriting a source.
      if (closed || failure) {
        release?.();
        throw failure ?? Error("Closed display");
      }
      let done;
      try {
        done = native.queueFrame(handle, source, upload, fixedStep);
      } catch (error) {
        release?.();
        throw error;
      }
      const id = ++serial;
      const elapsed = performance.timeOrigin + performance.now() - started;
      this.producerMs[id % 16384] = Number.isFinite(elapsed) && elapsed >= 0 ? elapsed : NaN;
      // Native completion includes the blit fence and any adaptive delay
      // before requesting the next frame. Scanout can still overlap work.
      try {
        await done;
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        release?.();
      }
      return id;
    },
    pacedUploads: !!native.uploadDelay,
    uploadDeadline() {
      if (closed) return;
      const remaining = native.uploadDelay?.(handle);
      if (Number.isFinite(remaining)) return performance.timeOrigin + performance.now() + remaining;
    },
    // Sample once per second, never wait for a drawable on the IPC path.
    health(id) {
      if (closed || id < 69 || id % 60 !== 9) return;
      const data = this.stamps();
      this.lastDisplay = displayWindow(
        new Float64Array(data.buffer, data.byteOffset, data.byteLength / 8),
        id
      );
      return this.lastDisplay;
    },
    stamps() {
      return native.readPanel(handle, 1);
    },
    pixels() {
      return native.readPanel(handle, 2);
    },
    close() {
      if (closed) return;
      closed = true;
      panels.delete(contents);
      native.readPanel(handle, 0);
      panel.removeListener("closed", display.close);
    },
  };
  panels.set(contents, display);
  panel.once("closed", display.close);
  if (bounds.has(contents)) display.resize(bounds.get(contents));
  return display;
}
