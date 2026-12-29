import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, readFile, readdir, mkdir } from "node:fs/promises";
import path from "node:path";
import { prepare_scene, scene_path } from "../hushc_scene.mjs";

export async function scene_input(scene, project) {
  if (!process.env.HUSHC_BRIEFS) {
    const file = path.join(project, "Project.md");
    await cp(`${scene_path(scene)}/Project.md`, file);
    return file;
  }
  await prepare_scene(scene, project);
  assert.deepEqual((await readdir(project)).sort(), ["Brief.md", "Library.md"]);
  return path.join(project, "Brief.md");
}

export async function verify_plan(project, requests) {
  const lock = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
  assert.ok(requests >= Object.keys(lock).length);
  const plan = JSON.parse(lock["@plan"].code);
  console.log("Semantic plan", path.basename(project), JSON.stringify(plan));
  return plan;
}

export async function energy_test(gateway, model, root, native) {
  const project = path.join(root, "energy");
  await cp("compiler/briefs/energy/Brief.md", path.join(project, "Brief.md"));
  assert.deepEqual(await readdir(project), ["Brief.md"]);
  const invoke = (content) =>
    gateway.invoke(
      "agent",
      { project, model, messages: [{ role: "user", content }] },
      (e) => {
        if (e.state === "status") console.log(e.label);
      },
      project
    );
  const result = await invoke(native ? "/hushc rebuild" : "/hushc emit");
  const plan = await verify_plan(project, result.turn_usage.requests);
  assert.ok(plan.helpers.length >= 1);
  assert.ok(result.turn_usage.requests >= 3);
  const cached = await invoke("/hushc emit");
  assert.equal(cached.turn_usage.requests, 0);
  if (!native) return;
  const bin = path.join(project, "build/program");
  const info = execFileSync("file", [bin], { encoding: "utf8" });
  console.log(info);
  assert.match(info, /Mach-O 64-bit executable arm64/);
  for (let length = 0; length < 64; length++) {
    const values = Array.from({ length }, (_, i) => ((i * 47 + length * 13) % 103) - 51);
    const actual = execFileSync(bin, ["run", JSON.stringify(values)], {
      encoding: "utf8",
      timeout: 5000,
      env: {},
    });
    assert.deepEqual(JSON.parse(actual), [values.reduce((a, x) => a + x * x, 0)]);
  }
  console.log("Passed 64 native energy checks and a zero-request rebuild");
  if (process.env.HUSHC_EVIDENCE) {
    const dir = path.join(
      process.env.HUSHC_EVIDENCE,
      process.argv.includes("--direct") ? "direct" : "litellm",
      "energy"
    );
    await mkdir(dir, { recursive: true });
    for (const file of ["Brief.md", ".hush/hushc.lock", ".hush/run.s", "build/program"])
      await cp(path.join(project, file), path.join(dir, path.basename(file)));
  }
}
