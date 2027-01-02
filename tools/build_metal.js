// Node-API is ABI stable across Node and Electron. Build only for macOS.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, renameSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "darwin") {
  const cwd = fileURLToPath(new URL("../", import.meta.url));
  const include = path.resolve(path.dirname(process.execPath), "../include/node");
  const output = "out/metal_preview.node";
  mkdirSync(path.join(cwd, "out"), { recursive: true });
  if (!existsSync(path.join(include, "node_api.h")))
    throw new Error("Install Node.js with Node-API headers to build the Metal preview.");
  const temporary = output + "." + process.pid;
  execFileSync(
    "xcrun",
    [
      "clang++",
      "-std=c++17",
      "-O2",
      "-fobjc-arc",
      "-bundle",
      "-undefined",
      "dynamic_lookup",
      "-I",
      include,
      "desktop/metal_preview.mm",
      "-framework",
      "Foundation",
      "-framework",
      "QuartzCore",
      "-framework",
      "AppKit",
      "-framework",
      "Metal",
      "-framework",
      "IOSurface",
      "-o",
      temporary,
    ],
    { cwd, stdio: "inherit" }
  );
  renameSync(path.join(cwd, temporary), path.join(cwd, output));
}
