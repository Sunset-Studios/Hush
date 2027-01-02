import { execFileSync, spawn } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { connect, createServer } from "node:net";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import electron from "electron";

const launch = {
  root: fileURLToPath(new URL("../", import.meta.url)),
  electron,
  args: process.argv.slice(2),
};
const smoke = launch.args.includes("--smoke");
const directory = path.join(homedir(), ".hush-dev");
const windows = process.platform === "win32";
const endpoint = windows
  ? `\\\\.\\pipe\\hush-dev-${createHash("sha256").update(directory).digest("hex")}`
  : path.join(directory, "launcher.sock");

// Only accept launch instructions written by this user, never commands from the pipe.
function receive_restart(socket) {
  socket.setTimeout(5000, () => socket.destroy());
  socket.on("error", (error) => console.error("Restart connection failed:", error));
  socket.on("readable", () => {
    const bytes = socket.read(36);
    if (!bytes) return;
    const id = bytes.toString();
    if (stopping || !/^[0-9a-f-]{36}$/.test(id)) return socket.destroy();
    try {
      const file = path.join(directory, id);
      const request = JSON.parse(readFileSync(file, "utf8"));
      rmSync(file);
      pending = request;
      interrupt();
      socket.end("accepted");
    } catch (error) {
      console.error("Invalid restart request:", error);
      socket.destroy();
    }
  });
}

async function request_restart() {
  const id = randomUUID();
  const file = path.join(directory, id);
  writeFileSync(file, JSON.stringify(launch), { mode: 0o600, flag: "wx" });
  const socket = connect(endpoint);
  socket.setTimeout(5000, () => socket.destroy(new Error("Hush restart timed out")));
  try {
    await once(socket, "connect");
    socket.write(id);
    let response = "";
    for await (const chunk of socket) response += chunk;
    if (response !== "accepted") throw new Error("Hush did not accept the restart");
    console.log("Hush restart requested.");
  } finally {
    socket.destroy();
    rmSync(file, { force: true });
  }
}

async function acquire(listener) {
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  try {
    await once(listener.listen(endpoint), "listening");
    return true;
  } catch (error) {
    if (error.code !== "EADDRINUSE") throw error;
  }
  try {
    await request_restart();
    return false;
  } catch (error) {
    if (windows || error.code !== "ECONNREFUSED" || !lstatSync(endpoint).isSocket()) throw error;
    rmSync(endpoint);
    await once(listener.listen(endpoint), "listening");
    return true;
  }
}

function start(command, args, cwd, env) {
  const child = spawn(command, args, { cwd, env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const exited = new Promise((resolve) => {
    child.on("error", (error) => {
      console.error(`Failed to launch ${command}:`, error);
      if (!child.pid) resolve(1);
    });
    child.once("exit", (code) => resolve(code ?? 1));
  });
  return { child, exited };
}

let stopping = false;
let pending = launch;
let interrupt;

// macOS notifications need a signed app identity, even in development.
function development_binary(binary) {
  if (process.platform !== "darwin" || !binary.endsWith("/Electron.app/Contents/MacOS/Electron")) return binary;
  const source = path.resolve(binary, "../../..");
  const bundle = path.join(path.dirname(source), "Hush Dev.app");
  const executable = path.join(bundle, "Contents/MacOS/Electron");
  if (!existsSync(executable)) {
    const temporary = `${bundle}.${randomUUID()}.app`;
    try {
      execFileSync("ditto", [source, temporary]);
      const plist = path.join(temporary, "Contents/Info.plist");
      for (const [key, value] of Object.entries({
        CFBundleIdentifier: "com.ajadr.hush.dev",
        CFBundleName: "Hush Dev",
        CFBundleDisplayName: "Hush Dev",
      })) execFileSync("plutil", ["-replace", key, "-string", value, plist]);
      execFileSync("codesign", ["--force", "--deep", "--sign", "-", temporary]);
      renameSync(temporary, bundle);
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  }
  return executable;
}

async function run({ root, electron, args }) {
  const interrupted = new Promise((resolve) => {
    interrupt = () => resolve(0);
  });
  const server = start(process.execPath, ["tools/dev_server.js"], root, {
    ...process.env,
    PORT: "3000",
  });
  const server_failed = server.exited.then((code) => code || 1);
  let desktop;
  try {
    const ready = new Promise((resolve) => {
      server.child.on("message", (message) => {
        if (message.type === "listening") resolve("ready");
      });
    });
    const result = await Promise.race([ready, server_failed, interrupted]);
    if (result !== "ready") return result;
    const environment = { ...process.env };
    delete environment.ELECTRON_RUN_AS_NODE;
    desktop = start(development_binary(electron), [".", "--development", ...args], root, environment);
    return await Promise.race([desktop.exited, server_failed, interrupted]);
  } finally {
    if (desktop?.child.pid && desktop.child.exitCode === null && !desktop.child.signalCode) {
      if (smoke) desktop.child.kill();
      else if (desktop.child.connected) desktop.child.disconnect();
      const deadline = setTimeout(() => {
        console.error("Hush did not quit within 30 seconds; terminating Electron.");
        desktop.child.kill("SIGKILL");
      }, 30000);
      await desktop.exited;
      clearTimeout(deadline);
    }
    server.child.kill();
    await server.exited;
  }
}

async function supervise() {
  const listener = createServer(receive_restart);
  if (!smoke && !(await acquire(listener))) return;
  function stop() {
    stopping = true;
    pending = null;
    interrupt();
  }
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  try {
    while (pending) {
      const next = pending;
      pending = null;
      process.exitCode = await run(next);
    }
  } finally {
    if (listener.listening) listener.close();
  }
}

await supervise();
