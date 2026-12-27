import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cp, readFile } from "node:fs/promises";
import path from "node:path";

export async function spatial_test(gateway, model, root, native) {
  const project = path.join(root, "spatial");
  for (const name of ["Grid.md", "Cells.md", "Queries.md"]) {
    await cp(path.join("compiler/examples/spatial", name), path.join(project, name));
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
  console.log("Spatial inference", build.turn_usage);
  assert.ok(build.turn_usage.requests >= 3 && build.turn_usage.output > 0);
  const read = (file) => readFile(path.join(project, ".hush", file), "utf8");
  const spec = JSON.parse(await read("manifest.json"));
  console.log(JSON.stringify(spec));
  assert.equal(spec.name, "atlas");
  assert.deepEqual(spec.structures, [{ id: "point", fields: ["x", "y", "id"] }]);
  const index = spec.indexes[0];
  assert.equal(index.id, "grid");
  assert.equal(index.structure, "point");
  assert.equal(index.value, "id");
  assert.deepEqual(index.keys, [
    { field: "x", helper: "column" },
    { field: "y", helper: "row" },
  ]);
  for (const helper of ["column", "row"]) console.log(await read(helper + ".s"));
  if (!native) return;
  const binary = path.join(project, "build/atlas");
  const info = execFileSync("file", [binary], { encoding: "utf8" });
  console.log(info);
  assert.match(info, /Mach-O 64-bit executable arm64/);
  const run = (stream) =>
    execFileSync(binary, ["grid", "[" + stream.join(",") + "]"], {
      env: {},
      timeout: 5000,
      encoding: "utf8",
    });
  let records = [],
    stream = [],
    expected = [],
    queries = 0,
    inserts = 0,
    streams = 0;
  const add = (x, y, id) => {
    stream.push(1, x, y, id);
    records.push({ x, y, id });
    inserts++;
  };
  const floor = (x, size) => {
    const a = BigInt(x);
    return a / size - (a % size < 0n ? 1n : 0n);
  };
  const lookup = (x, y) => {
    stream.push(2, x, y);
    queries++;
    const hits = records.filter(
      (p) => floor(p.x, 4n) === floor(x, 4n) && floor(p.y, 8n) === floor(y, 8n)
    );
    expected.push(hits.length, ...hits.map((p) => p.id));
  };
  const clear = () => {
    stream.push(3);
    records = [];
  };
  const verify = () => {
    assert.equal(run(stream), "[" + expected.join(", ") + "]\n");
    streams++;
    records = [];
    stream = [];
    expected = [];
  };
  verify();
  const coords = [-(1n << 63n), -9, -8, -5, -4, -1, 0, 1, 3, 4, 7, 8, 9, (1n << 63n) - 1n];
  lookup(0, 0);
  for (const x of coords) for (const y of coords) add(x, y, inserts);
  for (const x of coords) for (const y of coords) lookup(x, y);
  clear();
  lookup(-1, -1);
  add(0, 0, 0);
  lookup(2, 7);
  verify();
  for (let i = 0; i < 3000; i++) add(i * 4, i * 8, i);
  for (let i = 0; i < 3000; i += 5) lookup(i * 4 + 3, i * 8 + 7);
  verify();
  for (let i = 0; i < 2048; i++) add(i % 4, i % 8, i % 13);
  lookup(0, 0);
  lookup(4, 8);
  clear();
  lookup(0, 0);
  verify();
  let state = 159;
  function random() {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return (state % 91) - 45;
  }
  for (let trial = 0; trial < 16; trial++) {
    for (let n = 0; n < 256; n++) {
      if (n === 130) clear();
      if (n % 3 === 0) lookup(random(), random());
      else add(random(), random(), random());
    }
    verify();
  }
  for (const arg of [
    "[1,1,2]",
    "[2,1]",
    "[77]",
    "[" + [...Array(2000).fill([1, 0, 0, 7]), ...Array(9).fill([2, 0, 0])].flat().join(",") + "]",
  ]) {
    const out = spawnSync(binary, ["grid", arg], { encoding: "utf8", timeout: 5000 });
    assert.equal(out.status, 1);
    assert.equal(out.stdout, "");
  }
  const cached = await invoke("/hushc run grid [1,-1,-8,17,2,-4,-1]");
  assert.equal(cached.turn_usage.requests, 0);
  assert.match(cached.choices[0].message.content, /\[1, 17\]$/);
  console.log("Spatial native checks passed", { streams, queries, inserts });
}
