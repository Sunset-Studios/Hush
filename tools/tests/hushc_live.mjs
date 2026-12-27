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

try {
  if (native) {
    assert.equal(process.platform, "darwin");
    assert.equal(process.arch, "arm64");
  }
  for (const name of ["Application.md", "Examples.md"]) {
    await cp(path.join("compiler/examples/bounds", name), path.join(project, name));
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
} finally {
  await gateway.stop();
  await rm(root, { recursive: true, force: true });
}
