import { app, BrowserWindow, ipcMain, sharedTexture } from "electron";
import { capture, restore, expand } from "../compiler/portable/checkpoint.mjs";
import { open, writeFile, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, closeSync } from "node:fs";
import { spawn, execFile } from "node:child_process";
import { promisify } from "node:util";
import { homedir } from "node:os";
import {
  open_surface,
  read_surface,
  published_builds,
  compiler_binary,
  run_compiler,
} from "./gateway_compiler.js";
import { createRequire } from "node:module";
import { once } from "node:events";
import path from "node:path";
import { lower } from "../compiler/portable/lower.mjs";

const root = app.isPackaged ? process.resourcesPath : path.resolve(import.meta.dirname, "..");
const target = app.isPackaged
  ? path.join(app.getPath("userData"), "portable")
  : path.join(root, "compiler/target/portable");
const binary = path.join(
  target,
  "debug",
  process.platform === "win32" ? "hushc-vulkan.exe" : "hushc-vulkan"
);
const owners = new Map();
let build;
async function ensure_binary() {
  if (!build)
    build = (async () => {
      const child = spawn(
        "cargo",
        [
          "build",
          "--locked",
          "--manifest-path",
          "compiler/portable/Cargo.toml",
          "--bin",
          "hushc-vulkan",
        ],
        {
          cwd: root,
          env: {
            ...process.env,
            CARGO_TARGET_DIR: target,
            PATH: [
              path.join(process.env.CARGO_HOME || path.join(homedir(), ".cargo"), "bin"),
              process.env.PATH,
              "/opt/homebrew/bin",
              "/usr/local/bin",
            ]
              .filter(Boolean)
              .join(path.delimiter),
          },
          stdio: ["ignore", "ignore", "pipe"],
        }
      );
      let log = "";
      child.stderr.on("data", (b) => (log = (log + b).slice(-3000)));
      if ((await once(child, "exit"))[0] !== 0) throw Error(log);
    })().catch((error) => {
      build = null;
      throw error;
    });
  return build;
}

function surface_pool(plan) {
  if (
    process.platform !== "darwin" ||
    !sharedTexture?.importSharedTexture ||
    process.env.HUSHC_VULKAN_READBACK === "1"
  )
    return null;
  const file = path.join(root, app.isPackaged ? "" : "out", "metal_preview.node");
  if (!existsSync(file)) return null;
  const native = createRequire(import.meta.url)(file);
  if (!native.channel) return null;
  const name = "com.hush.gpu." + randomUUID(),
    channel = native.channel(name);
  const slots = Array.from({ length: 3 }, (_, index) => ({ index }));
  const queued = [];
  return {
    name,
    async acquire() {
      if (queued.length >= 2) throw Error("Vulkan frame queue full");
      if (slots.every((s) => s.busy || queued.includes(s))) {
        let timer;
        try {
          await Promise.race([
            ...slots.filter((s) => s.busy).map((s) => s.release),
            new Promise((_, reject) => {
              timer = setTimeout(() => reject(Error("Vulkan surface release timed out")), 1000);
            }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      }
      const current = slots.find((s) => !s.busy && !queued.includes(s));
      queued.push(current);
      return current.index;
    },
    ready(pid) {
      if (!slots[0].ioSurface)
        for (const s of slots)
          s.ioSurface = native.receive(channel, pid, s.index, plan.width, plan.height);
    },
    discard() {
      queued.pop();
    },
    async present(frame) {
      const slot = queued.shift();
      if (!slot?.ioSurface) throw Error("Missing Vulkan surface");

      const { width, height } = plan;
      const { promise, resolve } = Promise.withResolvers();
      slot.release = promise;
      slot.busy = true;
      const importedSharedTexture = sharedTexture.importSharedTexture({
        textureInfo: {
          pixelFormat: "bgra",
          codedSize: { width, height },
          handle: { ioSurface: slot.ioSurface },
        },
        allReferencesReleased: () => {
          slot.busy = false;
          resolve();
        },
      });
      try {
        await sharedTexture.sendSharedTexture({ frame, importedSharedTexture }, width, height);
      } finally {
        importedSharedTexture.release();
      }
    },
  };
}

export async function vulkan({ plan, initial, heap }) {
  await ensure_binary();
  const env = { ...process.env };
  const icd = "/opt/homebrew/etc/vulkan/icd.d/MoltenVK_icd.json";
  if (process.platform === "darwin" && existsSync(icd)) {
    env.DYLD_LIBRARY_PATH = [env.DYLD_LIBRARY_PATH, "/opt/homebrew/lib"].filter(Boolean).join(":");
    if (!env.VK_DRIVER_FILES && !env.VK_ICD_FILENAMES) env.VK_ICD_FILENAMES = icd;
  }
  // One unlinked transfer slot per macOS worker. The status message
  // fences the write. No subsequent command is accepted during readback.
  let pool;
  try {
    pool = surface_pool(plan);
  } catch (error) {
    console.warn("Vulkan surface bridge unavailable, using RGBA", error);
  }
  const pixels = plan.width * plan.height * 4;
  const fd = !pool && process.platform === "darwin" ? open_surface(pixels) : null;
  const rgba = Buffer.alloc(pool ? 24 : 24 + pixels);
  let child;
  try {
    child = spawn(binary, [], {
      env,
      cwd: root,
      stdio: fd === null ? "pipe" : ["pipe", "pipe", "pipe", fd],
    });
  } catch (error) {
    if (fd !== null) closeSync(fd);
    throw error;
  }
  child.once("close", () => {
    if (fd !== null) closeSync(fd);
  });
  let log = "",
    pending,
    ended = false;
  const stop = (err) => {
    ended = true;
    pending?.reject(err);
    pending = null;
  };
  child.on("error", stop);
  child.stdin.on("error", (err) => {
    if (err.code !== "EPIPE") stop(err);
  });
  child.stderr.on("data", (b) => {
    log = (log + b).slice(-4096);
  });
  child.on("close", (code) => {
    if (code) console.warn(log);
    stop(Error(log || "Vulkan worker exited"));
  });
  child.stdout.on("data", async (chunk) => {
    if (!pending) return;
    const p = pending;
    p.offset += chunk.copy(p.bytes, p.offset);
    if (p.offset === p.expected) {
      if (p.profile) {
        const offset = p.expected - 8;
        profile = { compute: p.bytes.readFloatLE(offset), render: p.bytes.readFloatLE(offset + 4) };
      }
      if (p.shared) {
        try {
          const { bytesRead } = await read_surface(fd, p.bytes, 16, pixels, 0);
          if (bytesRead !== pixels) throw Error("Incomplete Vulkan surface");
        } catch (error) {
          pending = null;
          p.reject(error);
          return;
        }
      }
      pending = null;
      if (p.bytes.readUInt32LE(0) && !p.bytes.readBigUInt64LE(8))
        p.reject(Error("Vulkan compute fault"));
      else
        p.resolve(
          p.profile ? p.bytes.subarray(0, p.shared ? pixels + 16 : p.expected - 8) : p.bytes
        );
    }
  });
  let profile;
  const header = Buffer.from(JSON.stringify({ ...plan, channel: pool?.name, shared: fd !== null })),
    length = Buffer.alloc(4);
  length.writeUInt32LE(header.length);
  child.stdin.write(length);
  child.stdin.write(header);
  child.stdin.write(Buffer.from(initial.buffer, initial.byteOffset, initial.byteLength));
  if (heap) child.stdin.write(Buffer.from(heap.buffer, heap.byteOffset, heap.byteLength));
  return {
    get profile() {
      return profile;
    },
    pool,
    get adapter() {
      return log.trim().split("\n")[0];
    },
    close() {
      ended = true;
      child.stdin.end();
      const timer = setTimeout(() => child.kill(), 2000);
      timer.unref();
      child.once("close", () => clearTimeout(timer));
    },
    async checkpoint() {
      return (await this.frame(false, null, 3)).subarray(16);
    },
    async frame(snapshot, draws, command = snapshot ? 2 : 1) {
      if (ended || pending) throw Error(log || "Vulkan worker unavailable");
      const frame = command === 1;
      const shared = fd !== null && (frame || command === 4);
      const direct = pool && (frame || command === 4);
      if (direct) {
        const index = await pool.acquire();
        command = frame ? 5 + index : 8;
      }
      const bytes = frame
        ? rgba
        : direct
          ? Buffer.alloc(16)
          : Buffer.alloc(
              16 +
                (command === 3 ? plan.count * 16 + plan.extra : snapshot ? plan.count * 16 : pixels)
            );
      const result = await new Promise((resolve, reject) => {
        pending = {
          bytes,
          expected: shared ? (frame ? 24 : 16) : bytes.length,
          offset: 0,
          resolve,
          reject,
          profile: frame,
          shared,
        };
        child.stdin.write(Buffer.from([command]));
        if (draws) child.stdin.write(draws);
      });
      if (direct) {
        pool.ready(child.pid);
        if (result.readBigUInt64LE(8)) pool.discard();
      }
      return result;
    },
  };
}

async function inspect(project, signal) {
  const { stdout } = await promisify(execFile)(
    compiler_binary(),
    ["inspect", project, "--gpu-schema"],
    { signal, timeout: 15000, maxBuffer: 4 * 1024 * 1024 }
  );
  return JSON.parse(stdout);
}
function init(owner) {
  return owner.backend === "webgpu"
    ? { backend: owner.backend, ...owner.program }
    : { backend: owner.backend, plan: owner.program.plan };
}
async function migrate(owner, op, payload, frame) {
  const { project, backend } = owner;
  const file = path.join(project, ".hush", "particles.snapshot");
  if (op === "abort") {
    owner.pending?.device?.close();
    owner.pending = null;
    return;
  }
  if (op === "commit") {
    const candidate = owner.pending;
    if (!candidate?.program) throw Error("No candidate");
    if (candidate.device?.pool) await candidate.device.pool.present(frame);
    owner.device?.close();
    Object.assign(owner, {
      device: candidate.device,
      program: candidate.program,
      graphics: candidate.graphics,
      schema: candidate.schema,
      pending: null,
    });
    return;
  }
  if (op === "trial") {
    const trial = await owner.pending.device.frame(false, null, 4);
    return {
      requests: [trial.readUInt32LE(8), trial.readUInt32LE(12)],
      pixels: owner.pending.device.pool ? null : trial.subarray(16),
    };
  }
  if (op !== "retry") {
    if (owner.pending) throw Error("Reload in progress");
    const { graphics, schema } = op === "reload" ? await inspect(project) : owner;
    const { plan } = owner.program;
    if (
      !schema ||
      schema !== owner.schema ||
      graphics.target.width !== plan.width ||
      graphics.target.height !== plan.height
    )
      throw Error("Incompatible GPU layout");
    let bytes;
    if (op === "restore") {
      const input = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
      );
      try {
        const info = await input.stat();
        if (!info.isFile() || info.size > 160 * 1024 * 1024) throw Error("Invalid snapshot file");
        bytes = await input.readFile();
      } finally {
        await input.close();
      }
    } else {
      const raw = owner.device ? await owner.device.checkpoint() : payload.bytes;
      bytes = capture(plan, schema, payload.tick, raw);
    }
    if (op === "save") {
      restore(graphics, schema, bytes);
      const temp = file + "." + randomUUID();
      try {
        await writeFile(temp, bytes, { flag: "wx", mode: 0o600 });
        await rename(temp, file);
      } finally {
        await unlink(temp).catch(() => {});
      }
      return;
    }
    owner.pending = { backend, graphics, schema, bytes, sizes: new Map() };
  }
  const next = owner.pending;
  if (op === "grow" || op === "retry")
    expand(next.program?.plan ?? owner.program.plan, payload.requests, next.sizes);
  next.device?.close();
  next.device = null;
  next.program = restore(next.graphics, next.schema, next.bytes, next.sizes);
  if (backend === "vulkan") next.device = await vulkan(next.program);
  if (owner.closed) {
    next.device?.close();
    throw Error("Preview closed");
  }
  return init(next);
}
ipcMain.handle("hush:gpu", async (event, op, payload) => {
  const owner = owners.get(event.sender);
  if (!owner || event.senderFrame !== event.sender.mainFrame) throw Error("Invalid GPU window");
  if (op === "init") return init(owner);
  if (op === "present" && owner.device?.pool) return owner.device.pool.present(event.senderFrame);
  if (
    owner.program.plan.radius &&
    ["save", "restore", "reload", "grow", "retry", "commit", "trial", "abort"].includes(op)
  ) {
    if (owner.busy) throw Error("Busy");
    owner.busy = true;
    try {
      return await migrate(owner, op, payload, event.senderFrame);
    } finally {
      owner.busy = false;
    }
  }
  let draws;
  if (owner.program.plan.shapes && ["frame", "snapshot", "draws"].includes(op)) {
    const result = await owner.commands();
    if (!owners.has(event.sender)) return null;
    if (
      !result?.draws ||
      result.compute ||
      result.draws.length > 34 * 24 ||
      result.width !== owner.program.plan.width ||
      result.height !== owner.program.plan.height
    )
      throw Error("Shape stream changed. Reopen preview.");
    draws = Buffer.alloc(34 * 24);
    result.draws.copy(draws);
    if (op === "draws") return draws;
  }
  if (!owner.device || !["frame", "snapshot"].includes(op)) throw Error("Invalid GPU operation");
  try {
    const bytes = await owner.device.frame(op === "snapshot", draws);
    return {
      bytes,
      adapter: owner.device.adapter,
      surface: !!owner.device.pool,
      profile: owner.device.profile,
    };
  } catch (error) {
    if (!owners.has(event.sender)) return null;
    throw error;
  }
});

export async function open_gpu(project, backend, graphics, verify = false, commands, schema) {
  if (!["webgpu", "vulkan"].includes(backend)) throw Error("Invalid backend");
  const program = lower(graphics);
  if (program.plan.shapes && !commands) throw Error("Start a live shape session first.");
  const device = backend === "vulkan" ? await vulkan(program) : null;
  const panel = new BrowserWindow({
    width: 960,
    height: 620,
    backgroundColor: "#090e18",
    title: "Hush · " + path.basename(project) + " · " + backend,
    webPreferences: {
      preload: path.join(import.meta.dirname, "gateway_gpu.cjs"),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  const contents = panel.webContents;
  contents.setWindowOpenHandler(() => ({ action: "deny" }));
  contents.on("will-navigate", (e) => e.preventDefault());
  const owner = {
    backend,
    program,
    device,
    commands,
    project,
    graphics,
    schema:
      schema ??
      (program.plan.radius && verify
        ? createHash("sha256").update(JSON.stringify(graphics)).digest("hex")
        : null),
  };
  owners.set(contents, owner);
  const notify = (folder) => {
    if (folder === project && !contents.isDestroyed()) contents.send("hush:gpu-build");
  };
  if (program.plan.radius && !verify) published_builds.on("build", notify);
  panel.once("closed", () => {
    published_builds.off("build", notify);
    owners.delete(contents);
    owner.closed = true;
    owner.device?.close();
    owner.pending?.device?.close();
  });
  try {
    await panel.loadFile(path.join(import.meta.dirname, "gateway_gpu.html"), {
      query: { verify: verify ? "1" : "0" },
    });
    return panel;
  } catch (error) {
    panel.destroy();
    throw error;
  }
}

export async function preview_gpu(gateway, folder, backend, verify = false) {
  await gateway.compiler_daemon?.ensureInstalled?.();
  const { graphics, schema } = await inspect(folder, gateway.controller.signal);
  if (!graphics) throw Error("Build a GPU canvas first.");
  if (
    !graphics.draws.some((d) => d.Particles || d.Dispatch) &&
    !gateway.compiler_sessions.has(folder)
  ) {
    await run_compiler(
      ["live"],
      folder,
      null,
      null,
      gateway.controller.signal,
      gateway.compiler_sessions,
      gateway.compiler_daemon
    );
  }
  const preview = await open_gpu(
    folder,
    backend,
    graphics,
    verify,
    () => gateway.compiler_sessions.get(folder)?.request(["graphics"], gateway.controller.signal),
    schema
  );
  const close = () => preview.close();
  gateway.controller.signal.addEventListener("abort", close, { once: true });
  preview.once("closed", () => gateway.controller.signal.removeEventListener("abort", close));
  return "Opened " + backend + " preview from the built graphics pass.";
}
