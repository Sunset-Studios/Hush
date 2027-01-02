import { particleImage } from "../compiler/portable/palette.mjs";
import { openDisplay, sourceDepth } from "./gateway_display.js";
import { app, BrowserWindow, ipcMain, sharedTexture } from "electron";
import {
  benchmark,
  specialize,
  checkpoints,
  planCount,
  isWalk,
  passGroups,
  checkDevice,
  validate_report,
} from "../compiler/portable/tuning.mjs";
import { capture, restore, expand } from "../compiler/portable/checkpoint.mjs";
import { open, writeFile, rename, unlink } from "node:fs/promises";
import { createHash, randomUUID } from "node:crypto";
import { constants, existsSync, closeSync, readFileSync } from "node:fs";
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
import { planStore } from "../compiler/portable/plan-store.mjs";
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

function previewTimer() {
  if (process.platform !== "darwin") return;
  const file = path.join(root, app.isPackaged ? "" : "out", "metal_preview.node");
  if (!existsSync(file)) return;
  try {
    return createRequire(import.meta.url)(file).waitFrame;
  } catch (error) {
    console.warn("Native frame timer unavailable", error.message);
  }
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
  const depth =
    native.openPanel && plan.radius && process.env.HUSHC_NATIVE_PRESENT !== "0"
      ? sourceDepth(plan.width, plan.height)
      : 3;
  const slots = Array.from({ length: depth }, (_, index) => ({ index }));
  const queued = [];
  return {
    name,
    depth,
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
          s.ioSurface = native.receive(channel, pid, s.index, plan.width, plan.height, depth);
    },
    discard() {
      queued.pop();
    },
    async present(frame, display, started) {
      const slot = queued.shift();
      if (!slot?.ioSurface) throw Error("Missing Vulkan surface");

      const { width, height } = plan;
      const { promise, resolve } = Promise.withResolvers();
      slot.release = promise;
      slot.busy = true;
      if (display) {
        const nativeFrame = await display.submit(
          slot.ioSurface,
          false,
          () => {
            slot.busy = false;
            resolve();
          },
          started
        );
        return { nativeFrame, displaySample: display.health(nativeFrame) };
      }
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
  const header = Buffer.from(
      JSON.stringify({
        ...plan,
        channel: pool?.name,
        surface_count: pool?.depth,
        shared: fd !== null,
      })
    ),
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
    get capabilities() {
      const match = /^dispatch (\d+) (\d+) (\d+)$/m.exec(log);
      if (!match) throw Error("Vulkan dispatch limits unavailable");
      return { minLanes: +match[1], maxLanes: +match[2], maxThreads: +match[3] };
    },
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
    async rebase(tick, raw) {
      if (raw.length !== plan.count * 16 + plan.extra) throw Error("Incompatible Vulkan state");
      const stamp = Buffer.alloc(4);
      stamp.writeUInt32LE(tick);
      await this.frame(false, Buffer.concat([stamp, raw]), 9);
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
        // 8 and 9 are reserved for reversible trials and rebasing.
        command = frame ? (index < 3 ? 5 + index : 10 + index - 3) : 8;
      }
      const bytes = frame
        ? rgba
        : direct || command === 9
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
// Only the bundled module reaches workers. Project files supply numeric
// registers, never executable WebAssembly.
let gravityWasm;
function init(owner) {
  const { plan } = owner.program;
  if (owner.backend === "webgpu" && plan.passProgram?.some((b) => b[0]?.[0] === 9)) {
    gravityWasm ??= readFileSync(new URL("../compiler/portable/gravity.wasm", import.meta.url));
    return { backend: owner.backend, ...owner.program, plan: { ...plan, gravityWasm } };
  }
  return owner.backend === "webgpu"
    ? { backend: owner.backend, ...owner.program }
    : { backend: owner.backend, plan: owner.program.plan };
}
async function migrate(owner, op, payload, frame) {
  const { project, backend } = owner;
  const file = path.join(project, ".hush", "particles.snapshot");
  const digest = (bytes, tick, probe) => {
    const pending = owner.pending;
    if (!pending?.tuning) throw Error("No pending benchmark");
    if (owner.closed) throw Error("Preview closed during benchmark");
    const plan = pending.program.plan;
    const total = planCount(plan);
    if (probe) {
      const { index, group, ms } = probe;
      if (pending.checked || tick !== plan.tick + 1 || !Number.isFinite(ms) || ms <= 0)
        throw Error("Invalid walk probe");
      const hash = createHash("sha256")
        .update(capture(plan, pending.schema, tick, bytes))
        .digest("hex");
      if (index === 0 && !pending.control) {
        pending.control = { hash, ms };
        return {};
      }
      const ids = passGroups(plan.passProgram);
      if (
        !pending.control ||
        !isWalk(plan.passProgram, group) ||
        index !== total - ids.length + ids.indexOf(group) ||
        pending.rejected.has(index)
      )
        throw Error("Unexpected walk probe");
      const rejected =
        hash !== pending.control.hash
          ? "checkpoint"
          : ms > Math.max(1000 / 60, 4 * pending.control.ms)
            ? "frame budget"
            : null;
      if (rejected) pending.rejected.set(index, rejected);
      return { rejected };
    }
    const count = total - pending.rejected.size;
    const round = Math.floor(pending.checked / count);
    if (tick !== pending.program.plan.tick + checkpoints[round])
      throw Error("Unexpected replay tick");
    const saved = capture(pending.program.plan, pending.schema, tick, bytes);
    if (pending.checked % count === 0) restore(pending.graphics, pending.schema, saved);
    const hash = createHash("sha256").update(saved).digest("hex");
    if (pending.checked % count === 0) pending.reference = hash;
    if (pending.reference !== hash)
      throw Error(
        `GPU plan changed checkpoint state at tick ${tick}, candidate ${pending.checked % count}`
      );
    pending.checked++;
    return hash;
  };
  if (op === "digest") return digest(payload.bytes, payload.tick, payload.probe);
  if (op === "race") {
    const next = owner.pending;
    if (!next?.tuning || backend !== "vulkan" || next.report)
      throw Error("No pending Vulkan replay");
    next.report = await benchmark(
      next.program,
      owner.program.plan.group ?? 128,
      vulkan,
      digest,
      () => owner.closed || next.cancelled,
      next.background ? () => owner.lastLive : null,
      false,
      owner.display?.lastDisplay
    );
    if (next.report.adapter !== owner.device.adapter) throw Error("Vulkan device changed");
    return next.report;
  }
  if (op === "select") {
    const next = owner.pending;
    if (!next?.tuning) throw Error("No pending benchmark");
    const report = backend === "vulkan" ? next.report : payload;
    if (
      next.checked !== (planCount(next.program.plan) - next.rejected.size) * checkpoints.length ||
      report?.results?.some((r, i) => r.rejected !== next.rejected.get(i)) ||
      !report?.winner ||
      report.adapter !== payload.adapter
    )
      throw Error("Invalid GPU plan decision");
    validate_report(
      report,
      owner.program.plan.group ?? 128,
      false,
      next.program.plan.traversals,
      next.program.plan.cpuDisks,
      next.program.plan.passProgram
    );
    next.report = report;
    next.program = specialize(next.program, report.winner);
    if (backend === "vulkan") {
      next.device = await vulkan(next.program);
      if (next.background) {
        if (!!next.device.pool !== !!owner.device.pool)
          throw Error("Vulkan presentation transport changed");
        const warm = await next.device.frame(false, null, 4);
        next.device.pool?.discard();
        if (warm.readBigUInt64LE(8)) throw Error("Plan needs capacity growth");
      }
    }
    if (owner.closed) {
      next.device?.close();
      throw Error("Preview closed");
    }
    return init(next);
  }
  if (op === "rebase") {
    const next = owner.pending;
    if (!next?.background || !next.report?.winner || next.rebased) throw Error("Missing live plan");
    const { tick } = payload,
      plan = owner.program.plan,
      target = next.program.plan;
    if (
      !Number.isSafeInteger(tick) ||
      tick < target.tick ||
      tick > 0xffffffff ||
      plan.extra !== target.extra ||
      JSON.stringify(plan.layout) !== JSON.stringify(target.layout)
    )
      throw Error("Live GPU layout changed");
    const raw = owner.device ? await owner.device.checkpoint() : payload.bytes;
    next.bytes = capture(plan, owner.schema, tick, raw, next.reverting);
    target.seconds = (plan.seconds ?? 0) + (tick - (plan.tick ?? 0)) / 60;
    target.tick = tick;
    if (next.device) await next.device.rebase(tick, raw);
    next.rebased = true;
    return { tick, seconds: target.seconds };
  }
  if (op === "abort") {
    owner.pending?.device?.close();
    owner.pending = null;
    return;
  }
  if (op === "commit") {
    const candidate = owner.pending;
    if (candidate?.tuning || candidate?.resuming) {
      if (
        (candidate.background && !candidate.rebased) ||
        candidate.cancelled ||
        !candidate.program.plan.group ||
        (candidate.tuning &&
          candidate.checked !==
            (planCount(candidate.program.plan) - candidate.rejected.size) * checkpoints.length)
      )
        throw Error("Unverified plan");
      const raw = candidate.device ? await candidate.device.checkpoint() : payload.bytes;
      const restored = capture(
        candidate.program.plan,
        candidate.schema,
        candidate.program.plan.tick,
        raw,
        candidate.reverting && candidate.background
      );
      if (!restored.equals(candidate.bytes)) throw Error("Plan trial changed the live checkpoint");
    }
    if (!candidate?.program) throw Error("No candidate");
    if (owner.display && backend === "vulkan" && !candidate.device?.pool)
      throw Error("Native Vulkan presentation requires an IOSurface");
    // A paced switch presents the validated trial surface at the normal
    // deadline. Keep it queued until the renderer requests presentation.
    if (candidate.device?.pool && !(candidate.background && payload?.defer))
      await candidate.device.pool.present(frame, owner.display);
    const current = owner.program.plan.group ?? 128;
    owner.standby =
      backend === "webgpu" &&
      (candidate.tuning || candidate.resuming) &&
      !candidate.reverting &&
      candidate.report.results[0].group === current
        ? { ...owner.program, plan: { ...owner.program.plan, group: current } }
        : null;
    owner.device?.close();
    Object.assign(owner, {
      decision:
        candidate.tuning || candidate.resuming
          ? candidate.reverting || candidate.report.reverted
            ? null
            : candidate.report
          : candidate.store.key === owner.store.key
            ? owner.decision
            : null,
      store: candidate.store,
      device: candidate.device,
      program: candidate.program,
      graphics: candidate.graphics,
      schema: candidate.schema,
      pending: null,
    });
    if (candidate.tuning || candidate.reverting) {
      try {
        await owner.store.save(
          candidate.report,
          candidate.reverting ? candidate.group : current,
          !!candidate.reverting
        );
      } catch (error) {
        console.warn("Could not save GPU plan", error);
        return { persisted: false };
      }
      return { persisted: true };
    }
    return;
  }
  if (op === "trial") {
    const trial = await owner.pending.device.frame(false, null, 4);
    if (owner.pending.report?.workload)
      checkDevice(owner.pending.report.workload, owner.pending.device.capabilities);
    if (owner.pending.report && owner.pending.device.adapter !== owner.pending.report.adapter)
      throw Error("Vulkan device changed");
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
    if (op === "revertPlan" && payload.reuse) {
      const report = owner.decision;
      if (
        backend !== "webgpu" ||
        !payload.background ||
        !owner.standby ||
        !report ||
        report.winner !== plan.group ||
        report.adapter !== payload.adapter ||
        owner.standby.plan.group !== report.results[0].group
      )
        throw Error("Stale GPU rollback");
      // No state from the old device is trusted. Commit requires a
      // fresh rebase, a reversible trial and a matching checkpoint.
      owner.pending = {
        backend,
        graphics,
        schema,
        store: owner.store,
        program: owner.standby,
        group: owner.standby.plan.group,
        report,
        reverting: true,
        resuming: true,
        background: true,
      };
      return;
    }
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
      bytes = capture(
        plan,
        schema,
        payload.tick,
        raw,
        backend === "webgpu" && op === "revertPlan" && payload.background
      );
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
    const store =
      op === "reload"
        ? planStore(project, backend, graphics, schema, lower(graphics).plan.shader)
        : owner.store;
    owner.pending = { backend, graphics, schema, bytes, sizes: new Map(), store };
    if (op === "revertPlan") {
      const report = owner.decision;
      if (
        !report ||
        report.winner !== plan.group ||
        report.adapter !== (owner.device?.adapter ?? payload.adapter)
      )
        throw Error("Stale GPU regression");
      Object.assign(owner.pending, {
        resuming: true,
        reverting: true,
        background: backend === "webgpu" && !!payload.background,
        report,
        group: report.results[0].group,
      });
    }
    if (op === "resumePlan") {
      const report = owner.saved;
      owner.saved = null;
      if (
        !report ||
        payload.tick !== 0 ||
        (owner.device?.adapter ?? payload.adapter) !== report.adapter
      )
        throw Error("Saved GPU adapter changed");
      Object.assign(owner.pending, { resuming: true, report, group: report.winner });
    }
  }
  const next = owner.pending;
  if (op === "grow" || op === "retry")
    expand(next.program?.plan ?? owner.program.plan, payload.requests, next.sizes);
  next.device?.close();
  next.device = null;
  next.program = restore(next.graphics, next.schema, next.bytes, next.sizes);
  if (op === "tune") {
    next.tuning = true;
    next.checked = 0;
    next.rejected = new Map();
    next.control = null;
    next.background = !!payload.background;
    return init(next);
  }
  if (!next.group && next.store.key === owner.store.key) next.group = owner.program.plan.group;
  if (next.group) next.program = specialize(next.program, next.group);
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
  if (op === "cancel" && owner.pending?.tuning) {
    owner.pending.cancelled = true;
    return;
  }
  if (op === "init")
    return {
      ...init(owner),
      nativeTimer: !!owner.timer,
      nativeDisplay: !!owner.display,
      pacedUploads: !!owner.display?.pacedUploads,
      savedAdapter: owner.saved?.adapter,
      savedProfile: owner.saved?.workload,
      previousGroup: owner.saved?.results?.[0]?.group,
      previousMs: owner.saved && !owner.saved.reverted ? owner.saved.results[0].meanMs : null,
    };
  if (op === "wait" && owner.timer) {
    if (owner.waiting || !Number.isFinite(payload)) throw Error("Invalid presentation deadline");
    const ms = payload - performance.timeOrigin - performance.now();
    if (ms <= 0) return;
    owner.waiting = true;
    try {
      await owner.timer(Math.min(ms, 50));
    } finally {
      owner.waiting = false;
    }
    return;
  }
  if (op === "pixels" && owner.display && owner.backend === "webgpu") {
    let bytes = payload?.bytes ?? payload;
    if (!(bytes instanceof Uint8Array) || owner.uploading) throw Error("Invalid WebGPU upload");
    owner.uploading = true;
    try {
      const display = owner.display;
      const { plan } = owner.program;
      if (plan.radius && !plan.additive) {
        if (owner.palette?.graphics !== owner.graphics) {
          const { clear, draws } = owner.graphics;
          owner.palette = {
            graphics: owner.graphics,
            expand: particleImage(
              plan.width,
              plan.height,
              clear,
              draws[0].Particles.velocity_colors
            ),
          };
        }
        bytes = owner.palette.expand(bytes);
      }
      const nativeFrame = await display.submit(
        Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        true,
        undefined,
        payload.started
      );
      return {
        nativeFrame,
        displaySample: display.health(nativeFrame),
        deadline: display.uploadDeadline(),
      };
    } finally {
      owner.uploading = false;
    }
  }
  if (op === "present" && owner.device?.pool)
    return owner.device.pool.present(event.senderFrame, owner.display, payload);
  if (
    owner.program.plan.radius &&
    [
      "resumePlan",
      "revertPlan",
      "tune",
      "race",
      "rebase",
      "digest",
      "select",
      "save",
      "restore",
      "reload",
      "grow",
      "retry",
      "commit",
      "trial",
      "abort",
    ].includes(op)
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
    if (op === "frame") owner.lastLive = performance.now();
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
    // Vulkan already crosses the main process for presentation. Keep
    // WebGPU on the renderer clock to avoid an extra round trip.
    timer: backend === "vulkan" ? previewTimer() : undefined,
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
  if (program.plan.radius && owner.schema) {
    owner.store = planStore(project, backend, graphics, owner.schema, program.plan.shader);
    owner.saved = await owner.store.load();
  }
  if (
    program.plan.radius &&
    (device?.pool || backend === "webgpu") &&
    (!verify || process.env.HUSHC_NATIVE_PRESENT === "1")
  )
    owner.display = openDisplay(panel, program.plan.width, program.plan.height);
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
