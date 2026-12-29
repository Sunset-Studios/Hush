// Independent acceptance oracle for the published Prism interpretation.
// Project each center onto a unit ray and recover the chord geometrically.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

const add = (a, b) => a.map((v, i) => v + b[i]);
const scale = (a, k) => a.map((v) => v * k);
const dot = (a, b) => a.reduce((s, v, i) => s + v * b[i], 0);
const unit = (a) => scale(a, 1 / Math.hypot(...a));
const light = [-0.48, 0.8, -0.36];

function render(objects, camera) {
  const stats = { shadow: 0, reflected: 0, primary: 0 };
  const image = Buffer.alloc(240 * 144 * 3);
  function nearest(o, d, limit = Infinity) {
    let best;
    for (const sphere of objects) {
      const v = add(sphere.center, scale(o, -1));
      const projection = dot(v, d);
      const perpendicular = add(v, scale(d, -projection));
      const chord = sphere.radius ** 2 - dot(perpendicular, perpendicular);
      if (chord <= 0) continue;
      const t = projection - Math.sqrt(chord);
      if (t > 0.0001 && t < limit) {
        best = { sphere, point: add(o, scale(d, t)) };
        limit = t;
      }
    }
    return best;
  }
  function shade(point, normal, color) {
    const blocked = nearest(point, light);
    if (blocked) stats.shadow++;
    return scale(color, 0.2 + (blocked ? 0 : 0.8 * Math.max(0, dot(normal, light))));
  }
  function trace(o, d, bounce = false) {
    const ground = d[1] < 0 ? -o[1] / d[1] : Infinity;
    const hit = nearest(o, d, ground);
    if (hit) {
      if (bounce) stats.reflected++;
      else stats.primary++;
      return shade(hit.point, unit(add(hit.point, scale(hit.sphere.center, -1))), hit.sphere.color);
    }
    if (Number.isFinite(ground)) {
      const p = add(o, scale(d, ground));
      const reflection = trace(p, [d[0], -d[1], d[2]], true);
      return add(scale(shade(p, [0, 1, 0], [70, 95, 125]), 0.6), scale(reflection, 0.4));
    }
    const k = Math.min(1, (2.1 * d[1]) / d[2]);
    return add(scale([255, 218, 159], 1 - k), scale([43, 82, 178], k));
  }
  for (let y = 0; y < 144; y++)
    for (let x = 0; x < 240; x++) {
      image.set(trace([camera, 1.4, 0], unit([x - 119.5, 71.5 - y, 150])), (y * 240 + x) * 3);
    }
  return { image, stats };
}

const [binary, emulator] = process.argv.slice(2);
const doc = await readFile(
  new URL("../../compiler/tests/fixtures/briefs/prism/Task.md", import.meta.url),
  "utf8"
);
const objects = doc
  .split("\n")
  .filter((s) => /^\|\s*-?\d/.test(s))
  .map((s) => {
    const a = s.split("|").slice(1, -1).map(Number);
    return { center: a.slice(0, 3), radius: a[3], color: a.slice(4) };
  });
const temp = await mkdtemp(path.join(tmpdir(), "prism-"));
try {
  for (const camera of [0, 0.5, -0.875]) {
    const { image, stats } = render(objects, camera);
    const file = path.join(temp, camera + ".rgb");
    const args = ["--out", file, camera ? JSON.stringify([camera]) : "[]"];
    execFileSync(emulator || binary, emulator ? [binary, ...args] : args, {
      timeout: 90000,
      env: {},
    });
    const actual = await readFile(file);
    assert.equal(actual.length, image.length);
    let max = 0,
      mismatch = 0;
    for (let i = 0; i < image.length; i++) {
      const delta = Math.abs(image[i] - actual[i]);
      max = Math.max(max, delta);
      if (delta > 1) mismatch++;
    }
    console.log({ camera, ...stats, max, mismatch });
    assert.ok(stats.primary && stats.shadow && stats.reflected);
    assert.equal(mismatch, 0);
    if (camera === 0 && process.env.PRISM_PREVIEW)
      await writeFile(
        process.env.PRISM_PREVIEW,
        Buffer.concat([Buffer.from("P6\n240 144\n255\n"), actual]),
        { flag: "wx" }
      );
  }
} finally {
  await rm(temp, { recursive: true, force: true });
}
