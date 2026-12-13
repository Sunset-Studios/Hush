import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rename, writeFile, rm } from "node:fs/promises";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { pipeline } from "node:stream/promises";
import path from "node:path";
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

// Pinned antigravity-acp distribution from the Agent Client Protocol registry.
const agy_version = "1.5.29-4984632496750592";
const agy_targets = {
  "darwin-arm64": [
    "darwin-arm/cli_mac_arm64.tar.gz",
    "66fd36a9d337ab7328d1c5fc617724c2bc1e4cd42918c4cb59dcaa8e4c26e664",
  ],
  "darwin-x64": [
    "darwin-x64/cli_mac_x64.tar.gz",
    "3a7daf4897fca675e52cba96a81a94feb8f62d78812b22c27d80621f3acecf5d",
  ],
  "linux-arm64": [
    "linux-arm/cli_linux_arm64.tar.gz",
    "b9669b72775e0fe604ae71389b2b4fd34bf4a0dc8ed4edae7806349a677a6a20",
  ],
  "linux-x64": [
    "linux-x64/cli_linux_x64.tar.gz",
    "617ab53be8c77ad6c496ca9d3d108f569612b82785d639c69c45b0075b263555",
  ],
  "win32-x64": [
    "windows-x64/cli_windows_x64.exe",
    "1e6bc614f11310a6c6e9c6d643d3309f071d7d9f099e7e24c9007f0fea59e88c",
  ],
};

export async function prepare_antigravity(root, signal) {
  if (!agy_targets[platform]) throw new Error(`Unsupported Gemini runtime: ${platform}`);
  const [file, checksum] = agy_targets[platform];
  const destination = path.join(
    root,
    `antigravity-${platform}-${agy_version}${windows ? ".exe" : ""}`
  );
  if (existsSync(destination)) return destination;
  const temp = await mkdtemp(path.join(root, "antigravity-"));
  try {
    const archive = path.join(temp, path.basename(file));
    const response = await fetch(
      `https://storage.googleapis.com/antigravity-public/antigravity-cli/${agy_version}/${file}`,
      { signal }
    );
    if (!response.ok) throw new Error(`Gemini runtime download failed: HTTP ${response.status}`);
    await pipeline(response.body, createWriteStream(archive), { signal });
    const hash = createHash("sha256");
    for await (const chunk of createReadStream(archive, { signal })) hash.update(chunk);
    if (hash.digest("hex") !== checksum) throw new Error("Gemini runtime checksum mismatch.");
    if (!windows) await run("tar", ["-xf", archive, "antigravity"], { cwd: temp, signal });
    await rename(windows ? archive : path.join(temp, "antigravity"), destination);
    return destination;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}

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
