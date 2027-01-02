import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, readFile } from "node:fs/promises";
import path from "node:path";

export async function synthesis_test(gateway, model, root) {
  console.log("Hush synthesis", model, process.platform, process.arch);
  const project = path.join(root, "pairs");
  await cp("compiler/examples/pairs/Project.md", path.join(project, "Project.md"));
  const invoke = (content) =>
    gateway.invoke(
      "agent",
      { project, model, messages: [{ role: "user", content }] },
      (e) => {
        if (e.state === "status") console.log(e.label);
      },
      project
    );
  const build = await invoke("/hushc build");
  console.log(build.choices[0].message.content, build.turn_usage);
  assert.ok(build.turn_usage.requests >= 2);
  const report = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
  console.log(JSON.stringify(report));
  const verified = report.trials.filter((t) => t.median_ns !== null);
  assert.equal(new Set(verified.map((t) => t.ir)).size, 2);
  assert.equal(
    report.trials[report.winner].median_ns,
    Math.min(...verified.map((t) => t.median_ns))
  );
  const exe = path.join(project, "build/program");
  const info = execFileSync("file", [exe], { encoding: "utf8" });
  console.log(info);
  assert.match(info, /Mach-O 64-bit executable arm64/);
  for (let n = 0; n <= 256; n += 4) {
    const input = Array.from({ length: n }, (_, i) => (i * i + 7 * i + n) % 16);
    let expected = 0;
    for (let i = 0; i < n; i++) for (let j = 0; j < i; j++) if (input[i] === input[j]) expected++;
    assert.deepEqual(
      JSON.parse(
        execFileSync(exe, ["run", JSON.stringify(input)], { encoding: "utf8", timeout: 5000 })
      ),
      [expected]
    );
  }
  const cached = await invoke("/hushc build");
  assert.equal(cached.turn_usage.requests, 0);
  console.log("65 independent cases passed and Hush reused the winner", cached.turn_usage);
}

export async function regions_test(gateway, model, root) {
  console.log("Hush typed regions", model, process.platform, process.arch);
  const project = path.join(root, "rates");
  for (const file of ["Project.md", "Checks.md"])
    await cp(path.join("compiler/examples/rates", file), path.join(project, file));
  const invoke = (content) =>
    gateway.invoke(
      "agent",
      { project, model, messages: [{ role: "user", content }] },
      (e) => {
        if (e.state === "status") console.log(e.label);
      },
      project
    );
  const build = await invoke("/hushc build");
  console.log(build.turn_usage);
  assert.ok(build.turn_usage.requests >= 3);
  const report = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
  console.log(JSON.stringify(report));
  assert.deepEqual(report.probes, [
    [[3, 2, 1], [15]],
    [[2, 3, 1], [17]],
  ]);
  const { winner, trials } = report.regions.charge;
  const verified = trials.filter((t) => t.median_ns !== null);
  assert.equal(new Set(verified.map((t) => t.ir)).size, 2);
  assert.ok(verified.every((t) => t.calls >= 132));
  assert.equal(trials[winner].median_ns, Math.min(...verified.map((t) => t.median_ns)));
  const exe = path.join(project, "build/program");
  const info = execFileSync("file", [exe], { encoding: "utf8" });
  console.log(info);
  assert.match(info, /Mach-O 64-bit executable arm64/);
  for (let n = 0; n <= 256; n += 4) {
    const data = Array.from({ length: n }, (_, i) => (((i * 17 + n) % 21) - 10) / 4);
    let expected = 0;
    for (let i = 0; i < n; i++) for (let k = 1; k <= i + 1; k++) expected += k * data[i];
    assert.deepEqual(
      JSON.parse(
        execFileSync(exe, ["run", JSON.stringify(data)], { encoding: "utf8", timeout: 5000 })
      ),
      [expected]
    );
  }
  const cached = await invoke("/hushc run [1.5, 2.5]");
  assert.equal(cached.turn_usage.requests, 0);
  assert.match(cached.choices[0].message.content, /\[9(?:\.0)?\]$/);
  console.log("65 independent cases passed and Hush reused the winner", cached.turn_usage);
}

export async function automatic_test(gateway, model, root) {
  console.log("Hush automatic optimization", model, process.platform, process.arch);
  const project = path.join(root, "automatic");
  for (const file of ["Project.md", "Checks.md"])
    await cp(path.join("compiler/examples/automatic", file), path.join(project, file));
  const invoke = (content) =>
    gateway.invoke(
      "agent",
      { project, model, messages: [{ role: "user", content }] },
      (e) => {
        if (e.state === "status") console.log(e.label.slice(0, 180));
      },
      project
    );
  const build = await invoke("/hushc build");
  assert.ok(build.turn_usage.requests >= 2);
  const read = async () =>
    JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
  const original = await read();
  console.log("Original", JSON.stringify(original));
  function data(n) {
    return Array.from({ length: n }, (_, i) => (((i * 17 + n) % 21) - 10) / 4);
  }
  function oracle(values) {
    let total = 0;
    for (let i = 0; i < values.length; i++) for (let k = 1; k <= i + 1; k++) total += k * values[i];
    return total;
  }
  for (const [index, n] of [96, 192, 256, 9, 15, 21, 31].entries()) {
    const values = data(n);
    const result = await invoke("/hushc run " + JSON.stringify(values));
    assert.deepEqual(JSON.parse(result.choices[0].message.content.trim().split("\n").at(-1)), [
      oracle(values),
    ]);
    const report = await read();
    assert.equal(report.automatic.epoch, Math.floor(index / 3));
    if (index !== 3 && index !== 6) {
      assert.equal(result.turn_usage.requests, 0);
      continue;
    }
    console.log("Tuning requests", result.turn_usage.requests);
    console.log(JSON.stringify(report));
    if (index === 3) {
      assert.deepEqual(report.automatic.last.path, ["run", "charge"]);
      assert.equal(report.automatic.last.selected, "synthesized");
      assert.ok(report.automatic.last.selected_ns < report.automatic.last.baseline_ns);
      assert.equal(Object.keys(report.automatic.active).length, 1);
    }
  }
  const exe = path.join(project, "build/program");
  const info = execFileSync("file", [exe], { encoding: "utf8" });
  console.log(info);
  assert.match(info, /Mach-O 64-bit executable arm64/);
  for (let n = 0; n <= 256; n += 4) {
    const values = data(n);
    assert.deepEqual(
      JSON.parse(
        execFileSync(exe, ["run", JSON.stringify(values)], { encoding: "utf8", timeout: 5000 })
      ),
      [oracle(values)]
    );
  }
  console.log("65 independent checks passed after two native workload windows");
}
