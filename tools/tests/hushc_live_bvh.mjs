import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, readFile } from "node:fs/promises";
import path from "node:path";

export async function bvh_test(gateway, model, root, native) {
  const project = path.join(root, "hierarchy");
  for (const name of ["01-Layout.md", "02-Build.md", "03-Count.md", "04-Run.md"]) {
    await cp(path.join("compiler/examples/bvh", name), path.join(project, name));
  }
  const invoke = (content) =>
    gateway.invoke(
      "agent",
      { project, model, messages: [{ role: "user", content }] },
      (e) => {
        if (e.state === "status") console.log(e.label);
      },
      project
    );
  const build = await invoke(native ? "/hushc build" : "/hushc emit");
  console.log("BVH inference", build.turn_usage);
  assert.ok(build.turn_usage.requests >= 4 && build.turn_usage.output > 0);
  const read = (file) => readFile(path.join(project, ".hush", file), "utf8");
  const spec = JSON.parse(await read("manifest.json"));
  console.log(spec.pointer.definitions);
  const asm = await read("run.s");
  for (const name of ["build", "count"])
    assert.ok(asm.split("bl _hc_Lfn_" + name + "\n").length >= 4);
  if (!native) return;
  const binary = path.join(project, "build/program");
  const arch = execFileSync("file", [binary], { encoding: "utf8" });
  console.log(arch);
  assert.match(arch, /Mach-O 64-bit executable arm64/);
  let queries = 0,
    checked = 0,
    pruned = 0;
  const arg = (values) => "[" + values.join(",") + "]";
  const options = { encoding: "utf8", timeout: 5000, env: {} };
  const test = (points, x, y, trace = true) => {
    const expected = points.filter(([a, b]) => a === x && b === y).length;
    const out = spawnSync(binary, ["run", arg([x, y, ...points.flat()])], {
      ...options,
      env: trace ? { HUSHC_TRACE: "1" } : {},
    });
    assert.equal(out.status, 0, out.stderr.slice(0, 300));
    assert.equal(out.stdout, "[" + expected + "]\n");
    queries++;
    if (!trace) return;
    const rows = out.stderr
      .split("\n")
      .filter((s) => s.startsWith("record "))
      .map((s) => JSON.parse(s.slice(7)));
    assert.equal(rows.length, Math.max(0, points.length * 2 - 1));
    const visited = new Set();
    let calls = 0;
    function inspect(id, lo, hi, active) {
      assert.ok(id > 0 && id <= rows.length && !visited.has(id));
      visited.add(id);
      const [xmin, ymin, xmax, ymax, left, right] = rows[id - 1];
      const slice = points.slice(lo, hi),
        xs = slice.map((p) => p[0]),
        ys = slice.map((p) => p[1]);
      assert.deepEqual(
        [xmin, ymin, xmax, ymax],
        [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)]
      );
      if (active) calls++;
      if (hi - lo === 1) {
        assert.equal(left, 0);
        assert.equal(right, 0);
        return;
      }
      const mid = Math.floor((lo + hi) / 2);
      const follow = active && xmin <= x && x <= xmax && ymin <= y && y <= ymax;
      inspect(left, lo, mid, follow);
      inspect(right, mid, hi, follow);
    }
    if (points.length) inspect(1, 0, points.length, true);
    assert.equal(visited.size, rows.length);
    checked += visited.size;
    const actual = Number(out.stderr.match(/calls count (\d+)/)?.[1]);
    assert.equal(actual, Math.max(1, calls));
    pruned += rows.length - calls;
  };
  test([], 0, 0);
  test(
    [
      [4, 5],
      [8, 7],
      [4, 5],
    ],
    4,
    5
  );
  test(
    [
      [0, 0],
      [2, 2],
    ],
    1,
    1
  );
  test(Array(64).fill([1, 1]), 1, 1);
  let seed = 243;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed % 101) - 50;
  };
  for (let n = 1; n <= 100; n++) {
    const points = Array.from({ length: n }, () => [random(), random()]);
    test(points, ...points[n >> 1]);
    test(points, random(), random());
    test(points, 51, 51);
  }
  test(
    Array.from({ length: 8191 }, (_, i) => [i, i]),
    8190,
    8190,
    false
  );
  const low = -(1n << 63n),
    high = (1n << 63n) - 1n;
  test(
    [
      [low, high],
      [0n, 0n],
      [high, low],
    ],
    low,
    high,
    false
  );
  for (const bad of [[], [1], [1, 2, 3]])
    assert.equal(execFileSync(binary, ["run", arg(bad)], options), "[-1]\n");
  const cached = await invoke("/hushc run run [4,5,4,5,8,7,4,5]");
  assert.equal(cached.turn_usage.requests, 0);
  assert.match(cached.choices[0].message.content, /\[2\]$/);
  console.log("BVH native checks passed", { queries, checked, pruned });
}
