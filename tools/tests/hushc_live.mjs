import { automatic_test, regions_test, synthesis_test } from "./hushc_live_synthesis.mjs";
import { goal_test } from "./hushc_live_ember.mjs";
import { grid_test } from "./hushc_live_grid.mjs";
import { energy_test } from "./hushc_live_brief.mjs";
import { tidepool_test } from "./hushc_live_tidepool.mjs";
import { solstice_test } from "./hushc_live_solstice.mjs";
import { frame_test } from "./hushc_live_frame.mjs";
import { sah_test } from "./hushc_live_sah.mjs";
import { bvh_test } from "./hushc_live_bvh.mjs";
import { spatial_test } from "./hushc_live_index.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Gateway } from "../../desktop/gateway.js";

const root = await mkdtemp(path.join(tmpdir(), "hushc-live-"));
const project = path.join(root, "specs");
const gateway = new Gateway(path.join(root, "gateway"));
const native = !process.argv.includes("--emit");
const endpoint = "http://127.0.0.1:18085";
const model = "qwen2.5-coder-3b";

async function run() {
  if (native) {
    assert.equal(process.platform, "darwin");
    assert.equal(process.arch, "arm64");
  }
  const models = await (await fetch(endpoint + "/v1/models")).json();
  assert.ok(models.data.some((entry) => entry.id === model));
  if (process.argv.includes("--direct")) {
    gateway.url = endpoint;
    gateway.router_key = "local";
    gateway.state = "ready";
  } else {
    await gateway.start();
    assert.equal(gateway.state, "ready", gateway.error);
    await gateway.invoke("addModel", {
      name: model,
      model: "openai/" + model,
      apiKey: "local",
      apiBase: endpoint + "/v1",
    });
  }
  if (process.env.HUSHC_SCENE === "automatic") return automatic_test(gateway, model, root);
  if (process.env.HUSHC_SCENE === "regions") return regions_test(gateway, model, root);
  if (process.env.HUSHC_SCENE === "synthesis") return synthesis_test(gateway, model, root);
  if (process.env.HUSHC_SCENE === "ember") {
    await goal_test(gateway, model, root, native, "eclipse");
    await goal_test(gateway, model, root, native, "readme");
    return goal_test(gateway, model, root, native, "ember");
  }
  if (process.env.HUSHC_SCENE === "moon") return grid_test(gateway, model, root, native);
  if (process.env.HUSHC_SCENE === "energy") return energy_test(gateway, model, root, native);
  if (process.env.HUSHC_SCENE === "tidepool") {
    await tidepool_test(gateway, model, root, native, process.argv.includes("--direct"));
    if (process.env.HUSHC_BRIEFS) await energy_test(gateway, model, root, native);
    return;
  }
  if (process.env.HUSHC_SCENE === "solstice") {
    return solstice_test(gateway, model, root, native);
  }
  for (const name of ["Application.md", "Examples.md"]) {
    await cp(path.join("compiler/examples/bounds", name), path.join(project, name));
  }
  await frame_test(gateway, model, root, native);
  await sah_test(gateway, model, root, native);
  await bvh_test(gateway, model, root, native);
  await spatial_test(gateway, model, root, native);
  const result = await gateway.invoke(
    "agent",
    {
      project,
      model,
      messages: [{ role: "user", content: native ? "/hushc build" : "/hushc emit" }],
    },
    (event) => {
      if (event.state === "status") console.log(event.label);
    },
    project
  );
  console.log(model, result.turn_usage);
  assert.ok(result.turn_usage.requests >= 2 && result.turn_usage.output > 0);
  const manifest = JSON.parse(await readFile(path.join(project, ".hush/manifest.json"), "utf8"));
  console.log(JSON.stringify(manifest));
  assert.equal(manifest.name, "bounds");
  assert.deepEqual(
    manifest.operations.map((op) => op.id),
    ["minimum"]
  );
  for (const test of [
    [17, 5, 5, 0],
    [-8, 3, -8, 0],
    [7, 7, 7, 0],
  ]) {
    assert.ok(
      manifest.operations[0].tests.some((t) => t.every((v, i) => v === test[i])),
      "missing " + test
    );
  }
  console.log(await readFile(path.join(project, ".hush/minimum.s"), "utf8"));
  if (native) {
    const exe = path.join(project, "build/bounds");
    const file = execFileSync("file", [exe], { encoding: "utf8" });
    console.log(file);
    assert.match(file, /Mach-O 64-bit executable arm64/);
    const values = [-(1n << 63n), -921n, -42n, 0n, 13n, 801n, (1n << 63n) - 1n];
    for (const a of values)
      for (const b of values) {
        const value = execFileSync(exe, ["minimum", String(a), String(b)], {
          encoding: "utf8",
          timeout: 5000,
          env: {},
        });
        assert.equal(value, String(a < b ? a : b) + "\n", a + " vs " + b);
      }
    console.log("Passed 49 independent native CLI checks, including both i64 limits.");
  }
  const records = path.join(root, "records");
  for (const name of ["Compare.md", "Readings.md"]) {
    await cp(path.join("compiler/examples/records", name), path.join(records, name));
  }
  const build = await gateway.invoke(
    "agent",
    {
      project: records,
      model,
      messages: [{ role: "user", content: native ? "/hushc build" : "/hushc emit" }],
    },
    (event) => {
      if (event.state === "status") console.log(event.label);
    },
    records
  );
  console.log("Array inference", build.turn_usage);
  assert.ok(build.turn_usage.requests >= 2 && build.turn_usage.output > 0);
  const spec = JSON.parse(await readFile(path.join(records, ".hush/manifest.json"), "utf8"));
  console.log(JSON.stringify(spec));
  assert.equal(spec.name, "records");
  const kernel = spec.arrays.find((a) => a.id === "lows");
  assert.equal(kernel.mode, "scan");
  assert.equal(kernel.helper, "minimum");
  const asm = await readFile(path.join(records, ".hush/lows.s"), "utf8");
  console.log(asm);
  assert.match(asm, /ldr x1,/);
  assert.match(asm, /str x0,/);
  assert.match(asm, /bl _hush_minimum/);
  if (native) {
    const binary = path.join(records, "build/records");
    const info = execFileSync("file", [binary], { encoding: "utf8" });
    console.log(info);
    assert.match(info, /Mach-O 64-bit executable arm64/);
    let seed = 12345;
    const inputs = [
      [],
      [0n],
      [5n, 5n, 5n],
      [(1n << 63n) - 1n, 0n, -(1n << 63n), 3n],
      [7n, 4n, 6n, -2n, 8n],
    ];
    for (const length of [...Array.from({ length: 64 }, (_, i) => i + 2), 257, 1024, 16384]) {
      inputs.push(
        Array.from({ length }, () => {
          seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
          return BigInt((seed % 201) - 100);
        })
      );
    }
    for (const values of inputs) {
      let low = values[0];
      const expected = values.map((v) => (low = v < low ? v : low));
      const result = execFileSync(binary, ["lows", "[" + values.join(",") + "]"], {
        env: {},
        encoding: "utf8",
        timeout: 5000,
      });
      assert.equal(result, "[" + expected.join(", ") + "]\n");
    }
    const run = await gateway.invoke(
      "agent",
      {
        project: records,
        model,
        messages: [{ role: "user", content: "/hushc run lows [7, 4, 6, -2, 8]" }],
      },
      undefined,
      records
    );
    assert.equal(run.turn_usage.requests, 0);
    assert.match(run.choices[0].message.content, /\[7, 4, 4, -2, -2\]$/);
    console.log(
      "Passed",
      inputs.length,
      "native prefix scans (0 to 16384 values) and cached Hush run."
    );
  }
}

try {
  await run();
} finally {
  await gateway.stop();
  await rm(root, { recursive: true, force: true });
}
