import { existsSync } from "node:fs";
// Run with node_modules/.bin/electron tools/tests/hushc_preview.mjs from the repo.
import { app, BrowserWindow, Menu, Tray } from "electron";
import { presenter } from "../../desktop/gateway_display.js";
import { measureDisplay } from "./hushc_display.mjs";
import { frameBudget, checkBudget } from "./hushc_pacing.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { writeFileSync, copyFileSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Gateway } from "../../desktop/gateway.js";
import { application_menu } from "../../desktop/tray.js";
import { open_preview } from "../../desktop/gateway_preview.js";

const root = mkdtempSync(path.join(tmpdir(), "hush-preview-"));
app.setPath("userData", root);
app.on("window-all-closed", () => {});
process.env.HUSHC_BIN ??= path.resolve("compiler/target/debug/hushc");
let gateway, tray;
import { observeMetal } from "../../desktop/gateway_compiler.js";
async function select(label) {
  const completed = Promise.withResolvers();
  const notify = (_project, body, failed) => {
    if (failed) completed.reject(new Error(body));
    else completed.resolve(body);
  };
  const menu = Menu.buildFromTemplate(application_menu(gateway, root, notify));
  tray.setContextMenu(menu);
  const item = menu.items[0].submenu.items.find((entry) => entry.label === label);
  assert.ok(item, label);
  item.click();
  if (label === "Open preview") return;
  const status = await completed.promise;
  console.log(label, status);
  return status;
}
const transport = process.env.HUSHC_METAL_TEST ? "metal" : "shared";
if (!process.env.HUSHC_METAL_TEST) process.env.HUSHC_CPU_PREVIEW = "1";
const forces = process.env.HUSHC_FORCES === "1";
const dynamic = process.env.HUSHC_DYNAMIC === "1";
const managed = process.env.HUSHC_GC === "1";
const cycles = managed || process.env.HUSHC_CYCLES === "1";
const nested = cycles || process.env.HUSHC_NESTED === "1";
const typed = nested || process.env.HUSHC_TYPED === "1";
const heap = typed || process.env.HUSHC_HEAP === "1";
const sparse = heap || dynamic || process.env.HUSHC_SPARSE === "1";
const tree = sparse || process.env.HUSHC_TREE === "1";
const mesh = tree || process.env.HUSHC_GRAPH === "1";
function metalCompetitors() {
  if (!collisions) return 3;
  const d = JSON.parse(readFileSync(path.join(root, ".hush", "graph.json"))).graphics.draws[0]
    .Particles;
  const cpu =
    d.host_program || (d.traversals?.spatial && !d.collections?.length && !d.kernels?.length);
  const masks = new Set();
  let union = 0;
  (d.pass_program ?? []).slice(1).forEach((b, i) => {
    if (!b.length) return;
    masks.add(b[0][1]);
    masks.add(1 << i);
    if (b[0][0] !== 9) union |= 1 << i;
  });
  if (union) masks.add(union);
  return masks.size + (d.traversals?.spatial ? 12 : d.traversals ? 9 : 7) + (cpu ? 1 : 0);
}
const collisions = mesh || forces || process.env.HUSHC_COLLISIONS === "1";
const continuous = !!process.env.HUSHC_CONTINUOUS;
const particles = collisions || process.env.HUSHC_PARTICLES === "1";
if (particles) process.env.HUSHC_GPU_PROBE = "1";
if (!continuous) process.env.HUSHC_NATIVE_PRESENT ??= "0";
const model = process.env.HUSHC_PREVIEW_MODEL;
async function command(content) {
  return gateway.invoke(
    "agent",
    { project: root, model: model || "test", messages: [{ role: "user", content }] },
    () => {},
    root
  );
}
// Isolate real lanes in a native checkpoint. Remaining particles are stationary
// on a distant lattice, outside the interaction and contact radii of the probes.
function capture_particles(bin, snapshot, maxBuffer) {
  if (process.env.HUSHC_SCREEN) {
    for (const tick of [0, 1, 10]) {
      const bytes =
        tick === 0 ? snapshot : execFileSync(bin, ["--snapshot", String(tick)], { maxBuffer });
      writeFileSync(
        path.join(process.env.HUSHC_SCREEN, "particles-" + tick + ".bin"),
        bytes.subarray(-16 * 100000)
      );
    }
  }
}
function verify_forces() {
  const bin = path.join(root, "build/program");
  const maxBuffer = 16 * 1024 * 1024;
  const snapshot = execFileSync(bin, ["--snapshot", "0"], { maxBuffer });
  const base = snapshot.length - 16 * 100000;
  capture_particles(bin, snapshot, maxBuffer);
  const put = (id, x, y, vx = 0, vy = 0) =>
    [x, y, vx, vy].forEach((v, k) => snapshot.writeFloatLE(v, base + 16 * id + 4 * k));
  for (let i = 0; i < 100000; i++) put(i, 10 + (i % 400) * 3, 50 + Math.floor(i / 400) * 2.5);
  put(0, 10, 10);
  put(50000, 12.5, 10);
  put(1, 20, 10);
  put(99999, 20, 12.5);
  put(2, 30, 10);
  put(3, 32.5, 10);
  put(4, 40, 10, 0.5, -0.25);
  put(5, 50, 10, 0.5);
  put(50001, 52, 10, -0.5);
  const { rows, collections } = JSON.parse(
    execFileSync(bin, ["--resume", "1"], { input: snapshot, maxBuffer })
  );
  assert.equal(collections[1].end_mass, 4);
  const near = (v, w) => assert.ok(Math.abs(v - w) < 1e-6, "Expected " + w + " got " + v);
  const dv = (2 * 2.5) / 3600;
  near(rows[0][2], dv);
  near(rows[50000][2], -dv / 3);
  near(rows[1][3], dv);
  near(rows[99999][3], -dv / 4);
  near(rows[2][2], 0);
  near(rows[3][2], 0);
  near(rows[4][2], 0.5 * (1 - 0.05 / 60));
  near(rows[4][3], -0.25 * (1 - 0.05 / 60));
  const m = 3 + 1 / 49999;
  const u = 0.5 + (4 - 0.05 * 30) / 3600;
  const v = -0.5 - (4 - 0.05 * 30) / (3600 * m);
  near(rows[5][2], u - (2 * m * (u - v)) / (1 + m));
  near(rows[50001][2], v + (2 * (u - v)) / (1 + m));
  console.log(
    "PASS reciprocal attraction, mass ramp, same-group exclusion, drag and unequal-mass collision"
  );
}

// Compare the field inside the seeded population as well as beyond it.
// Start from rest on the non-overlapping lattice to isolate the gravity kick.
function verify_tree_field(bin, snapshot, base, maxBuffer) {
  const initial = Buffer.from(snapshot);
  for (let i = base; i < initial.length; i += 16) initial.fill(0, i + 8, i + 16);
  const {
    rows,
    accepted_nodes,
    direct_pairs,
    sparse_nodes,
    allocated_records,
    indirect_groups,
    queue_visits,
    queue_rounds,
    solver_rounds,
    capped_solves,
    live_records,
    live_edges,
  } = JSON.parse(execFileSync(bin, ["--resume", "1"], { input: initial, maxBuffer }));
  let error = 0,
    reference = 0;
  const samples = 32;
  for (let k = 0; k < samples; k++) {
    const i = Math.floor((k * 99999) / (samples - 1));
    const x = initial.readFloatLE(base + i * 16),
      y = initial.readFloatLE(base + i * 16 + 4);
    let ax = 0,
      ay = 0;
    for (let j = base; j < initial.length; j += 16) {
      const dx = initial.readFloatLE(j) - x,
        dy = initial.readFloatLE(j + 4) - y;
      const scale = 8 / Math.pow(dx * dx + dy * dy + 48 * 48, 1.5);
      ax += dx * scale;
      ay += dy * scale;
    }
    error += (rows[i][2] * 3600 - ax) ** 2 + (rows[i][3] * 3600 - ay) ** 2;
    reference += ax * ax + ay * ay;
  }
  if (sparse) assert.ok(sparse_nodes > 1 && sparse_nodes < 21845);
  if (dynamic) {
    assert.equal(allocated_records, 100000);
    assert.equal(indirect_groups, Math.ceil(allocated_records / 128));
  }
  if (heap && !typed) {
    assert.equal(allocated_records, 200000);
    assert.equal(queue_rounds, 3);
    assert.equal(queue_visits, 300000);
  }
  if (typed) {
    assert.equal(solver_rounds, 1);
    assert.equal(capped_solves, 0);
  }
  const field = {
    solver_rounds,
    capped_solves,
    live_records,
    live_edges,
    queue_visits,
    queue_rounds,
    allocated_records,
    indirect_groups,
    samples,
    sparse_nodes,
    accepted_nodes,
    direct_pairs,
    relativeL2: Math.sqrt(error / reference),
  };
  console.log("Seeded gravity field", JSON.stringify(field));
  if (process.env.HUSHC_SCREEN)
    writeFileSync(
      path.join(process.env.HUSHC_SCREEN, "field.json"),
      JSON.stringify(field, null, 2)
    );
  assert.ok(accepted_nodes > 0 && direct_pairs > 0 && field.relativeL2 < 0.01);
}

// Independent synchronous CPU solve with a global maximum residual.
function verify_typed(bin, snapshot, base, maxBuffer) {
  const n = 100000;
  const after = execFileSync(bin, ["--snapshot", "1"], { maxBuffer });
  const start = after.length - (nested ? 5200004 : 5200000);
  if (nested) {
    assert.equal(after.readUInt32LE(start + 2000000), 2);
    assert.equal(snapshot.readUInt32LE(base - 800004), 1);
    if (cycles) {
      assert.equal(snapshot.readUInt32LE(base - 4800008), 4096);
      assert.equal(after.readUInt32LE(start - 2000004), n);
    }
  }
  const velocity = Float64Array.from(
    { length: 2 * n },
    (_, k) => 60 * snapshot.readFloatLE(base + 16 * Math.floor(k / 2) + 8 + 4 * (k % 2))
  );
  let values = velocity.map((v) => 0.5 * v),
    rounds = 0,
    residual = Infinity;
  while (rounds < 8 && residual > 0.01) {
    residual = 0;
    values = values.map((v, k) => {
      const next =
        0.875 * velocity[k] +
        0.0625 * (values[(k + 2) % (2 * n)] + values[(k + 2 * n - 2) % (2 * n)]);
      residual = Math.max(residual, Math.abs(next - v));
      return next;
    });
    rounds++;
  }
  let maxError = 0;
  for (let i = 0; i < n; i++) {
    const row = start + 20 * i,
      edges = start + 20 * n + (nested ? 4 : 0) + 16 * i;
    assert.equal(after.readUInt32LE(row), 1);
    if (nested) {
      const stride = cycles ? 20 : 16;
      const driver = start - stride * (n - i);
      if (cycles) assert.equal(after.readUInt32LE(driver + 16), i + 1);
      assert.equal(after.readFloatLE(driver + 4), 0.125);
      assert.equal(after.readUInt32LE(row + 4), i + 1);
      assert.equal(after.readUInt32LE(row + 8), Number(velocity[2 * i] > 0));
      for (let j = 0; j < 2; j++)
        assert.equal(after.readFloatLE(driver + 8 + j * 4), Math.fround(velocity[2 * i + j]));
    } else {
      assert.equal(after.readUInt32LE(row + 4), Number(velocity[2 * i] > 0));
      assert.equal(after.readUInt32LE(row + 8), i);
    }
    for (const j of [0, 1]) {
      maxError = Math.max(
        maxError,
        Math.abs(after.readFloatLE(row + 12 + 4 * j) - values[2 * i + j])
      );
      assert.equal(after.readUInt32LE(edges + 8 * j), 1 + ((i + n + 2 * j - 1) % n));
      assert.equal(after.readFloatLE(edges + 8 * j + 4), 0.5);
    }
  }
  assert.ok(maxError < 0.00001 && rounds < 8);
  const state = JSON.parse(execFileSync(bin, ["--state", "1"], { maxBuffer }));
  assert.equal(state.solver_rounds, rounds);
  assert.equal(state.capped_solves, 0);
  assert.equal(state.live_edges, 200000);
  assert.equal(state.live_records, nested ? 2 * n : n);
  if (nested) assert.equal(state.graph_growths, 1);
  let maintenance = {};
  if (managed) {
    assert.equal(state.heap_expansions, 1);
    const gc = JSON.parse(execFileSync(bin, ["--state", "122"], { maxBuffer }));
    assert.equal(gc.collected_records, 1);
    assert.equal(gc.compacted_records, 199998);
    assert.equal(gc.live_records, 199998);
    assert.equal(gc.live_edges, 199996);
    const packed = execFileSync(bin, ["--snapshot", "122"], { maxBuffer });
    const next = execFileSync(bin, ["--resume", "1"], { input: packed, maxBuffer });
    assert.ok(next.equals(execFileSync(bin, ["--state", "123"], { maxBuffer })));
    assert.equal(JSON.parse(next).live_records, 200000);
    maintenance = {
      expansions: state.heap_expansions,
      collected: gc.collected_records,
      packed: gc.compacted_records,
    };
  }
  const replay = execFileSync(bin, ["--resume", "4"], { input: after, maxBuffer });
  assert.ok(replay.equals(execFileSync(bin, ["--state", "5"], { maxBuffer })));
  after.writeUInt32LE(121, start);
  const resume = (t) =>
    JSON.parse(execFileSync(bin, ["--resume", String(t)], { input: after, maxBuffer }));
  const removed = resume(1),
    restored = resume(2);
  assert.equal(removed.live_records, (nested ? 2 * n : n) - 1);
  assert.equal(removed.live_edges, 2 * n - 4);
  assert.equal(restored.live_edges, 2 * n);
  const result = {
    ...maintenance,
    ...(cycles ? { initialSlots: 4096, activeSlots: after.readUInt32LE(start - 2000004) } : {}),
    records: state.live_records,
    graphGrowths: state.graph_growths,
    edges: 2 * n,
    rounds,
    residual,
    maxError,
    edgesAfterDelete: removed.live_edges,
    edgesAfterReinsert: restored.live_edges,
  };
  console.log("Typed graph reference", result);
  if (process.env.HUSHC_SCREEN)
    writeFileSync(
      path.join(process.env.HUSHC_SCREEN, "solve.json"),
      JSON.stringify(result, null, 2)
    );
}

// Compare the complete first heap to synchronous CPU message passing.
function verify_history(bin, snapshot, base, maxBuffer) {
  const after = execFileSync(bin, ["--snapshot", "1"], { maxBuffer });
  const start = after.length - 3200000;
  let maxError = 0;
  for (const axis of [0, 4]) {
    let values = Float64Array.from(
      { length: 100000 },
      (_, i) => snapshot.readFloatLE(base + 16 * i + 8 + axis) * 30
    );
    for (let r = 0; r < 3; r++) {
      values = values.map(
        (v, i) => v * 0.5 + 0.25 * (values[(i + 99999) % 100000] + values[(i + 1) % 100000])
      );
    }
    for (let i = 0; i < 100000; i++) {
      const off = start + 16 * i;
      maxError = Math.max(maxError, Math.abs(values[i] - after.readFloatLE(off + axis)));
      assert.equal(after.readFloatLE(off + 8), 1);
      assert.equal(after.readFloatLE(off + 12), 1);
    }
  }
  assert.ok(maxError < 0.00001);
  const restored = execFileSync(bin, ["--resume", "4"], { input: after, maxBuffer });
  assert.ok(restored.equals(execFileSync(bin, ["--state", "5"], { maxBuffer })));
  const result = { vertices: 100000, components: 200000, maxError, replayTicks: 5 };
  console.log("History reference", result);
  if (process.env.HUSHC_SCREEN)
    writeFileSync(
      path.join(process.env.HUSHC_SCREEN, "history.json"),
      JSON.stringify(result, null, 2)
    );
}

// Independent direct sum, with the three probes hundreds of pixels away
// from the mass cloud and outside the short-range collision stencil.
function verify_mesh(d, graph) {
  const passes = d.graph.passes;
  if (sparse) {
    assert.deepEqual(passes.slice(0, 6), [
      { op: "histogram", name: "counts", depth: 7 },
      { op: "scan", name: "offsets", input: "counts" },
      { op: "scatter", name: "order", input: "offsets" },
      { op: "build_tree", name: "tree", input: "order", split: ["population", 16, "gt"] },
      {
        op: "aggregate",
        name: "nodes",
        input: "tree",
        weight: ["mass"],
        value: ["mass"],
        combine: "sum",
      },
      {
        op: "traverse",
        name: dynamic || heap ? "gravity" : "acceleration",
        input: "nodes",
        prune: [],
        softening: 48,
        accept: ["size2", "distance2", 0.36, "mul", "lt"],
        force: dynamic
          ? [["gx"], ["gy"]]
          : [
              ["gx", 8, "mul"],
              ["gy", 8, "mul"],
            ],
      },
    ]);
    assert.equal(passes.length, nested ? 10 : heap ? 9 : dynamic ? 8 : 6);
    if (nested) {
      const expected = [
        {
          op: "records",
          name: "drivers",
          fields: { gain: "f32", motion: { vx: "f32", vy: "f32" } },
          update: {
            gain: { init: [1], while: ["acc", 0.125, "gt"], limit: 6, next: ["acc", 0.5, "mul"] },
            "motion.vx": ["vx"],
            "motion.vy": ["vy"],
          },
          capacity: null,
          allocate: [],
          delete: [],
        },
        {
          op: "records",
          name: "history",
          fields: { source: { ref: "drivers" }, state: { forward: "bool", rx: "f32", ry: "f32" } },
          allocate: [true],
          delete: ["index", 1, "lt", "age", 120, "gt", "and"],
          update: {
            source: ["id"],
            "state.forward": ["vx", 0, "gt"],
            "state.rx": ["state.rx", "vx", "add", 0.5, "mul"],
            "state.ry": ["state.ry", "vy", "add", 0.5, "mul"],
          },
          capacity: null,
        },
        {
          op: "links",
          name: "ring",
          records: "history",
          degree: 2,
          target: ["index", "ordinal", 2, "mul", "add", 1, "sub"],
          wrap: true,
          weight: [0.5],
          initial_degree: 1,
          demand: [2],
          insert: [],
          remove: [],
          rewire: [],
        },
        {
          op: "solve",
          name: "acceleration",
          input: "ring",
          base: "gravity",
          limit: 8,
          tolerance: 0.01,
          update: {
            "state.rx": {
              if: ["source.valid"],
              then: ["source.motion.vx", 0.875, "mul", "sum_state.rx", "source.gain", "mul", "add"],
              else: [0],
            },
            "state.ry": {
              if: ["source.valid"],
              then: ["source.motion.vy", 0.875, "mul", "sum_state.ry", "source.gain", "mul", "add"],
              else: [0],
            },
          },
          output: [
            ["u", "state.rx", "vx", "sub", 0.01, "mul", "add"],
            ["v", "state.ry", "vy", "sub", 0.01, "mul", "add"],
          ],
        },
      ];
      if (cycles) {
        if (managed)
          assert.deepEqual(d.graph.maintenance, {
            interval: 122,
            roots: ["history"],
            compact: true,
          });
        assert.deepEqual(d.graph.functions, [
          {
            name: "blend",
            params: ["f32", "f32", "f32"],
            result: "f32",
            body: ["arg0", 0.875, "mul", "arg1", "arg2", "mul", "add"],
          },
        ]);
        expected[0].initial_capacity = 4096;
        expected[0].fields.returning = { ref: "history" };
        expected[0].update.returning = ["id"];
        for (const axis of ["x", "y"])
          expected[3].update["state.r" + axis].then = [
            "source.returning.source.motion.v" + axis,
            "sum_state.r" + axis,
            "source.gain",
            { call: "blend" },
          ];
      }
      assert.deepEqual(passes.slice(6), expected);
      for (const key of ["drivers", "history", "ring", "gravity"])
        assert.ok(graph.nodes["gpu/acceleration"].dependencies.includes("gpu/" + key));
      assert.ok(graph.nodes["gpu/history"].dependencies.includes("gpu/drivers"));
    } else if (typed) {
      assert.deepEqual(passes.slice(6), [
        {
          op: "records",
          name: "history",
          fields: { forward: "bool", owner: "u32", rx: "f32", ry: "f32" },
          allocate: [true],
          delete: ["index", 1, "lt", "age", 120, "gt", "and"],
          update: {
            forward: ["vx", 0, "gt"],
            owner: ["id"],
            rx: ["rx", "vx", "add", 0.5, "mul"],
            ry: ["ry", "vy", "add", 0.5, "mul"],
          },
          capacity: null,
        },
        {
          op: "links",
          name: "ring",
          records: "history",
          degree: 2,
          target: ["index", "ordinal", 2, "mul", "add", 1, "sub"],
          wrap: true,
          weight: [0.5],
          insert: [],
          remove: [],
          rewire: [],
        },
        {
          op: "solve",
          name: "acceleration",
          input: "ring",
          base: "gravity",
          limit: 8,
          tolerance: 0.01,
          update: {
            rx: ["vx", 0.875, "mul", "sum_rx", 0.125, "mul", "add"],
            ry: ["vy", 0.875, "mul", "sum_ry", 0.125, "mul", "add"],
          },
          output: [
            ["u", "rx", "vx", "sub", 0.01, "mul", "add"],
            ["v", "ry", "vy", "sub", 0.01, "mul", "add"],
          ],
        },
      ]);
      for (const key of ["gravity", "history", "ring"])
        assert.ok(graph.nodes["gpu/acceleration"].dependencies.includes("gpu/" + key));
      assert.ok(graph.nodes["gpu/ring"].dependencies.includes("gpu/history"));
    } else if (heap) {
      assert.deepEqual(passes.slice(6), [
        {
          op: "heap",
          name: "history",
          update: [
            ["hx", "vx", "add", 0.5, "mul"],
            ["hy", "vy", "add", 0.5, "mul"],
          ],
          live: [],
        },
        {
          op: "edges",
          name: "ring",
          capacity: 200000,
          degree: [2],
          target: ["index", "ordinal", 2, "mul", "add", 1, "sub"],
          wrap: true,
          weight: [0.5],
        },
        {
          op: "iterate",
          name: "acceleration",
          input: "ring",
          heap: "history",
          base: "gravity",
          rounds: 3,
          seed: ["index", -1, "gt"],
          enqueue: "neighbors",
          update: [
            ["hx", "sx", "add", 0.5, "mul"],
            ["hy", "sy", "add", 0.5, "mul"],
          ],
          output: [
            ["u", "hx", "vx", "sub", 0.01, "mul", "add"],
            ["v", "hy", "vy", "sub", 0.01, "mul", "add"],
          ],
          keep: [],
        },
      ]);
      for (const key of ["gravity", "history", "ring"])
        assert.ok(graph.nodes["gpu/acceleration"].dependencies.includes("gpu/" + key));
    }
    if (dynamic) {
      assert.deepEqual(passes[6], {
        op: "arena",
        name: "jobs",
        input: "gravity",
        capacity: 100000,
        filter: ["u", "u", "mul", "v", "v", "mul", "add", 0, "gt"],
        length: [],
        fields: { fx: ["u"], fy: ["v"] },
      });
      assert.deepEqual(passes[7], {
        op: "dispatch",
        name: "acceleration",
        input: "jobs",
        steps: [
          { mul: ["ax", "fx", 8] },
          { mul: ["ay", "fy", 8] },
          { store: ["index", "ax", "ay"] },
        ],
      });
    }
  } else if (tree) {
    assert.deepEqual(
      passes.map((p) => p.op),
      ["histogram", "scan", "scatter", "reduce", "barnes_hut"]
    );
    assert.equal(passes[0].depth, 7);
    assert.equal(passes[4].theta, 0.6);
    assert.equal(passes[4].strength, 8);
    assert.equal(passes[4].softening, 48);
  } else {
    assert.deepEqual(
      passes.map((p) => p.op),
      ["deposit", "gravity", "sample", "kernel", "kernel"]
    );
    assert.equal(d.graph.spacing, 32);
    assert.equal(passes[1].strength, 8);
    assert.equal(passes[1].softening, 48);
  }
  for (let k = 1; k < (heap ? 6 : passes.length); k++)
    assert.ok(
      graph.nodes["gpu/" + passes[k].name].dependencies.includes("gpu/" + passes[k - 1].name)
    );
  const bin = path.join(root, "build/program"),
    maxBuffer = 16 * 1024 * 1024;
  const snapshot = execFileSync(bin, ["--snapshot", "0"], { maxBuffer });
  const base = snapshot.length - 1600000;
  if (heap) capture_particles(bin, snapshot, maxBuffer);
  if (cycles) {
    // Measure the native fixed-step loop separately from IPC presentation.
    const budget = execFileSync(bin, ["--budget", "1800", "60"], { encoding: "utf8" });
    assert.match(budget, /population=100000 frames=1800 /);
    console.log("Native frame budget", budget);
    if (process.env.HUSHC_SCREEN)
      writeFileSync(path.join(process.env.HUSHC_SCREEN, "budget.txt"), budget);
  }
  if (typed) verify_typed(bin, snapshot, base, maxBuffer);
  else if (heap) verify_history(bin, snapshot, base, maxBuffer);
  if (tree) verify_tree_field(bin, snapshot, base, maxBuffer);
  const probes = [
    [32, 96],
    [128, 352],
    [48, 616],
  ];
  const positions = Array.from(
    { length: 100000 },
    (_, i) => probes[i] ?? [480 + 2 * (i % 400), 100 + 2 * Math.floor(i / 400)]
  );
  positions.forEach(([x, y], i) =>
    [x, y, 0, 0].forEach((v, k) => snapshot.writeFloatLE(v, base + 16 * i + 4 * k))
  );
  const { rows, accepted_nodes, direct_pairs } = JSON.parse(
    execFileSync(bin, ["--resume", "1"], { input: snapshot, maxBuffer })
  );
  if (tree) {
    console.log("Tree interactions", accepted_nodes, direct_pairs);
    assert.ok(accepted_nodes > 0 && direct_pairs > 0 && accepted_nodes + direct_pairs < 100000000);
  }
  const checks = probes.map(([x, y], i) => {
    let ax = 0,
      ay = 0;
    for (const [u, v] of positions) {
      const dx = u - x,
        dy = v - y;
      const scale = 8 / Math.pow(dx * dx + dy * dy + 48 * 48, 1.5);
      ax += dx * scale;
      ay += dy * scale;
    }
    const gpu = [rows[i][2] * 3600, rows[i][3] * 3600];
    const relative = Math.hypot(gpu[0] - ax, gpu[1] - ay) / Math.hypot(ax, ay);
    console.log(tree ? "Direct vs tree" : "Direct vs mesh", i, ax, ay, gpu, relative);
    assert.ok(relative < 0.01);
    return { direct: [ax, ay], gpu, relative };
  });
  if (process.env.HUSHC_SCREEN)
    writeFileSync(
      path.join(process.env.HUSHC_SCREEN, "accuracy.json"),
      JSON.stringify(checks, null, 2)
    );
}

async function launch(compile = false) {
  gateway = new Gateway(root);
  gateway.state = "ready";
  gateway.open_preview = (project) => open_preview(gateway, project);
  if (compile) {
    gateway.url = "http://127.0.0.1:18085";
    gateway.router_key = "local";
    if (!process.env.HUSHC_REPLAY_RESPONSE)
      assert.ok(
        (await (await fetch(gateway.url + "/v1/models")).json()).data.some(
          (entry) => entry.id === model
        )
      );
    const request = gateway.request.bind(gateway);
    let calls = 0;
    gateway.request = async (...args) => {
      if (args[0] === "/v1/chat/completions") calls++;
      const result =
        process.env.HUSHC_REPLAY_RESPONSE && args[0] === "/v1/chat/completions"
          ? {
              choices: [
                { message: { content: readFileSync(process.env.HUSHC_REPLAY_RESPONSE, "utf8") } },
              ],
            }
          : await request(...args);
      if (particles && process.env.HUSHC_SCREEN && result.choices)
        writeFileSync(
          path.join(process.env.HUSHC_SCREEN, "model-" + calls + ".json"),
          result.choices[0].message.content
        );
      return result;
    };
    await command("/hushc build");
    assert.ok(calls > 0);
    if (process.env.HUSHC_METAL_TEST) {
      const graph = JSON.parse(readFileSync(path.join(root, ".hush/graph.json")));
      assert.equal(graph.graphics.target.format, "Bgra8Unorm");
      if (collisions) {
        const d = graph.graphics.draws[0].Particles;
        assert.equal(d.buffers.position_velocity.elements, 100000);
        if (process.env.HUSHC_WEIGHTED) {
          assert.deepEqual(d.collections, [
            { name: "light", count: 50000, mass: 1 },
            { name: "heavy", count: 50000, mass: 2, end_mass: 3 },
          ]);
          assert.deepEqual(
            d.host_program.map((b) => b[0][0]),
            [0, 1, 3, 3]
          );
          assert.deepEqual(
            d.graph.passes.map((p) => p.name),
            ["lift", "acceleration"]
          );
        }
        if (!mesh && !forces) {
          const bin = path.join(root, "build/program");
          const maxBuffer = 16 * 1024 * 1024;
          capture_particles(bin, execFileSync(bin, ["--snapshot", "0"], { maxBuffer }), maxBuffer);
        }
        if (mesh) verify_mesh(d, graph);
        if (forces) {
          assert.deepEqual(d.collections, [
            { name: "light", count: 50000, mass: 1 },
            { name: "heavy", count: 50000, mass: 3, end_mass: 4 },
          ]);
          assert.equal(d.kernels.length, 3);
          assert.ok(graph.nodes["compute/collide"].dependencies.includes("compute/forces"));
          verify_forces();
        }
        assert.equal(d.buffers.speed_per_second, 36);
        assert.equal(d.partition.cell_pixels, Number(process.env.HUSHC_CELL ?? 3));
        assert.deepEqual(d.collisions, { radius: 1, restitution: continuous ? 0.92 : 1 });
        assert.ok(graph.nodes["graphics/preview"].dependencies.includes("compute/collide"));
        assert.ok(graph.nodes["compute/partition"].dependencies.includes("buffer/ping_pong"));
      } else if (particles) {
        const d = graph.graphics.draws[0].Dispatch;
        assert.equal(d.output.elements, 100000);
        assert.ok(graph.nodes["graphics/preview"].dependencies.includes("compute/map"));
        assert.ok(graph.nodes["compute/map"].dependencies.includes("buffer/instances"));
        console.log(JSON.stringify(d));
      } else {
        assert.deepEqual(
          graph.graphics.draws.map((draw) => Object.keys(draw)[0]),
          ["Rect", "Disks"]
        );
        assert.ok(graph.nodes["fn/scene_draw"].dependencies.includes("graphics/preview"));
      }
      const ir = execFileSync(process.env.HUSHC_BIN, ["inspect", root, "--ir"], {
        encoding: "utf8",
      });
      assert.match(ir, /graphics\/preview/);
      if (process.env.HUSHC_SCREEN)
        writeFileSync(path.join(process.env.HUSHC_SCREEN, "preview.ir"), ir);
    }
    if (process.env.HUSHC_SCREEN) {
      for (const file of ["Canvas.md", ".hush/hushc.lock", ".hush/graph.json", ".hush/run.s"])
        copyFileSync(
          path.join(root, file),
          path.join(process.env.HUSHC_SCREEN, path.basename(file))
        );
    }
    console.log(
      process.env.HUSHC_REPLAY_RESPONSE ? "Replayed saved model response" : "English build",
      model,
      calls,
      "requests, daemon",
      gateway.compiler_daemon.pid
    );
  }
  gateway.request = async () => assert.fail("unexpected model request");
  await select("Start or resume");
  await select("Open preview");
  for (let i = 0; i < 100 && !BrowserWindow.getAllWindows()[0]?.isVisible(); i++) await delay(50);
  await command("/hushc preview");
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  const [panel] = BrowserWindow.getAllWindows();
  assert.ok(panel.isVisible());
  // Optional for foreground benchmarks on macOS, where an occluded panel
  // deliberately stops requesting frames. Applies only to this test window.
  if (process.env.HUSHC_PIN_PREVIEW === "1") panel.setAlwaysOnTop(true);
  return (code) => panel.webContents.executeJavaScript(code);
}
async function until(run, condition) {
  for (let i = 0; i < 100; i++) {
    if (await run(condition)) return;
    await delay(80);
  }
  assert.fail(await run("document.body.innerText"));
}
async function exercise_surface(run, restoredTick = 0) {
  const [panel] = BrowserWindow.getAllWindows();
  panel.focus();
  const duration = Number(process.env.HUSHC_MEASURE_MS ?? (particles ? 10000 : 5000));
  assert.ok(Number.isSafeInteger(duration) && duration >= 1000);
  const stats = await run(`new Promise(resolve => {
    const c = document.querySelector("canvas");
    const initialSync=Number(c.dataset.sync||0);
    let lastSerial;const stamps = [], ticks = [], probes=[],changes=[];let artifact=document.querySelector("#id").textContent;
    const started = performance.now();
    let hidden = document.hidden;
    const visibility = () => { hidden ||= document.hidden; };
    document.addEventListener("visibilitychange", visibility);
    const tick = document.querySelector("#tick");
    // Both CPU draws and completed isolated-world VideoFrame transfers
    // publish the presented tick here once per frame.
    const observer = new MutationObserver(() => {
      const id=document.querySelector("#id").textContent;
      if(artifact!==id){changes.push({id,index:stamps.length,tick:Number(tick.textContent.split(" ")[1]),gap:performance.now()-stamps.at(-1)});artifact=id;}
      lastSerial=Number(c.dataset.nativeFrame);stamps.push(performance.now());
      if(c.dataset.probe)probes.push(JSON.parse(c.dataset.probe));
      ticks.push(Number(tick.textContent.split(" ")[1]));
    });
    observer.observe(tick, {childList:true});
    setTimeout(() => {
      observer.disconnect();
      document.removeEventListener("visibilitychange", visibility);
      const elapsed = stamps.at(-1) - stamps[0];
      const windowMs = performance.now() - started;
      const intervals=stamps.slice(1).map((v,i)=>v-stamps[i]);const gaps=intervals.slice().sort((a,b)=>a-b);
      for(const c of changes) c.following=stamps[c.index+1]-stamps[c.index];
      const skipped=ticks.slice(1).reduce((sum,t,i)=>sum+Math.max(0,t-ticks[i]-1),0);
      resolve({
        size:[c.width,c.height], transport:c.dataset.transport, vertices:c.dataset.vertices,synced:Number(c.dataset.sync||0)-initialSync, draws:stamps.length, hidden, windowMs, windowFps:1000*stamps.length/windowMs,
        lastSerial,changes,intervals,elapsed, fps:1000*(stamps.length-1)/elapsed, ticksPerSecond:1000*(ticks.at(-1)-ticks[0])/elapsed,
        intervalP95Ms:gaps[Math.floor(gaps.length*.95)],intervalP99Ms:gaps[Math.floor(gaps.length*.99)],
        maxIntervalMs:gaps.at(-1),longIntervals:gaps.filter(t=>t>25).length,skipped,
        stalls:stamps.flatMap((v,i)=>i&&v-stamps[i-1]>25?[[ticks[i],+(v-stamps[i-1]).toFixed(2)]]:[]),
        uniqueTicks:new Set(ticks).size,probes,ticks,firstTick:ticks[0],lastTick:ticks.at(-1)
      });
    }, ${duration});
  })`);
  const probes = stats.probes;
  const ticks = stats.ticks;
  delete stats.ticks;
  delete stats.probes;
  console.log("Presentation", JSON.stringify({ ...stats, intervals: undefined }));
  if (particles) {
    stats.pacing = frameBudget(stats.intervals, ticks[1]);
    delete stats.intervals;
    checkBudget("Metal producer", stats.pacing);
    if (collisions && process.env.HUSHC_REQUIRE_MAPPED) assert.equal(stats.vertices, "mapped");
    if (collisions && process.env.HUSHC_VERTEX_BUFFER === "copy")
      assert.equal(stats.vertices, "copy");
    if (collisions && duration >= 6000) {
      const saved = readFileSync(path.join(root, ".hush", "session"));
      const header = saved.subarray(0, saved.indexOf(10)).toString().split(" ");
      assert.equal(header[0], "session1");
      assert.equal(header[3], "false");
      stats.autosaveTick = Number(header[2]);
      assert.ok(stats.autosaveTick > 0 && stats.autosaveTick <= stats.lastTick + 2);
    }
    assert.equal(probes.length, stats.draws);
    assert.ok(stats.draws > 1);
    const times = probes
      .map(([ms, count, x, y, t, id]) => {
        assert.equal(count, 100000);
        if (!collisions) assert.equal(id, 99999);
        assert.ok(ms > 0 && Number.isFinite(x + y + t));
        return ms;
      })
      .sort((a, b) => a - b);
    if (collisions) {
      let impulses = 0;
      const times = probes
        .map(([, count, x, y, vx, vy, pairs, ms, parity], i) => {
          assert.equal(count, 100000);
          assert.ok(x >= 1 && x <= 1279 && y >= 1 && y <= 719 && Number.isFinite(vx + vy));
          assert.ok(
            pairs > 0 && pairs <= 50000 && ms > 0,
            JSON.stringify({ i, tick: ticks[i], pairs, ms })
          );
          // Restoration initializes physical bank zero at the saved logical tick.
          if ((continuous || process.env.HUSHC_PASS_TRIAL) && i > 0)
            assert.equal(parity, (probes[0][8] + ticks[i] - ticks[0]) % 2);
          else if (!continuous && !process.env.HUSHC_PASS_TRIAL)
            assert.equal(parity, (ticks[i] - restoredTick) % 2);
          impulses += pairs;
          return ms;
        })
        .sort((a, b) => a - b);
      stats.simulationMedianMs = times[Math.floor(times.length / 2)];
      stats.simulationP95Ms = times[Math.floor(times.length * 0.95)];
      stats.observedImpulses = impulses;
      if (continuous) {
        stats.contactsPerParticle = Array.from(
          { length: Math.floor(probes.length / 60) },
          (_, i) => probes.slice(i * 60, i * 60 + 60).reduce((sum, p) => sum + p[6], 0) / 6000000
        );
        const session = gateway.compiler_sessions.get(root);
        stats.trigger = session.gpuTrigger;
        console.log("Live optimization", stats.trigger, session.performance);
        if (existsSync(path.join(root, ".hush", "optimization.json"))) {
          const decision = JSON.parse(readFileSync(path.join(root, ".hush", "optimization.json")));
          assert.equal(decision.measurements.length, metalCompetitors());
          if (decision.simulation_processor) {
            const selected = decision.winner ?? decision.measurements[0].name;
            assert.equal(
              decision.simulation_processor,
              selected.includes("-cpu-simulation-")
                ? "cpu"
                : selected.includes("-cpu-passes-")
                  ? "mixed"
                  : "gpu"
            );
          }
          copyFileSync(
            path.join(root, ".hush", "optimization.json"),
            path.join(process.env.HUSHC_SCREEN, "optimization.json")
          );
        }
      }
      if (forces) {
        assert.ok(probes.every((p) => p[9] > 0));
        stats.directedPairContributions = probes.reduce((n, p) => n + p[9], 0);
      }
      assert.notDeepEqual(probes[0].slice(4, 6), probes.at(-1).slice(4, 6));
    } else {
      const random = (lane) => {
        let h = 99999 * 4 + lane + 1;
        h = Math.imul(h ^ (h >>> 16), 0x7feb352d);
        h = Math.imul(h ^ (h >>> 15), 0x846ca68b);
        return ((h ^ (h >>> 16)) >>> 8) / 16777216;
      };
      for (const [tick, probe] of [
        [stats.firstTick, probes[0]],
        [stats.lastTick, probes.at(-1)],
      ]) {
        const radius = random(0) * 248 + 12;
        const angle = random(1) * 6.283185 + ((random(2) * 0.9 + 0.25) * tick) / 60;
        assert.ok(Math.abs(probe[2] - 480 - radius * Math.cos(angle)) < 0.02);
        assert.ok(Math.abs(probe[3] - 270 - radius * Math.sin(angle)) < 0.02);
        assert.equal(probe[4], random(2));
      }
    }
    Object.assign(stats, {
      gpuMedianMs: times[Math.floor(times.length / 2)],
      gpuP95Ms: times[Math.floor(times.length * 0.95)],
      first: probes[0],
      last: probes.at(-1),
    });
    console.log("GPU timings and last vertex", JSON.stringify({ ...stats, pacing: undefined }));
    assert.deepEqual(stats.size, collisions ? [1280, 720] : [960, 540]);
    assert.equal(stats.transport, "metal");
    const sample = () =>
      run(
        "Array.from(document.querySelector('canvas').getContext('2d').getImageData(0,0,document.querySelector('canvas').width,document.querySelector('canvas').height).data).reduce((s,v,i)=>s+Number(i%4===0 && v>5),0)"
      );
    const shot = await measureDisplay(panel, stats, stats.draws, stats.lastSerial, "Metal");
    let n = 0;
    if (shot) {
      const pixels = shot.toBitmap();
      for (let i = 2; i < pixels.length; i += 4) if (pixels[i] > 5) n++;
    } else n = await sample();
    assert.ok(
      collisions ? n > 250000 && n <= 400000 : n > 45000 && n <= 100000,
      "lit pixels: " + n
    );
    assert.notDeepEqual(stats.first.slice(2, 4), stats.last.slice(2, 4));
    if (process.env.HUSHC_SCREEN) {
      writeFileSync(
        path.join(process.env.HUSHC_SCREEN, "running.png"),
        (shot ?? (await panel.webContents.capturePage())).toPNG()
      );
      writeFileSync(
        path.join(process.env.HUSHC_SCREEN, "stats.json"),
        JSON.stringify({ ...stats, lit: n, arch: process.arch, model }, null, 2)
      );
    }
    if (continuous) {
      assert.equal(stats.trigger?.reason, "contacts");
      assert.ok(stats.contactsPerParticle.at(-1) < stats.contactsPerParticle[0] * 0.5);
      assert.ok(stats.changes.length > 0);
      if (process.env.HUSHC_SWITCH_BUDGET)
        for (const { gap, following } of stats.changes)
          assert.ok(
            gap <= 16.67 && following <= 16.67,
            `Switch ${gap} ms, following ${following} ms`
          );
      for (const { index } of stats.changes)
        assert.equal(ticks[index], ticks[index - 1] + 1, "handoff skipped a tick");
    }
    assert.equal(stats.uniqueTicks, stats.draws);
    assert.equal(stats.hidden, false, "preview was hidden during the measurement");
    // Record a timing failure without skipping the independent paused
    // surface, restart and live reload checks.
    if (!(stats.windowFps >= 59 && stats.fps >= 59 && stats.ticksPerSecond >= 59)) {
      console.error("FAIL preview throughput", stats.windowFps, stats.fps, stats.ticksPerSecond);
      process.exitCode = 1;
    }
    return;
  }
  assert.deepEqual(stats.size, [640, 360]);
  assert.equal(stats.transport, transport);
  assert.ok(stats.draws > 0);
  assert.equal(stats.uniqueTicks, stats.draws, "running surfaces must represent distinct ticks");
  // Send a live command while playing. Check the gold disks reach the floor
  // and turn red using the actual presented RGBA bytes.
  await run('document.querySelector("canvas").focus()');
  for (const type of ["keyDown", "keyUp"]) panel.webContents.sendInputEvent({ type, keyCode: "T" });
  await until(
    run,
    `(() => {
    const row = document.querySelector("canvas").getContext("2d").getImageData(0,330,640,1).data;
    let red = 0;
    for(let i=0;i<row.length;i+=4) if(row[i]>200 && row[i+1]<80) red++;
    return red > 24;
  })()`
  );
  console.log("PASS keyboard twin during simulation, two grounded disks");
  if (process.env.HUSHC_SCREEN) {
    writeFileSync(
      path.join(process.env.HUSHC_SCREEN, "running.png"),
      (await panel.webContents.capturePage()).toPNG()
    );
  }
  if (process.env.HUSHC_MIN_FPS) assert.ok(stats.fps >= Number(process.env.HUSHC_MIN_FPS));
}
async function exercise_input(run, panel) {
  const wc = panel.webContents;
  const pos = await run(`(() => {
    const c = document.querySelector("canvas"), r = c.getBoundingClientRect();
    const s = Math.min(r.width/c.width,r.height/c.height);
    return {x:Math.round(r.left+r.width/2+160*s), y:Math.round(r.top+r.height/2)};
  })()`);
  const lit =
    'document.querySelector("canvas").getContext("2d").getImageData(480,30,1,1).data[0] > 100';
  assert.ok(!(await run(lit)));
  for (const type of ["mouseDown", "mouseUp"])
    wc.sendInputEvent({ type, ...pos, button: "left", clickCount: 1 });
  await until(run, lit);
  for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "Z" });
  await until(run, "!(" + lit + ")");
  // Pointer capture can restore the OS hover position on mouse-up. Position
  // the cursor again so Space tests the requested coordinate explicitly.
  wc.sendInputEvent({ type: "mouseMove", ...pos });
  for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "Space" });
  await until(run, lit);
  for (const type of ["keyDown", "keyUp"]) wc.sendInputEvent({ type, keyCode: "T" });
  await until(
    run,
    'document.querySelector("canvas").getContext("2d").getImageData(200,30,1,1).data[0] > 100'
  );
  console.log("PASS native pointer drop at x=480, Z undo, Space drop and T twin");
}
async function test() {
  tray = new Tray(path.resolve("desktop/icons/robotTemplate.png"));
  const fixture = process.env.HUSHC_PREVIEW_FIXTURE || "compiler/examples/migration/initial";
  const screen = process.env.HUSHC_SCREEN;
  if (screen) {
    const prior = path.join(screen, "Canvas.md");
    if (
      existsSync(prior) &&
      !readFileSync(prior).equals(readFileSync(path.join(fixture, "Canvas.md")))
    )
      throw Error(
        "The preview output folder contains a different project. Use a fresh HUSHC_SCREEN."
      );
    if (process.env.HUSHC_FRAME_BUDGET && existsSync(path.join(screen, "stats.json")))
      throw Error(
        "The preview output folder already contains a timing run. Use a fresh HUSHC_SCREEN."
      );
  }
  for (const file of model ? ["Canvas.md"] : ["Canvas.md", "hushc.lock"])
    copyFileSync(path.join(fixture, file), path.join(root, file));
  if (!model) execFileSync(process.env.HUSHC_BIN, ["build", root]);
  let run = await launch(Boolean(model));
  await until(run, 'document.querySelector("#state").textContent==="Running"');
  await assert.rejects(run('window.preview.request("build")'), /Unsupported/);
  await assert.rejects(
    run('window.preview.request("event down 4096 0 0")'),
    /Invalid preview event/
  );
  assert.equal(await run('document.querySelector("canvas").dataset.transport'), transport);
  if (particles) {
    if (process.env.HUSHC_PASS_TRIAL) {
      await delay(600);
      await select("Pause");
      await until(run, 'document.querySelector("#state").textContent==="Paused"');
      await select("Optimize in background");
      await gateway.compiler_daemon.optimizing;
      const result = await select("Optimization status");
      assert.match(result, /^(Promoted|Retained)/);
      const file = path.join(root, ".hush", "optimization.json");
      const report = JSON.parse(readFileSync(file));
      assert.equal(report.measurements.length, metalCompetitors());
      assert.ok(report.measurements.some((m) => m.name.startsWith("metal-cpu-passes-")));
      for (const m of report.measurements) {
        assert.notEqual(m.rejected, "checkpoint", m.name + " changed the probe checkpoint");
      }
      copyFileSync(file, path.join(process.env.HUSHC_SCREEN, "optimization.json"));
      await select("Resume");
      await until(run, 'document.querySelector("#state").textContent==="Running"');
      await delay(900);
      await exercise_surface(run);
      await select("Save and stop");
      return;
    }
    if (continuous) {
      if (process.env.HUSHC_NATIVE_PRESENT === "1") {
        await select("Pause");
        await until(run, 'document.querySelector("#state").textContent==="Paused"');
        const before = await run('document.querySelector("#tick").textContent');
        const [view] = BrowserWindow.getAllWindows();
        view.setSize(910, 670);
        await delay(180);
        assert.equal(await run('document.querySelector("#tick").textContent'), before);
        await select("Resume");
        await until(run, 'document.querySelector("#state").textContent==="Running"');
        await delay(150);
        assert.notEqual(await run('document.querySelector("#tick").textContent'), before);
        console.log("PASS native pause, resize and resume");
      }
      await run('document.querySelector("#adaptive").click()');
      await until(run, 'document.querySelector("#adaptive").getAttribute("aria-pressed")==="true"');
      await exercise_surface(run);
      await select("Save and stop");
      console.log("PASS continuous Metal state and throughput");
      return;
    }
    await delay(1200);
    if (!process.env.HUSHC_TUNE_FIRST) await exercise_surface(run);
  } else if (process.env.HUSHC_PREVIEW_FIXTURE) {
    await run(
      'document.querySelector("input").value="drop 310";document.querySelector("form").requestSubmit()'
    );
    await until(
      run,
      'document.querySelector("output").textContent.includes("Applied drop") && !document.querySelector("#pause").disabled'
    );
  }
  if (!particles && process.env.HUSHC_SURFACE_TEST) await exercise_surface(run);
  if (model) {
    const pid = gateway.compiler_daemon.pid;
    await Promise.all([command("/hushc test"), select("Pause")]);
    assert.equal(gateway.compiler_daemon.pid, pid);
    console.log("Offline test while pausing, daemon", pid);
  } else await select("Pause");
  assert.match(await select("Save checkpoint"), /paused true/);
  await until(run, 'document.querySelector("#state").textContent==="Paused"');
  const [panel] = BrowserWindow.getAllWindows();
  if (process.env.HUSHC_SURFACE_TEST) await exercise_input(run, panel);
  const captureState = async () =>
    (
      await gateway.compiler_sessions.get(root).request(["graphics"], gateway.controller.signal)
    ).draws.subarray(48);
  const savedState = collisions ? await captureState() : null;
  // Particle pixels cannot reveal a lost velocity history after live reload.
  const readHeap = () => {
    const data = readFileSync(path.join(root, ".hush", "session"));
    return data.subarray(
      data.length - 64 - (cycles ? 7200008 : nested ? 6800004 : typed ? 5200000 : 3200000),
      data.length - 64 - 1600000
    );
  };
  const savedHeap = heap ? readHeap() : null;
  if (nested) {
    const driverBytes = cycles ? 2000004 : 1600000;
    assert.equal(savedHeap.length, driverBytes + 3600004);
    if (cycles) assert.equal(savedHeap.readUInt32LE(0), 100000);
    assert.equal(savedHeap.readUInt32LE(driverBytes + 2000000), 2);
    for (let i = 1; i < 100000; i++)
      assert.equal(savedHeap.readUInt32LE(driverBytes + 20 * i + 4), i + 1);
  } else if (typed) {
    assert.equal(savedHeap.length, 3600000);
    for (let i = 1; i < 100000; i++) assert.equal(savedHeap.readUInt32LE(i * 20 + 8), i);
  } else if (heap) {
    for (let i = 0; i < 100000; i++) assert.ok(savedHeap.readFloatLE(16 * i + 8) > 0);
  }
  if (collisions) {
    assert.equal(savedState.length, 100000 * 16);
    let energy = 0;
    for (let i = 0; i < savedState.length; i += 16) {
      const x = savedState.readFloatLE(i),
        y = savedState.readFloatLE(i + 4);
      assert.ok(x >= 1 && x <= 1279 && y >= 1 && y <= 719);
      const mass = forces && i >= 50000 * 16 ? 3 + (i / 16 - 50000) / 49999 : 1;
      energy +=
        (mass * (savedState.readFloatLE(i + 8) ** 2 + savedState.readFloatLE(i + 12) ** 2)) / 2;
    }
    const initial = ((forces ? 225000 : 100000) * (36 / 60) ** 2) / 2;
    const drift = Math.abs(energy - initial) / initial;
    console.log("Kinetic energy", energy, "relative change", (energy - initial) / initial);
    if (forces || mesh) assert.ok(energy > 0 && Number.isFinite(energy));
    else assert.ok(drift < 0.0001);
  }
  // Native presentation bypasses the DOM canvas. Read the paused drawable
  // in BGRA order and compare against the same CPU surface as the canvas path.
  const nativePixels = () => presenter(BrowserWindow.getAllWindows()[0])?.pixels();
  let cpuImage;
  if (process.env.HUSHC_METAL_TEST) {
    const cpu = await gateway.compiler_sessions
      .get(root)
      .request(["surface"], gateway.controller.signal);
    const bgra = nativePixels();
    const gpu = bgra
      ? bgra.map((v, i) => (i % 2 === 0 ? bgra[i ^ 2] : v))
      : await run(
          'Array.from(document.querySelector("canvas").getContext("2d").getImageData(0,0,document.querySelector("canvas").width,document.querySelector("canvas").height).data)'
        );
    const tolerance = particles && !collisions ? 2 : 0;
    const mismatches = gpu.reduce(
      (sum, byte, i) => sum + Number(Math.abs(byte - cpu.rgba[i]) > tolerance),
      0
    );
    console.log("Metal vs CPU", mismatches, "differing bytes of", cpu.rgba.length);
    assert.equal(gpu.length, cpu.rgba.length);
    if (particles) {
      assert.ok(collisions ? mismatches === 0 : mismatches < 3000);
      cpuImage = cpu.rgba;
    } else assert.equal(mismatches, 0);
  }
  const check_window = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i++) await delay(50);
    assert.ok(condition(), String(condition));
  };
  await run('document.querySelector("#maximize").click()');
  await check_window(() => panel.isMaximized());
  await run('document.querySelector("#maximize").click()');
  await check_window(() => !panel.isMaximized());
  await run('document.querySelector("#minimize").click()');
  await check_window(() => panel.isMinimized());
  await open_preview(gateway, root);
  await check_window(() => !panel.isMinimized());
  if (!particles && process.env.HUSHC_SCREEN) {
    await delay(350);
    writeFileSync(
      path.join(process.env.HUSHC_SCREEN, "preview.png"),
      (await panel.webContents.capturePage()).toPNG()
    );
  }
  const image = 'document.querySelector("canvas").toDataURL()';
  const pausedFrame = async () => nativePixels()?.toString("base64") ?? (await run(image));
  let frame = await pausedFrame();
  const tick = await run('document.querySelector("#tick").textContent');
  const pausedPixels = nativePixels();
  if (pausedPixels)
    assert.ok(
      new Set(
        new Uint32Array(pausedPixels.buffer, pausedPixels.byteOffset, pausedPixels.length / 4)
      ).size > 1
    );
  else
    assert.ok(
      await run(
        '(()=>{const c=document.querySelector("canvas");return new Set(new Uint32Array(c.getContext("2d").getImageData(0,0,c.width,c.height).data.buffer)).size>1})()'
      )
    );
  if (process.env.HUSHC_OPTIMIZE) {
    if (model) await select("Reload published build");
    const before = gateway.compiler_sessions.get(root);
    const baseline = before.pid;
    const pid = gateway.compiler_daemon.pid;
    await select("Optimize in background");
    assert.ok(gateway.compiler_daemon.optimizing);
    assert.match(await select("Save checkpoint"), /paused true/);
    const pending = gateway.compiler_daemon.optimizing;
    if (!particles && process.env.HUSHC_PREVIEW_FIXTURE) {
      await delay(350);
      await command("/hushc input drop 400");
      await until(run, image + "!==" + JSON.stringify(frame));
      frame = await run(image);
      assert.equal(before.pid, baseline);
      console.log("Applied new input to original worker during benchmark", baseline);
    }
    await pending;
    const result = await select("Optimization status");
    console.log("Optimization decision", result);
    assert.match(result, /^(Promoted|Retained)/);
    if (model) assert.equal(gateway.compiler_daemon.pid, pid);
    const report = JSON.parse(readFileSync(path.join(root, ".hush", "optimization.json"), "utf8"));
    if (collisions) {
      assert.equal(report.specialized, report.measurements[6].name);
      assert.ok(report.workload.count > 0);
      assert.equal(report.synthesized, report.measurements[5].name);
      assert.equal(report.pilot_ns.length, 5);
      assert.ok(report.adapter && report.measurements.every((m) => m.name.startsWith("metal-")));
      if (process.env.HUSHC_SCREEN)
        writeFileSync(
          path.join(process.env.HUSHC_SCREEN, "optimization.json"),
          JSON.stringify(report, null, 2)
        );
    }
    console.log("Measurements", JSON.stringify(report));
    if (process.env.HUSHC_REQUIRE_PROMOTION)
      assert.ok(report.winner, "Expected a promoted artifact");
    assert.equal(report.measurements.length, metalCompetitors());
    assert.equal(before.pid !== baseline, Boolean(report.winner));
    if (report.winner)
      await until(
        run,
        'document.querySelector("#id").textContent==="' + report.candidate.slice(0, 16) + '"'
      );
    assert.ok((await pausedFrame()) === frame, "Paused preview pixels changed");
    assert.equal(await run('document.querySelector("#tick").textContent'), tick);
    await command("/hushc verify");
    const info = await command("/hushc optimization");
    assert.equal(info.choices[0].message.content, result);
  }
  await run('setTimeout(() => document.querySelector("#close").click(), 0); void 0');
  await check_window(() => panel.isDestroyed());
  assert.ok(gateway.compiler_sessions.has(root));
  await gateway.stop();
  run = await launch();
  await until(run, 'document.querySelector("#state").textContent==="Paused"');
  assert.ok((await pausedFrame()) === frame, "Paused preview pixels changed");
  assert.equal(await run('document.querySelector("canvas").dataset.transport'), transport);
  assert.equal(await run('document.querySelector("#tick").textContent'), tick);
  if (collisions)
    assert.ok(savedState.equals(await captureState()), "particle checkpoint changed on restart");
  assert.match(await select("Reload published build"), /Reload committed/);
  await run('document.querySelector("#reload").click()');
  await until(
    run,
    'document.querySelector("output").textContent.includes("Reload committed") && !document.querySelector("#pause").disabled'
  );
  if (process.env.HUSHC_METAL_TEST) {
    if (collisions)
      assert.ok(savedState.equals(await captureState()), "particle state changed on reload");
    if (heap) {
      assert.match(await select("Save checkpoint"), /paused true/);
      assert.ok(savedHeap.equals(readHeap()), "persistent heap changed on restart or reload");
      console.log("PASS persistent heap unchanged across restart and live reload");
      if (typed) console.log("PASS byte-identical records and persistent links", savedHeap.length);
    }
    // Exercise the same downgrade the preload requests if a VideoFrame
    // could not be presented. It must keep this worker and its pixels.
    const session = gateway.compiler_sessions.get(root);
    const pid = session.pid;
    await run('window.preview.request("fallback").then(()=>{})');
    await until(run, 'document.querySelector("canvas").dataset.transport==="shared"');
    assert.equal(session.pid, pid);
    if (particles) {
      const pixels = await run(
        'Array.from(document.querySelector("canvas").getContext("2d").getImageData(0,0,document.querySelector("canvas").width,document.querySelector("canvas").height).data)'
      );
      assert.ok(pixels.every((v, i) => v === cpuImage[i]));
    } else assert.ok((await pausedFrame()) === frame, "Paused preview pixels changed");
    console.log("PASS CPU fallback preserved paused pixels and PID", pid);
  }
  if (process.env.HUSHC_TUNE_FIRST) {
    const [fallback] = BrowserWindow.getAllWindows();
    fallback.close();
    await check_window(() => fallback.isDestroyed());
    await select("Open preview");
    const [optimized] = BrowserWindow.getAllWindows();
    optimized.setAlwaysOnTop(true);
    run = (code) => optimized.webContents.executeJavaScript(code);
    await until(run, 'document.querySelector("#state")?.textContent==="Paused"');
  }
  await select("Resume");
  await until(run, 'document.querySelector("#state").textContent==="Running"');
  if (process.env.HUSHC_TUNE_FIRST) {
    await delay(1200);
    await exercise_surface(run, Number(tick.split(" ")[1]));
  }
  if (process.env.HUSHC_TEST_REGRESSION) {
    const session = gateway.compiler_sessions.get(root);
    const profile = session.gpuProfile;
    assert.ok(profile?.monitor?.previousMs);
    const oldPid = session.pid;
    assert.match(await select("Pause"), /paused true/);
    const state = await captureState();
    // Inject timing only. The supervisor performs a real live replacement.
    let action;
    for (let i = 0; i < 240 && !action; i++)
      action = await observeMetal(gateway, root, session, {
        metal: true,
        id: profile.id.slice(0, 16),
        tick: 1e7 + i,
        simulation: [0, 100],
      });
    assert.equal(action, "revertPlan");
    assert.notEqual(session.pid, oldPid);
    assert.ok(state.equals(await captureState()));
    const report = JSON.parse(readFileSync(path.join(root, ".hush", "optimization.json")));
    assert.ok(session.label.includes(report.parent.slice(0, 16)));
    console.log("PASS injected Metal regression restored parent and exact state", session.label);
    let retune;
    // Skip the warmup and cooldown in wall-clock time only. A real daemon
    // comparison must start when the new workload crosses the threshold.
    // Allow a partially filled first window followed by three full ones.
    for (let i = 0; i < 1900 + 4 * 60 && !retune; i++) {
      retune = await observeMetal(gateway, root, session, {
        metal: true,
        id: report.parent.slice(0, 16),
        tick: 2e7 + i,
        instances: 100000,
        simulation: [i < 1900 ? 1000 : 10000, 0.25],
      });
    }
    assert.equal(retune, "tune");
    assert.ok(gateway.compiler_daemon.optimizing);
    await gateway.compiler_daemon.optimizing;
    assert.match(session.performance, /^(Promoted|Retained)/);
    assert.ok(state.equals(await captureState()));
    const replay = JSON.parse(readFileSync(path.join(root, ".hush", "optimization.json")));
    assert.ok(replay.tick > report.tick && replay.measurements.length === metalCompetitors());
    writeFileSync(
      path.join(process.env.HUSHC_SCREEN, "metal-retune.json"),
      JSON.stringify(replay, null, 2)
    );
    console.log("PASS injected drift ran live comparison", replay.synthesized, replay.winner);
  }
  await select("Save and stop");
  assert.equal(gateway.compiler_sessions.size, 0);
  await until(run, 'document.querySelector("#state").textContent==="Stopped"');
  assert.ok(await run('document.querySelectorAll(".window-actions button:enabled").length===3'));
  console.log(
    "PASS",
    process.arch,
    tick,
    "identical paused pixels after restart, reload and resume"
  );
}
app
  .whenReady()
  .then(test)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    tray?.destroy();
    await gateway?.stop();
    rmSync(root, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  });
