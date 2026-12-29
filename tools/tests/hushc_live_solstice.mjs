import { scene_input, verify_plan } from "./hushc_live_brief.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { dot, triangle } from "./hushc_live_frame.mjs";
import { inspect } from "./hushc_live_sah.mjs";

function geometry(source) {
  return source
    .split("\n")
    .filter((s) => /^\|\s*-?\d/.test(s))
    .map((s) => {
      const row = s.split("|").slice(1, -1).map(Number);
      assert.equal(row.length, 16);
      const axes = [0, 1, 2].map((i) => [row[i], row[i + 3], row[i + 6]]);
      const lo = axes.map((v) => Math.min(...v)),
        hi = axes.map((v) => Math.max(...v));
      return { ...triangle(row), box: [...lo.map((x, i) => (x + hi[i]) / 2), ...lo, ...hi] };
    });
}

// Brute force all planes and edge half-spaces, independent of the generated tree and barycentrics.
export function reference(source) {
  const mesh = geometry(source);
  const stats = {
    triangles: mesh.length,
    rays: 0,
    shadow: 0,
    occluded: 0,
    emissive: 0,
    reflections: 0,
  };
  function cast(o, d) {
    stats.rays++;
    let result,
      limit = 1e6;
    for (const t of mesh) {
      const denom = dot(t.normal, d);
      if (Math.abs(denom) < 1e-8) continue;
      const dist = (t.d - dot(o, t.normal)) / denom;
      if (dist <= 1e-5 || dist >= limit) continue;
      const point = o.map((v, i) => v + d[i] * dist);
      if (t.edges.every((e) => dot(point, e.side) >= e.d)) {
        result = { point, color: t.color };
        limit = dist;
      }
    }
    return result;
  }
  const sun = [-0.48, 0.64, -0.6];
  function pixel(row, col) {
    let x = (col - 191.5) / 240,
      y = (119.5 - row) / 240,
      k = 1;
    let hit = cast([0, 0, 0], [x, y, 1]);
    if (!hit && y < 0) {
      y = -y;
      const wave = ((row * 37) % 19) - 9;
      x += wave * 0.003 * y;
      y += wave * 0.002 * y;
      k = 0.72 - 0.65 * y + 0.012 * wave;
      hit = cast([0, -2, 0], [x, y, 1]);
      if (hit) stats.reflections++;
    }
    let color;
    if (hit) {
      let light = 1;
      if (hit.color[6] === 0) {
        stats.shadow++;
        const blocked = cast(hit.point, sun);
        if (blocked) stats.occluded++;
        light = 0.33 + (blocked ? 0 : 0.67 * Math.max(0, dot(hit.color.slice(3, 6), sun)));
      } else stats.emissive++;
      color = hit.color.slice(0, 3).map((v) => v * light);
    } else {
      const h = Math.min(1, Math.max(0, 2 * y));
      color =
        (x - 0.18) ** 2 + (y - 0.19) ** 2 < 0.0081
          ? [255, 249, 185]
          : [255 - 192 * h * h, 175 - 112 * h, 84 + 65 * h];
    }
    return color.map((v, i) => Math.trunc(v * k + [12, 52, 88][i] * (1 - k)));
  }
  const header = Buffer.from("P6\n384 240\n255\n");
  const image = Buffer.alloc(header.length + 384 * 240 * 3);
  header.copy(image);
  let i = header.length;
  for (let y = 0; y < 240; y++)
    for (let x = 0; x < 384; x++) for (const v of pixel(y, x)) image[i++] = v;
  return { stats, image, mesh };
}

export async function solstice_test(gateway, model, root, native) {
  const project = path.join(root, "solstice");
  const file = await scene_input("solstice", project);
  const source = await readFile(file, "utf8");
  const result = await gateway.invoke(
    "agent",
    {
      project,
      model,
      messages: [{ role: "user", content: native ? "/hushc export parallel.ppm" : "/hushc emit" }],
    },
    (e) => {
      if (e.state === "status") console.log(e.label);
    },
    project
  );
  console.log("Solstice inference", result.turn_usage);
  if (process.env.HUSHC_BRIEFS) {
    await verify_plan(project, result.turn_usage.requests);
    assert.ok(result.turn_usage.requests >= 31);
  } else assert.equal(result.turn_usage.requests, source.match(/^## /gm).length - 3);
  assert.ok(result.turn_usage.output > 0);
  if (!native) return;
  const bin = path.join(project, "build/program");
  const info = execFileSync("file", [bin], { encoding: "utf8" });
  console.log(info);
  assert.match(info, /Mach-O 64-bit executable arm64/);
  const actual = await readFile(path.join(project, "build/parallel.ppm"));
  const { stats, image, mesh } = reference(source);
  assert.equal(actual.length, image.length);
  assert.ok(actual.subarray(0, 15).equals(image.subarray(0, 15)));
  const mismatches = [];
  for (let i = 0; i < image.length; i++)
    if (Math.abs(actual[i] - image[i]) > 1) mismatches.push([i, actual[i], image[i]]);
  console.log(
    "Solstice reference",
    stats,
    "different channels",
    mismatches.length,
    mismatches.slice(0, 5),
    createHash("sha256").update(actual).digest("hex")
  );
  if (mismatches.length) {
    // Consult the offline definitions only after independent generation and execution.
    const live = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
    const offline = JSON.parse(
      await readFile("compiler/tests/fixtures/scenes/solstice/hushc.lock", "utf8")
    );
    for (const [section, { code }] of Object.entries(live)) {
      if (code !== offline[section]?.code) console.log("Different generation", section, code);
    }
    const diagnostic = spawnSync(bin, ["run", "[]"], {
      env: { HUSHC_TRACE: "1" },
      encoding: "utf8",
      maxBuffer: 8 << 20,
      timeout: 20000,
    });
    console.log(
      diagnostic.stderr
        .split("\n")
        .filter((line) => line.startsWith("calls "))
        .join("\n")
    );
  }
  assert.equal(mismatches.length, 0);
  assert.ok(
    stats.occluded > 100 &&
      stats.shadow > stats.occluded &&
      stats.emissive > 100 &&
      stats.reflections > 100
  );
  for (const serial of [false, true]) {
    const dest = path.join(root, serial ? "serial.ppm" : "parallel.ppm");
    const run = spawnSync(bin, ["--out", dest, "[]"], {
      encoding: "utf8",
      env: { HUSHC_TRACE: "1", ...(serial ? { HUSHC_SERIAL: "1" } : {}) },
      timeout: 20000,
      maxBuffer: 8 << 20,
    });
    assert.equal(run.status, 0, run.stderr.slice(-500));
    assert.ok(actual.equals(await readFile(dest)));
    const workers = [...run.stderr.matchAll(/worker (\d+) of 4 ThreadId\((\d+)\) bytes (\d+)/g)];
    assert.deepEqual(workers.map((m) => Number(m[1])).sort(), [0, 1, 2, 3]);
    const threads = new Set(workers.map((m) => m[2])).size;
    assert.equal(threads, serial ? 1 : 4);
    for (const [, i, , bytes] of workers)
      assert.equal(Number(bytes), 384 * 60 * 3 + (i === "0" ? 15 : 0));
    const calls = (name) =>
      [...run.stderr.matchAll(new RegExp("calls " + name + " (\\d+)", "g"))].reduce(
        (n, m) => n + Number(m[1]),
        0
      );
    assert.equal(calls("tree"), 1);
    assert.equal(calls("leaf"), mesh.length);
    assert.equal(calls("camera"), 4);
    assert.equal(calls("paint"), 92160);
    assert.equal(calls("cast"), stats.rays);
    assert.ok(calls("hit") > 0 && calls("hit") < (stats.rays * mesh.length) / 2);
    const splits = { splits: 0, unbalanced: 0, fallbacks: 0 };
    inspect(
      run.stderr,
      mesh.map((t) => t.box),
      null,
      splits,
      (i) => i / 16
    );
    assert.equal(splits.splits + splits.fallbacks, mesh.length - 1);
    assert.ok(splits.unbalanced > 0);
    console.log("Solstice verified", {
      threads,
      ...splits,
      tests: calls("hit"),
      bruteForce: stats.rays * mesh.length,
    });
  }
}
