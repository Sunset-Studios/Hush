import { chmodSync, globSync } from "node:fs";

// node-pty 1.1 publishes its macOS spawn helpers without execute permission.
if (process.platform === "darwin") {
  for (const helper of globSync("node_modules/node-pty/prebuilds/darwin-*/spawn-helper")) {
    chmodSync(helper, 0o755);
  }
}
