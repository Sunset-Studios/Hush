import { scene_input, verify_plan } from "./hushc_live_brief.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

function cross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function subtract(a, b) {
  return a.map((v, i) => v - b[i]);
}
export function dot(a, b) {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

export function triangle(row) {
  const a = row.slice(0, 3),
    b = row.slice(3, 6),
    c = row.slice(6, 9);
  const normal = cross(subtract(b, a), subtract(c, a));
  const edges = [
    [a, b],
    [b, c],
    [c, a],
  ].map(([start, end]) => {
    const side = cross(normal, subtract(end, start));
    return { side, d: dot(side, start) };
  });
  return { normal, d: dot(normal, a), edges, color: row.slice(9) };
}

// Independent plane intersections and oriented half-space tests.
function nearest(mesh, x, y, origin, limit) {
  const direction = [x, y, 1];
  let color;
  for (const t of mesh) {
    const denominator = dot(t.normal, direction);
    if (Math.abs(denominator) < 1e-8) continue;
    const distance = (t.d - origin * t.normal[1]) / denominator;
    if (distance <= 0 || distance >= limit) continue;
    const pos = [x * distance, y * distance + origin, distance];
    if (t.edges.every((e) => dot(pos, e.side) >= e.d)) {
      color = t.color;
      limit = distance;
    }
  }
  return color;
}

function pixel(mesh, col, row, stats) {
  let x = (col - 191.5) / 240,
    y = (119.5 - row) / 240,
    k = 1;
  let color = nearest(mesh, x, y, 0, y < 0 ? -1 / y : 10000);
  if (color) stats.surface++;
  if (!color && y < 0) {
    y = -y;
    const wave = ((row * 37) % 19) - 9;
    x += wave * 0.003 * y;
    y += wave * 0.002 * y;
    k = 0.72 - 0.65 * y + 0.012 * wave;
    color = nearest(mesh, x, y, -2, 10000);
    if (color) stats.reflected++;
  }
  if (!color) {
    const h = Math.min(1, Math.max(0, 2 * y));
    color =
      (x - 0.18) ** 2 + (y - 0.19) ** 2 < 0.0081
        ? [255, 249, 185]
        : [255 - 192 * h * h, 175 - 112 * h, 84 + 65 * h];
  }
  return color.map((c, i) => Math.trunc(c * k + [12, 52, 88][i] * (1 - k)));
}

export function verify_frame(source, image) {
  const mesh = source
    .split("\n")
    .filter((s) => /^\|\s*-?\d/.test(s))
    .map((s) => triangle(s.split("|").slice(1, -1).map(Number)));
  const header = "P6\n384 240\n255\n";
  assert.equal(image.subarray(0, header.length).toString(), header);
  assert.equal(image.length, header.length + 384 * 240 * 3);
  const stats = {
    triangles: mesh.length,
    pixels: 384 * 240,
    surface: 0,
    reflected: 0,
    mismatches: 0,
  };
  let at = header.length;
  for (let row = 0; row < 240; row++) {
    for (let col = 0; col < 384; col++) {
      const expected = pixel(mesh, col, row, stats);
      if (expected.some((v, i) => Math.abs(v - image[at + i]) > 1)) stats.mismatches++;
      at += 3;
    }
  }
  console.log(
    "Frame verification",
    JSON.stringify(stats),
    createHash("sha256").update(image).digest("hex")
  );
  assert.ok(stats.surface > 10000 && stats.reflected > 5000);
  assert.ok(stats.mismatches === 0, "ray output differs from reference");
}

export async function frame_test(gateway, model, root, native) {
  const project = path.join(root, "lagoon");
  const source = await scene_input("lagoon", project);
  const invoke = (content) =>
    gateway.invoke(
      "agent",
      { project, model, messages: [{ role: "user", content }] },
      (e) => {
        if (e.state === "status") console.log(e.label);
      },
      project
    );
  const result = await invoke(native ? "/hushc export scene.ppm" : "/hushc emit");
  console.log("Frame inference", result.turn_usage);
  if (process.env.HUSHC_BRIEFS) {
    await verify_plan(project, result.turn_usage.requests);
    assert.ok(result.turn_usage.requests >= 8);
  } else assert.equal(result.turn_usage.requests, 7);
  assert.ok(result.turn_usage.output > 0);
  if (!native) return;
  const binary = path.join(project, "build/program");
  const info = execFileSync("file", [binary], { encoding: "utf8" });
  console.log(info);
  assert.match(info, /Mach-O 64-bit executable arm64/);
  const image = await readFile(path.join(project, "build/scene.ppm"));
  verify_frame(await readFile(source, "utf8"), image);
  const second = path.join(root, "second.ppm");
  execFileSync(binary, ["--out", second, "[]"], { env: {}, timeout: 10000 });
  assert.ok(image.equals(await readFile(second)));
}
