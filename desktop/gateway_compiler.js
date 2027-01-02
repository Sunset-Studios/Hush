import { AdaptivePlans } from "../compiler/portable/adaptive.mjs";
import { EventEmitter } from "node:events";
export const published_builds = new EventEmitter();
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { homedir, tmpdir } from "node:os";
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  read,
  rmdirSync,
  unlinkSync,
} from "node:fs";
import path from "node:path";
import { createInterface } from "node:readline";

function valid_array(text) {
  if (!text.startsWith("[") || !text.endsWith("]")) return false;
  const body = text.slice(1, -1);
  return (
    !body ||
    body
      .split(",")
      .every(
        (part) =>
          /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(part.trim()) && Number.isFinite(Number(part))
      )
  );
}

export function compiler_command(messages) {
  const last = messages.at(-1);
  if (last?.role !== "user" || typeof last.content !== "string") return null;
  const text = last.content.trim();
  if (!/^\/hushc(?:\s|$)/.test(text)) return null;
  const [, action, ...args] = text.split(/\s+/);
  if (
    action === "export" &&
    args.length === 1 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(args[0])
  )
    return [action, ...args];
  if (
    action === "input" &&
    (args.length === 1 || args.length === 2) &&
    /^[a-z][a-z0-9_]{0,47}$/.test(args[0]) &&
    (args.length === 1 || (/^-?\d+(?:\.\d+)?$/.test(args[1]) && Number.isFinite(Number(args[1]))))
  )
    return [action, ...args];
  if (action === "preview" && args.length === 1 && ["webgpu", "vulkan"].includes(args[0]))
    return [action, ...args];
  if (action === "rollback" && args.length === 1 && /^[a-f0-9]{12,64}$/.test(args[0]))
    return [action, ...args];
  if (
    [
      "gpu-import",
      "gpu-export",
      "history",
      "live",
      "fresh",
      "checkpoint",
      "optimize",
      "optimization",
      "preview",
      "reload",
      "status",
      "pause",
      "stop",
    ].includes(action) &&
    !args.length
  )
    return [action];
  if (
    action === "inspect" &&
    args.length === 1 &&
    ["--graph", "--graphics", "--gpu-schema", "--ir", "--assembly"].includes(args[0])
  )
    return [action, ...args];
  if (action === "inspect" && !args.length) return [action];
  if (
    action === "verify" &&
    (!args.length || (args.length === 1 && /^[a-z][a-z0-9_]{0,47}$/.test(args[0])))
  )
    return [action, ...args];
  if (["build", "test", "emit", "rebuild"].includes(action) && !args.length) return [action];
  if (action === "run" && valid_array(args.join(" "))) return [action, "run", args.join(" ")];
  if (
    action === "run" &&
    args.length >= 2 &&
    /^[a-z][a-z0-9_]*$/.test(args[0]) &&
    ((args.length === 3 && args.slice(1).every((v) => /^-?\d+$/.test(v))) ||
      valid_array(args.slice(1).join(" ")))
  )
    return args[1].startsWith("[") ? [action, args[0], args.slice(1).join(" ")] : [action, ...args];
  throw new Error(
    "Use /hushc build, history, rollback ID, live, preview [webgpu|vulkan], gpu-export, gpu-import, checkpoint, optimize, optimization, fresh, status, pause, input COMMAND [VALUE], reload, stop, export FILE, emit, test, verify [OP], inspect [--graph|--graphics|--gpu-schema|--ir|--assembly], rebuild or run [1,2,3] / run OP LEFT RIGHT / run OP [1,2,3]."
  );
}

function cargo_home() {
  return process.env.CARGO_HOME || path.join(homedir(), ".cargo");
}

export function compiler_binary() {
  return (
    process.env.HUSHC_BIN ||
    path.join(process.env.CARGO_INSTALL_ROOT || cargo_home(), "bin", "hushc")
  );
}

// Only use Hush's own sources, never the currently selected chat project.
export function compiler_installer(root, target, run = promisify(execFile)) {
  let pending;
  return function ensure_installed() {
    if (process.env.HUSHC_BIN || process.platform === "win32") return Promise.resolve();
    if (pending) return pending;
    const env = {
      ...process.env,
      PATH: [
        path.join(cargo_home(), "bin"),
        process.env.PATH,
        "/opt/homebrew/bin",
        "/usr/local/bin",
      ]
        .filter(Boolean)
        .join(path.delimiter),
    };
    if (target) env.CARGO_TARGET_DIR = target;
    pending = run("cargo", ["install", "--locked", "--path", "compiler"], {
      cwd: root,
      env,
      timeout: 600000,
    }).catch((error) => {
      pending = undefined;
      if (error.code === "ENOENT")
        throw new Error(
          "Cargo was not found. Install Rust 1.89+ and a native C toolchain, then retry."
        );
      throw new Error(
        "Could not install hushc. " + (error.stderr || error.message).trim().slice(-600)
      );
    });
    return pending;
  };
}

// Called after the frame lease has been released. The supervisor checks
// both the full artifact id and PID again under the publication lock.
export async function observeMetal(gateway, project, session, frame) {
  if (
    !session ||
    session.closing ||
    !frame.metal ||
    !frame.simulation?.length ||
    frame.paused ||
    gateway.compiler_sessions.get(project) !== session
  )
    return;
  const daemon = gateway.compiler_daemon;
  if (
    session.adaptive === false ||
    !daemon ||
    daemon.optimizing ||
    session.profiling ||
    session.lastGpuTick === frame.tick
  )
    return;
  session.lastGpuTick = frame.tick;
  const signal = gateway.controller.signal;
  const key = frame.id + "-" + session.pid;
  if (session.gpuProfile?.key !== key) {
    session.profiling = true;
    try {
      const result = await session.request(["gpu-profile"], signal);
      const { id, pid, report } = JSON.parse(result.choices[0].message.content);
      if (id.slice(0, 16) !== frame.id || pid !== session.pid) return;
      const baseline = report?.adapter ? report.measurements[0].mean_ns / 1e6 : null;
      const monitor =
        (session.adaptive ?? !!baseline)
          ? new AdaptivePlans(baseline, session.gpuProfile?.monitor?.lastDisplay)
          : null;
      if (monitor && session.cooldownProfile) {
        monitor.cooldown = 1800;
        session.cooldownProfile = false;
      }
      session.gpuProfile = { key, id, pid, monitor };
    } finally {
      session.profiling = false;
    }
    return;
  }
  const { monitor, id, pid } = session.gpuProfile;
  const action = monitor?.observe(
    frame.simulation[1],
    frame.simulation[0] / frame.instances,
    frame.displaySample
  );
  if (!action) return;
  session.gpuTrigger = { ...monitor.trigger, tick: frame.tick };
  session.profiling = true;
  try {
    if (action === "revertPlan") {
      const result = await session.request(["revert-plan", id, pid], signal);
      session.adaptive = true;
      session.cooldownProfile = true;
      session.performance = "Rolled back a GPU regression. " + result.choices[0].message.content;
      gateway.compiler_sessions.changed?.();
    } else {
      await run_compiler(
        ["optimize"],
        project,
        null,
        null,
        signal,
        gateway.compiler_sessions,
        daemon
      );
    }
    return action;
  } finally {
    session.profiling = false;
  }
}

export async function run_compiler(command, project, complete, on_event, signal, sessions, daemon) {
  signal.throwIfAborted();
  await daemon?.ensureInstalled?.();
  signal.throwIfAborted();
  const [action, ...args] = command;
  const bin = compiler_binary();
  if (project === homedir()) throw new Error("Select a dedicated Markdown project first.");
  if (!path.isAbsolute(bin)) throw new Error("HUSHC_BIN must be an absolute path.");
  if (action === "optimize" || action === "optimization") {
    const session = sessions.get(project);
    if (!session) throw new Error("Start the verified application with /hushc live first.");
    if (action === "optimization")
      return response(session.performance || "No optimization requested.");
    if (daemon.optimizing) throw new Error("Another optimization is in progress.");
    const sample = await session.request(["sample"], signal);
    if (daemon.optimizing) throw new Error("Another optimization is in progress.");
    const [parent, pid] = sample.choices[0].message.content.split(" ");
    if (!/^[0-9a-f]{64}$/.test(parent) || !/^\d+$/.test(pid))
      throw new Error("Invalid benchmark baseline");
    session.performance = "Benchmarking " + parent.slice(0, 16) + " in the background.";
    daemon.optimizing = daemon
      .optimize(bin, project, parent, pid, session, sessions)
      .then(
        (text) => {
          session.performance = text;
        },
        (error) => {
          session.performance = "Optimization stopped. " + error.message;
        }
      )
      .finally(() => {
        daemon.optimizing = null;
        sessions.changed?.();
      });
    sessions.changed?.();
    return response(session.performance);
  }
  if (
    ["live", "fresh", "checkpoint", "frame", "status", "pause", "reload", "stop", "input"].includes(
      action
    ) ||
    (action === "rollback" && sessions?.has(project))
  ) {
    let session = sessions.get(project);
    if (action === "live" || action === "fresh") {
      if (session) throw new Error("A live session is already running. Use /hushc status.");
      session = new LiveCompiler(
        bin,
        project,
        action === "fresh",
        () => {
          sessions.delete(project);
          sessions.changed?.();
        },
        () => sessions.changed?.()
      );
      sessions.set(project, session);
    }
    if (!session) throw new Error("Start the verified application with /hushc live first.");
    return session.request(command, signal);
  }
  // Snapshot commands have plain CLI output. Never interpret project data
  // as a model request, even if a cached graph looks like a bridge event.
  const snapshot = [
    "gpu-import",
    "gpu-export",
    "verify",
    "inspect",
    "history",
    "rollback",
  ].includes(action);
  const argv = snapshot ? [action, project] : [action, project, "--bridge"];
  if (snapshot || action === "export") argv.push(...args);
  else if (args.length) argv.push("--", ...args);
  if (!snapshot) {
    const result = await daemon.request(bin, argv, complete, on_event, signal);
    if (["build", "rebuild"].includes(action)) published_builds.emit("build", project);
    return result;
  }
  const child = spawn(bin, argv, {
    cwd: homedir(),
    env: {
      ...process.env,
      PATH: path.join(cargo_home(), "bin") + path.delimiter + process.env.PATH,
    },
    signal,
    windowsHide: true,
  });
  let error;
  let diagnostics = "";
  const finished = new Promise((resolve) => {
    child.on("error", (e) => {
      error = e;
    });
    child.once("close", resolve);
  });
  child.stdin.on("error", (e) => {
    error ??= e;
  });
  child.stderr.setEncoding("utf8").on("data", (data) => {
    diagnostics = (diagnostics + data).slice(-4096);
  });
  const progress = [];
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      signal.throwIfAborted();
      progress.push(line);
    }
    const code = await finished;
    signal.throwIfAborted();
    if (error?.code === "ENOENT")
      throw new Error(
        "Install hushc with cargo install --locked --path compiler from the Hush checkout."
      );
    if (error) throw error;
    if (code !== 0) throw new Error(diagnostics.trim() || "hushc failed");
    if (action === "inspect" && args[0] === "--graph") {
      const graph = JSON.parse(progress.join("\n"));
      progress.length = 0;
      progress.push(
        graph.binary ? "Last verified build" : "Unverified preview",
        `Affected: ${graph.affected.join(", ") || "none"}`,
        `Reused: ${graph.reused.join(", ") || "none"}`
      );
      for (const [old, current] of Object.entries(graph.aliases ?? {})) {
        progress.push(`${old} now maps to ${current}`);
      }
      for (const input of Object.keys(graph.outputs ?? {})) {
        progress.push(`run — preserve exact output bytes for ${input}`);
      }
      for (const [id, properties] of Object.entries(graph.properties ?? {})) {
        for (const [text, rules] of Object.entries(properties)) {
          progress.push(`${id} — ${text} (${JSON.stringify(rules)})`);
        }
      }
      for (const [id, node] of Object.entries(graph.nodes)) {
        const deps = node.dependencies.length ? ` depends on ${node.dependencies.join(", ")}` : "";
        progress.push(`${id} (${node.kind})${deps}`);
      }
    }
    if (action === "history") {
      return response(
        progress
          .map((line) =>
            line.replace(/ (\d{13})$/, (_, stamp) => " " + new Date(Number(stamp)).toISOString())
          )
          .join("\n")
      );
    }
    return response(progress.join("\n"));
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
    await finished;
  }
}

// Hush runs builds sequentially over a private pipe. Live workers and
// read-only queries have their own pipes and remain responsive during inference.
export class CompilerDaemon {
  tail = Promise.resolve();

  get pid() {
    return this.child?.pid;
  }

  request(bin, argv, complete, on_event, signal) {
    // Cancelling a queued turn must not interrupt another project's build.
    signal.throwIfAborted();
    const { promise, resolve, reject } = Promise.withResolvers();
    const cancel = () => reject(signal.reason);
    signal.addEventListener("abort", cancel, { once: true });
    this.tail = this.tail.then(async () => {
      signal.removeEventListener("abort", cancel);
      if (signal.aborted) return;
      try {
        resolve(await this.build(bin, argv, complete, on_event, signal));
      } catch (error) {
        reject(error);
      }
    });
    return promise;
  }

  async optimize(bin, project, parent, pid, session, sessions) {
    // The initiating chat turn can finish while the compiler works. Never
    // route a late result to a replacement supervisor for the same path.
    const signal = new AbortController().signal;
    const request = async (action, key) => {
      const result = await this.request(
        bin,
        [action, project, "--bridge", String(key)],
        null,
        null,
        signal
      );
      return JSON.parse(result.choices[0].message.content);
    };
    const automatic = session.profiling;
    const generation = session.gpuGeneration;
    const cancelled = () => automatic && generation !== session.gpuGeneration;
    const { ticket } = await request("optimize", parent);
    const process = this.child;
    let report;
    do {
      await new Promise((resolve) => setTimeout(resolve, 250));
      if (this.stopped || !process || this.child !== process)
        throw new Error("Compiler daemon exited.");
      report = await request("optimization", ticket);
    } while (report.running);
    if (cancelled()) return "Automatic comparison cancelled.";
    const timings = report.measurements
      .map(
        (item) =>
          item.name +
          " " +
          (item.rejected
            ? "rejected (" + item.rejected + ")"
            : (item.mean_ns / 1000).toFixed(2) + " µs")
      )
      .join(", ");
    if (report.adapter) {
      session.adaptive ??= true;
      if (!session.gpuProfile?.monitor) session.gpuProfile = null;
    }
    if (!report.candidate) return "Retained the current build. " + timings;
    if (sessions.get(project) !== session || session.closing)
      throw new Error("Live session changed.");
    if (report.parent !== parent || !/^([0-9a-f]{64})$/.test(report.candidate))
      throw new Error("Invalid promotion result.");
    const args = [parent, pid, report.candidate];
    if (report.adapter) await session.request(["stage-plan", ...args], signal);
    let result;
    do {
      if (report.adapter) await new Promise((resolve) => setTimeout(resolve, 45));
      if (session.closing || sessions.get(project) !== session)
        throw Error("Live session changed.");
      if (cancelled()) {
        await session.request(["discard-plan"], signal);
        return "Automatic comparison cancelled.";
      }
      result = await session.request(["promote", ...args], signal);
    } while (result.choices[0].message.content === "warming");
    return "Promoted " + report.winner + ". " + timings + ". " + result.choices[0].message.content;
  }

  launch(bin) {
    const child = spawn(bin, ["daemon"], {
      cwd: homedir(),
      env: {
        ...process.env,
        PATH: path.join(cargo_home(), "bin") + path.delimiter + process.env.PATH,
      },
      windowsHide: true,
    });
    this.child = child;
    this.lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    this.diagnostics = "";
    const failed = (error) => {
      if (this.child === child)
        this.diagnostics =
          error.code === "ENOENT"
            ? "Install hushc with cargo install --locked --path compiler from the Hush checkout."
            : error.message;
    };
    child.on("error", failed);
    child.stdin.on("error", failed);
    child.stderr.setEncoding("utf8").on("data", (data) => {
      if (this.child === child) this.diagnostics = (this.diagnostics + data).slice(-4096);
    });
    this.closed = new Promise((resolve) =>
      child.once("close", () => {
        if (this.child === child) this.child = null;
        resolve();
      })
    );
    return child;
  }

  async build(bin, argv, complete, on_event, signal) {
    signal.throwIfAborted();
    if (this.stopped) throw new Error("Compiler daemon stopped");
    const child = this.child ?? this.launch(bin);
    const pipes = [child, ...child.stdio];
    for (const pipe of pipes) pipe.ref();
    const cancel = () => child.kill();
    signal.addEventListener("abort", cancel, { once: true });
    let done = false;
    const progress = [];
    try {
      this.diagnostics = "";
      child.stdin.write(JSON.stringify(argv) + "\n");
      while (true) {
        const { value: line, done: ended } = await this.lines.next();
        signal.throwIfAborted();
        if (ended) {
          await this.closed;
          throw new Error(this.diagnostics.trim() || "hushc daemon exited during a build");
        }
        const event = JSON.parse(line);
        if (event.event === "done") {
          done = true;
          if (event.error !== null) throw new Error(event.error);
          return response(progress.join("\n"));
        }
        if (event.event === "progress") {
          progress.push(event.label.trim());
          on_event?.({ state: "status", label: event.label });
        } else if (event.event === "model") {
          const response = await complete(
            [
              { role: "system", content: event.system },
              {
                role: "user",
                content:
                  typeof event.input === "string" ? event.input : JSON.stringify(event.input),
              },
            ],
            undefined,
            undefined,
            undefined,
            event.json_plan
          );
          const message = response?.choices?.[0]?.message?.content;
          const content = Array.isArray(message)
            ? message
                .filter((part) => part?.type === "text")
                .map((part) => part.text)
                .join("")
            : message;
          if (typeof content !== "string" || !content.trim())
            throw new Error("hushc needs a text model response");
          signal.throwIfAborted();
          child.stdin.write(JSON.stringify(content) + "\n");
        } else throw new Error("Unknown hushc event");
      }
    } finally {
      signal.removeEventListener("abort", cancel);
      if (!done) {
        // A cancelled model turn leaves the protocol mid-request. Do not
        // replay it or let its eventual response reach another project.
        if (!child.killed && child.exitCode === null) child.kill();
        await this.closed;
      } else {
        // CLI harnesses may exit with an idle gateway. EOF ends the daemon.
        for (const pipe of pipes) pipe.unref();
      }
    }
  }

  async stop() {
    this.stopped = true;
    if (this.child) {
      this.child.ref();
      this.child.kill();
      await this.closed;
    }
  }
}

function response(content) {
  return { choices: [{ message: { role: "assistant", content } }] };
}

// Only the gateway and its live process tree inherit this unlinked file.
// POSIX shared mappings and pread see the same pages. A surface reply is
// the worker's release fence. Finish the read before queuing another write.
export function open_surface(size = 4096 * 4096 * 4) {
  const dir = mkdtempSync(path.join(tmpdir(), "hush-surface-"));
  const file = path.join(dir, "rgba");
  let fd;
  try {
    fd = openSync(file, "wx+", 0o600);
    unlinkSync(file);
    ftruncateSync(fd, size);
    return fd;
  } catch (error) {
    if (fd !== undefined) closeSync(fd);
    throw error;
  } finally {
    rmdirSync(dir);
  }
}
export const read_surface = promisify(read);

// A gateway owns one persistent supervisor per project. Only the supervisor
// can choose the executable and commit an artifact to the published paths.
class LiveCompiler {
  constructor(bin, project, fresh, remove, changed) {
    const fd = open_surface();
    try {
      this.child = spawn(bin, ["live", project, ...(fresh ? ["--fresh"] : [])], {
        cwd: homedir(),
        env: {
          ...process.env,
          HUSHC_SURFACE: "rgba8-v1",
          HUSHC_NATIVE_PRESENT:
            process.env.HUSHC_NATIVE_PRESENT ?? (process.platform === "darwin" ? "1" : "0"),
          HUSHC_VERTEX_BUFFER: process.env.HUSHC_VERTEX_BUFFER ?? "shared-v1",
        },
        stdio: ["pipe", "pipe", "pipe", fd],
        windowsHide: true,
      });
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    this.surface = fd;
    const child = this.child;
    let diagnostics = "";
    child.stderr.setEncoding("utf8").on("data", (data) => {
      diagnostics = (diagnostics + data).slice(-4096);
    });
    child.on("error", (error) => {
      diagnostics = error.message;
    });
    child.stdin.on("error", (error) => {
      diagnostics = error.message;
    });
    this.finished = new Promise((resolve) => {
      child.once("close", (code) => {
        this.closing = true;
        closeSync(fd);
        remove();
        this.pending?.reject(new Error(diagnostics.trim() || "Live session ended"));
        resolve(
          code === 0 ? null : new Error(diagnostics.trim() || "Session stopped unexpectedly")
        );
      });
    });
    createInterface({ input: child.stdout }).on("line", (line) => {
      const pending = this.pending;
      if (!pending) return;
      this.pending = null;
      try {
        const value = JSON.parse(line);
        if (typeof value.message !== "string")
          throw new Error(value.error || "Invalid supervisor response");
        const state = value.message.match(
          /^Live artifact ([a-f0-9]+) pid (\d+) tick \d+ paused (true|false)$/
        );
        if (state) {
          const [, artifact, pid, paused] = state;
          const label = (paused === "true" ? "Paused" : "Running") + " · " + artifact;
          if (label !== this.label || pid !== this.pid) {
            this.label = label;
            this.pid = pid;
            this.paused = paused === "true";
            changed();
          }
        }
        pending.resolve(response(value.message));
      } catch (error) {
        pending.reject(error);
      }
    });
  }

  // A panel frame and a chat command can arrive together. Keep the line
  // protocol ordered even after a rejected command.
  request(command, signal, staging, consume) {
    const next = (this.tail ?? Promise.resolve()).then(async () => {
      // Stop may have been queued between the preview checking the session
      // and this request being serviced.
      if (this.closing && ["surface", "graphics", "event"].includes(command[0])) return null;
      const result = await this.exchange(command, signal);
      if (command[0] === "surface" || command[0] === "graphics") {
        const line = result.choices[0].message.content;
        if (line.includes(" frame ")) return result; // Pre-surface archive.
        const match =
          /^([a-f0-9]{16}) (rgba|draw|compute|particles|vertices) (\d+) (\d+) (\d+) (true|false)(?: (\d+))?$/.exec(
            line
          );
        if (!match) throw new Error("Invalid surface descriptor");
        const [, id, format, w, h, tick, paused, count] = match;
        const width = Number(w),
          height = Number(h);
        if (!(width > 0 && width <= 4096 && height > 0 && height <= 4096))
          throw new Error("Invalid surface dimensions");
        const mapped = format === "vertices";
        const particles = mapped || format === "particles";
        if (particles && (command[0] !== "graphics" || !(+count >= 2 && +count <= 250000)))
          throw new Error("Invalid particle count");
        const compute = format === "compute" || particles;
        if (compute && !particles && (command[0] !== "graphics" || !(+count >= 15 && +count <= 90)))
          throw new Error("Invalid GPU program");
        const draw = format === "draw" || compute;
        if (draw && !compute && (command[0] !== "graphics" || !(+count >= 1 && +count <= 34)))
          throw new Error("Invalid graphics command count");
        const length =
          mapped && consume
            ? 48
            : particles
              ? 48 + 16 * Number(count)
              : +count * (compute ? 4 : 24);
        const bytes = draw
          ? staging?.length === length
            ? staging
            : Buffer.alloc(length)
          : new Uint8ClampedArray(width * height * 4);
        if (this.closing) return null;
        const { bytesRead } = await read_surface(this.surface, bytes, 0, bytes.length, 0);
        if (bytesRead !== bytes.length) throw new Error("Incomplete preview surface");
        // Snapshot and diagnostic callers still receive a contiguous stream.
        if (mapped && !consume) {
          const readback = await read_surface(this.surface, bytes, 48, length - 48, 16384);
          if (readback.bytesRead !== length - 48) throw new Error("Incomplete vertex stream");
        }
        const meta = { id, width, height, tick, paused: paused === "true" };
        // Don't let a subsequent request overwrite the GPU mapping mid-draw.
        if (mapped && consume)
          return consume({ ...meta, draws: bytes, compute, particles }, this.surface);
        return draw ? { ...meta, draws: bytes, compute, particles } : { ...meta, rgba: bytes };
      }
      if (
        ["reload", "rollback", "promote", "revert-plan"].includes(command[0]) &&
        !this.closing &&
        result.choices[0].message.content !== "warming"
      )
        await this.exchange(["status"], signal);
      return result;
    });
    this.tail = next.catch(() => {});
    return next;
  }

  async exchange(command, signal) {
    signal.throwIfAborted();
    if (this.pending || this.closing) throw new Error("Another live operation is in progress.");
    if (command[0] === "stop") {
      const failure = await this.stop();
      if (failure) throw failure;
      return response("Live session stopped.");
    }
    const cancel = () => {
      void this.stop();
    };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      const result = await new Promise((resolve, reject) => {
        this.pending = { resolve, reject };
        if (!["live", "fresh"].includes(command[0]))
          this.child.stdin.write(command.join(" ") + "\n");
      });
      signal.throwIfAborted();
      return result;
    } finally {
      signal.removeEventListener("abort", cancel);
    }
  }

  stop() {
    if (!this.closing) {
      this.closing = true;
      this.child.stdin.end("quit\n");
    }
    return this.finished;
  }
}
