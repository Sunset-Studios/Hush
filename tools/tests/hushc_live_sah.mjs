import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, readFile, readdir } from "node:fs/promises";
import path from "node:path";

const axes = [0, 1, 2];
const dot = (a, b) => axes.reduce((v, i) => v + a[i] * b[i], 0);

function brute(ray, points) {
  const d = ray.slice(3),
    dd = dot(d, d);
  if (!dd) return -1;
  let best = Infinity;
  for (const s of points) {
    const delta = axes.map((i) => s[i] - ray[i]);
    const t = dot(delta, d) / dd;
    const closest = axes.map((i) => delta[i] - t * d[i]);
    const h = s[3] ** 2 - dot(closest, closest);
    if (h < 0) continue;
    const dt = Math.sqrt(h / dd);
    for (const v of [t - dt, t + dt]) if (v >= 0) best = Math.min(best, v);
  }
  return Number.isFinite(best) ? best : -1;
}

function bounds(points) {
  return [
    ...axes.map((i) => Math.min(...points.map((s) => (s.length === 4 ? s[i] - s[3] : s[i + 3])))),
    ...axes.map((i) => Math.max(...points.map((s) => (s.length === 4 ? s[i] + s[3] : s[i + 6])))),
  ];
}

function cost(set) {
  const b = bounds(set);
  const [x, y, z] = axes.map((i) => b[i + 3] - b[i]);
  return 2 * set.length * (x * y + y * z + z * x);
}

function intersects(b, ray) {
  let lo = 0,
    hi = Infinity;
  for (const i of axes) {
    const o = ray[i],
      d = ray[i + 3];
    if (d === 0) {
      if (o < b[i] || o > b[i + 3]) return false;
    } else {
      const u = (b[i] - o) / d,
        v = (b[i + 3] - o) / d;
      lo = Math.max(lo, Math.min(u, v));
      hi = Math.min(hi, Math.max(u, v));
    }
  }
  return lo <= hi;
}

// Sphere tests pass [x,y,z,r]. Triangle tests supply [center...,min...,max...].
export function inspect(stderr, points, ray, stats, offsetToIndex = (offset) => (offset - 6) / 4) {
  const records = [null],
    nodes = [],
    children = new Set();
  for (const line of stderr.split("\n")) {
    if (!line.startsWith("record ")) continue;
    const [, type, data] = line.match(/^record (\w+) (.+)$/);
    const value = JSON.parse(data);
    if (type === "Node") {
      nodes.push(records.length);
      children.add(value.left);
      children.add(value.right);
    }
    records.push({ type, ...value });
  }
  assert.equal(nodes.length, Math.max(0, 2 * points.length - 1));
  if (!nodes.length) return;
  const roots = nodes.filter((id) => !children.has(id));
  assert.equal(roots.length, 1);
  const seen = new Set();
  let calls = 0;
  function visit(id, active) {
    assert.ok(!seen.has(id));
    seen.add(id);
    const n = records[id];
    assert.equal(n.type, "Node");
    const box = records[n.box];
    assert.equal(box.type, "Box");
    const b = [box.lx, box.ly, box.lz, box.hx, box.hy, box.hz];
    if (active) calls++;
    const follow = active && intersects(b, ray);
    let group;
    if (!n.left) {
      assert.equal(n.right, 0);
      group = [points[offsetToIndex(n.offset)]];
    } else {
      const left = visit(n.left, follow),
        right = visit(n.right, follow);
      group = [...left, ...right];
      let best = Infinity,
        valid = false;
      for (const axis of axes) {
        const sorted = [...group].sort((a, b) => a[axis] - b[axis]);
        for (let k = 1; k < sorted.length; k++) {
          if (sorted[k - 1][axis] === sorted[k][axis]) continue;
          const a = sorted.slice(0, k),
            b = sorted.slice(k);
          best = Math.min(best, cost(a) + cost(b));
          if (a.length === left.length && a.every((p) => left.includes(p))) valid = true;
        }
      }
      if (Number.isFinite(best)) {
        assert.ok(valid);
        assert.equal(cost(left) + cost(right), best);
        stats.splits++;
        if (Math.abs(left.length - right.length) > 1) stats.unbalanced++;
      } else stats.fallbacks++;
    }
    assert.deepEqual(b, bounds(group));
    return group;
  }
  const all = visit(roots[0], !!ray);
  assert.equal(new Set(all).size, points.length);
  assert.equal(seen.size, nodes.length);
  if (!ray) return;
  assert.equal(Number(stderr.match(/calls trace (\d+)/)?.[1]), calls);
  stats.pruned += nodes.length - calls;
  stats.nodes += nodes.length;
}

export function check_scenes(execute) {
  const stats = { rays: 0, hits: 0, splits: 0, unbalanced: 0, fallbacks: 0, nodes: 0, pruned: 0 };
  const test = (ray, points) => {
    const { value, trace } = execute([...ray, ...points.flat()]);
    const expected = brute(ray, points);
    assert.ok(
      Number.isFinite(value) &&
        Math.abs(expected - value) <= 1e-9 * Math.max(1, Math.abs(expected)),
      JSON.stringify({ ray, points, expected, value })
    );
    stats.rays++;
    if (expected >= 0) stats.hits++;
    inspect(trace, points, ray, stats);
  };
  const forward = [0, 0, 0, 0, 0, 1];
  test(forward, []);
  for (const ray of [
    forward,
    [0, 0, 5, 1, 0, 0],
    [1, 0, 0, 0, 0, 1],
    [0.875, 0.875, 0, 0, 0, 1],
    [0, 0, 9, 0, 0, -2],
    [0, 0, 0, 0, 0, 0],
    [0, 0, 0, 0, 0, -1],
    [0, 0, 4, 0, 0, -1],
  ])
    test(ray, [[0, 0, 5, 1]]);
  test(forward, [
    [0, 0, 5, 1],
    [0, 0, 5, 2],
    [0, 0, 5, 1],
  ]);
  for (const axis of axes)
    test(
      forward,
      [0, 1, 2, 3, 50].map((x) => [...axes.map((i) => (i === axis ? x : 0)), 0.5])
    );
  let seed = 53;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return ((seed % 81) - 40) / 4;
  };
  for (let i = 0; i < 48; i++) {
    const points = Array.from({ length: 2 + (i % 12) }, () => [
      random(),
      random(),
      random(),
      0.25 + Math.abs(random()) / 4,
    ]);
    const origin = axes.map(random);
    test([...origin, ...axes.map((k) => points[0][k] - origin[k])], points);
    test([...origin, ...axes.map(random)], points);
    test([30, 30, 30, 0, 1, 0], points);
  }
  assert.ok(stats.splits && stats.unbalanced && stats.fallbacks && stats.pruned);
  return stats;
}

export async function sah_test(gateway, model, root, native) {
  const project = path.join(root, "sah");
  const docs = (await readdir("compiler/examples/sah")).filter((f) => f.endsWith(".md"));
  for (const name of docs)
    await cp(path.join("compiler/examples/sah", name), path.join(project, name));
  const invoke = (content) =>
    gateway.invoke(
      "agent",
      { project, model, messages: [{ role: "user", content }] },
      (e) => {
        if (e.state === "status") console.log(e.label);
      },
      project
    );
  const built = await invoke(native ? "/hushc build" : "/hushc emit");
  console.log("SAH inference", built.turn_usage);
  assert.ok(built.turn_usage.requests >= docs.length && built.turn_usage.output > 0);
  const asm = await readFile(path.join(project, ".hush/run.s"), "utf8");
  for (const op of [
    "fadd",
    "fmul",
    "fsqrt",
    "fdiv",
    "fcmp",
    "bl _hc_Lfn_build",
    "bl _hc_Lfn_trace",
  ])
    assert.ok(asm.includes(op), op);
  if (!native) return;
  const file = path.join(project, "build/program");
  const info = execFileSync("file", [file], { encoding: "utf8" });
  console.log(info);
  assert.match(info, /Mach-O 64-bit executable arm64/);
  const stats = check_scenes((values) => {
    const out = spawnSync(file, ["run", JSON.stringify(values)], {
      env: { HUSHC_TRACE: "1" },
      encoding: "utf8",
      timeout: 5000,
      maxBuffer: 4 * 1024 * 1024,
    });
    assert.equal(out.status, 0, out.stderr.slice(0, 300));
    return { value: JSON.parse(out.stdout)[0], trace: out.stderr };
  });
  const cached = await invoke("/hushc run run [0,0,0,0,0,1,0,0,5,1.5]");
  assert.equal(cached.turn_usage.requests, 0);
  assert.match(cached.choices[0].message.content, /\[3\.5\]$/);
  console.log("SAH native checks passed", JSON.stringify(stats));
}
