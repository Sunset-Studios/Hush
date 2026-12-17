import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, readFile, realpath, writeFile, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

const run = promisify(execFile);
const uv_version = "0.13.15";
const targets = {
  "darwin-arm64": [
    "aarch64-apple-darwin",
    "fd5de59c5e2bb987ee79ecfc4176973a0ad0befa8a8833e2dbf09a17678a6c21",
  ],
  "darwin-x64": [
    "x86_64-apple-darwin",
    "75e3ab5a3697d6dcc63c1a164d22e1737b7f3d14f81ee0a139eae6727f95def5",
  ],
  "linux-arm64": [
    "aarch64-unknown-linux-gnu",
    "9c7ffc5ef480251577f6388ef1c09b5d717a61df5b23bdbd03ebf63ee9102767",
  ],
  "linux-x64": [
    "x86_64-unknown-linux-gnu",
    "0bfe1e1319fcf977189b2cae1e39de6525f9412714a580b5c6d209d03e7dceab",
  ],
  "win32-x64": [
    "x86_64-pc-windows-msvc",
    "acd56d3aa1f34368c52f7f5d3230abdf3e17f43247c396c0096821f5219b5c6c",
  ],
};

const windows = process.platform === "win32";
const platform = `${process.platform}-${process.arch}`;
const digest = (data) => createHash("sha256").update(data).digest("hex");

export function postgres_binary(name) {
  const root = path.resolve(import.meta.dirname, "..").replace(/app\.asar$/, "app.asar.unpacked");
  return path.join(
    root,
    "node_modules",
    "@embedded-postgres",
    platform.replace("win32", "windows"),
    "native",
    "bin",
    windows ? `${name}.exe` : name
  );
}

export function postgres_args(data, port) {
  return ["-D", data, "-h", "127.0.0.1", "-p", String(port), "-c", "unix_socket_directories="];
}

// Only reclaim a Hush postmaster reparented to init after its owner exited.
export async function recover_postgres(data, signal) {
  const lock = path.join(data, "postmaster.pid");
  if (windows || !existsSync(lock)) return;
  try {
    const [id, directory, , port] = (await readFile(lock, "utf8")).split("\n");
    const pid = Number(id);
    if (!Number.isSafeInteger(pid) || pid <= 1 || pid > 2147483647) return;
    if (directory !== (await realpath(data)) || !/^\d+$/.test(port)) return;

    const { stdout } = await run("ps", ["-ww", "-p", id, "-o", "ppid=", "-o", "command="], {
      signal,
      timeout: 5000,
    });
    const command = stdout.trim().match(/^1\s+(.+)$/)?.[1];
    const binary = postgres_binary("postgres").split("/node_modules/").at(-1);
    if (!command?.endsWith(`/node_modules/${binary} ${postgres_args(data, port).join(" ")}`))
      return;

    signal.throwIfAborted();
    process.kill(pid, "SIGINT");
    const deadline = Date.now() + 30000;
    while (existsSync(lock)) {
      if (Date.now() >= deadline) throw new Error(`PostgreSQL ${pid} shutdown timed out`);
      await delay(100, null, { signal });
    }
  } catch (error) {
    if (error.code === "ESRCH" || !existsSync(lock)) return;
    if (error.code === 1 && !error.stdout && !error.stderr) return;
    throw error;
  }
}

export async function prepare_runtime(root, signal) {
  if (!targets[platform]) throw new Error(`Unsupported Hush runtime: ${platform}`);
  const requirements = await readFile(new URL("./requirements.txt", import.meta.url));
  const dir = path.join(root, `runtime-${platform}-${digest(requirements).slice(0, 12)}`);
  const bin = path.join(dir, windows ? "Scripts" : "bin");
  const python = path.join(bin, windows ? "python.exe" : "python");
  const ready = path.join(dir, ".generated");
  if (existsSync(ready) && existsSync(python)) return python;

  const [target, checksum] = targets[platform];
  const archive = `uv-${target}.${windows ? "zip" : "tar.gz"}`;
  const response = await fetch(
    `https://github.com/astral-sh/uv/releases/download/${uv_version}/${archive}`,
    {
      signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
    }
  );
  if (!response.ok) throw new Error(`Downloading uv failed: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (digest(bytes) !== checksum) throw new Error("Hush runtime checksum mismatch");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(path.join(root, archive), bytes);
  const options = {
    cwd: root,
    signal,
    windowsHide: true,
    timeout: 600000,
    env: { ...process.env, UV_PYTHON_INSTALL_DIR: path.join(root, "python"), UV_NO_CONFIG: "1" },
  };
  await run(
    "tar",
    ["-xf", archive, ...(windows ? ["uv.exe"] : ["--strip-components", "1", `uv-${target}/uv`])],
    options
  );
  await rm(path.join(root, archive));
  const uv = path.join(root, windows ? "uv.exe" : "uv");
  await run(uv, ["venv", "--clear", "--managed-python", "--python", "3.12", dir], options);
  await writeFile(path.join(dir, "requirements.txt"), requirements);
  await run(
    uv,
    [
      "pip",
      "sync",
      "--only-binary",
      ":all:",
      "--python",
      python,
      path.join(dir, "requirements.txt"),
    ],
    options
  );
  options.env.PATH = `${bin}${path.delimiter}${process.env.PATH}`;
  const lib = windows ? "Lib" : "lib/python3.12";
  const schema = path.join(dir, lib, "site-packages/litellm/proxy/schema.prisma");
  await run(python, ["-m", "prisma", "generate", "--schema", schema], options);
  await writeFile(ready, "");
  return python;
}
