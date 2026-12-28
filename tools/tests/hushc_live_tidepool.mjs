// The two PPM digests come from an independent brute-force sphere renderer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const dir = "compiler/examples/tidepool/build";
const quick = "9c6f0b8fb795b302b91a4840f46e2155126230258e9367ec431b536b4fa09792";
const full = "6b227051d43a9143741b57797600fc8746eadd9ba756a3796f772680ac820e4e";

function render(file, input, serial, expected) {
  const start = Date.now();
  const out = spawnSync("./program", ["--out", file, input], {
    cwd: dir,
    env: { HUSHC_TRACE: "1", ...(serial ? { HUSHC_SERIAL: "1" } : {}) },
    encoding: "utf8",
    maxBuffer: 16 << 20,
    timeout: 300000,
  });
  if (out.error) throw out.error;
  assert.equal(out.status, 0, out.stderr.slice(-1000));
  const ms = Date.now() - start;
  const image = readFileSync(dir + "/" + file);
  const digest = createHash("sha256").update(image).digest("hex");
  const calls = (name) =>
    [...out.stderr.matchAll(new RegExp("calls " + name + " (\\d+)", "g"))].reduce(
      (n, m) => n + Number(m[1]),
      0
    );
  const ids = [...out.stderr.matchAll(/worker (\d+) of 8 ThreadId\((\d+)\)/g)];
  const threads = new Set(ids.map((m) => m[2])).size;
  const stats = Object.fromEntries(
    ["tree", "leaf", "camera", "pixel", "path", "hit", "glass", "clay", "metal"].map((n) => [
      n,
      calls(n),
    ])
  );
  console.log("Tidepool", { file, ms, threads, ...stats, digest });
  assert.equal(threads, serial ? 1 : 8);
  assert.equal(stats.tree, 1);
  assert.equal(stats.leaf, 44);
  assert.equal(stats.camera, 16);
  assert.equal(stats.pixel, 640 * 360);
  assert.equal(stats.path, stats.pixel * (input === "[]" ? 96 : 1));
  assert.ok(stats.glass > 0 && stats.metal > 0 && stats.clay > 0);
  assert.equal(digest, expected);
}

render("quick.ppm", "[1]", false, quick);
render("serial.ppm", "[1]", true, quick);
render("tidepool.ppm", "[]", false, full);
