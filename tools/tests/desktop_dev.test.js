import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";

// A stand-in Electron starts the next launcher itself, then exits on IPC disconnect.
test(
  "devtop restarts from inside the desktop and switches checkouts",
  { timeout: 15000 },
  async (t) => {
    const home = mkdtempSync(path.resolve(".hush-test-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    for (const name of ["first", "second"]) {
      const root = path.join(home, name);
      mkdirSync(path.join(root, "tools"), { recursive: true });
      mkdirSync(path.join(root, "node_modules/electron"), { recursive: true });
      writeFileSync(
        path.join(root, "node_modules/electron/index.js"),
        "module.exports = process.execPath;"
      );
      copyFileSync(
        new URL("../desktop_dev.js", import.meta.url),
        path.join(root, "tools/desktop_dev.js")
      );
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
      writeFileSync(
        path.join(root, "tools/dev_server.js"),
        `
      import { appendFileSync } from 'node:fs';
      appendFileSync('../events', 'server ${name}\\n');
      process.on('SIGTERM', () => {
        appendFileSync('../events', 'stopped ${name}\\n');
        process.exit();
      });
      setTimeout(() => process.exit(1), 4000);
      process.send({type:'listening'});
    `
      );
      writeFileSync(
        path.join(root, "index.js"),
        `
      import { appendFileSync } from 'node:fs';
      import { spawn } from 'node:child_process';
      appendFileSync('../events', 'desktop ${name} ' + process.argv.at(-1) + '\\n');
      if ('${name}' === 'first') {
        setTimeout(() => process.exit(1), 3000);
        process.on('disconnect', () => setTimeout(() => {
          appendFileSync('../events', 'quit first\\n');
          process.exit();
        }, 50));
        spawn(process.execPath, ['../second/tools/desktop_dev.js', '--new'], {stdio:'inherit'});
      }
    `
      );
    }
    const owner = spawn(process.execPath, ["first/tools/desktop_dev.js", "--old"], {
      cwd: home,
      env: { ...process.env, HOME: home, USERPROFILE: home },
      stdio: "inherit",
      signal: t.signal,
    });
    const [code] = await once(owner, "exit");
    assert.equal(code, 0);
    const events = readFileSync(path.join(home, "events"), "utf8").trim().split("\n");
    const expected = [
      "server first",
      "desktop first --old",
      "quit first",
      "stopped first",
      "server second",
      "desktop second --new",
      "stopped second",
    ];
    assert.deepEqual(
      events,
      process.platform === "win32"
        ? expected.filter((line) => !line.startsWith("stopped"))
        : expected
    );
  }
);
