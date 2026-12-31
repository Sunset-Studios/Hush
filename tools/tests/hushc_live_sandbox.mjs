// The only project input is the user's brief. The assertions below never enter prompts.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Gateway } from "../../desktop/gateway.js";

const out = process.env.HUSHC_EVIDENCE;
mkdirSync(out, { recursive: true });
const project = mkdtempSync(path.join(tmpdir(), "sandbox-"));
const file = (name) => path.join(project, name);
console.log("Project", project);
const binary = file("build/program");
const gateway = new Gateway(file(".gateway-cache"));
const model = process.env.HUSHC_MODEL || "qwen2.5-coder-3b";
gateway.url = "http://127.0.0.1:18085";
gateway.router_key = "local";
gateway.state = "ready";
assert.ok(
  (await (await fetch(gateway.url + "/v1/models")).json()).data.some((entry) => entry.id === model)
);
const turns = [];
const request = gateway.request.bind(gateway);
gateway.request = async (...args) => {
  const answer = await request(...args);
  if (args[0] === "/v1/chat/completions") {
    const response = answer.choices[0].message.content;
    turns.push({ messages: args[1].messages, response });
    writeFileSync(path.join(out, "turns.json"), JSON.stringify(turns, null, 2));
    console.log("Qwen", turns.length, response);
  }
  return answer;
};
async function command(content) {
  return gateway.invoke(
    "agent",
    { project, model, messages: [{ role: "user", content }] },
    (event) => {
      if (event.state === "status") console.log(event.label);
    },
    project
  );
}
process.env.HUSHC_SOURCES = path.resolve("tools/tests/hushc_sandbox_sources.json");
copyFileSync(process.env.HUSHC_BRIEF || "compiler/examples/sandbox/Canvas.md", file("Canvas.md"));
assert.deepEqual(readdirSync(project), ["Canvas.md"]);
const result = await command("/hushc build");
assert.ok(turns.length >= 4 && result.turn_usage.output > 0);
const calls = turns.length;
await command("/hushc verify");
assert.equal(turns.length, calls);
for (const name of [
  "Canvas.md",
  ".hush/hushc.lock",
  ".hush/graph.json",
  ".hush/batch.c",
  ".hush/run.ir",
  ".hush/run.s",
]) {
  copyFileSync(file(name), path.join(out, path.basename(name)));
}
copyFileSync(binary, path.join(out, "program"));
const lock = JSON.parse(readFileSync(file(".hush/hushc.lock")));
const graph = JSON.parse(readFileSync(file(".hush/graph.json")));
assert.equal(lock.batch.package, "physac");
for (const symbol of [
  "CreatePhysicsBodyCircle",
  "CreatePhysicsBodyRectangle",
  "UpdatePhysics",
  "ClosePhysics",
  "DestroyPhysicsBody",
]) {
  assert.ok(graph.nodes["extern/physac/" + symbol], symbol);
}
const opts = { cwd: project, timeout: 30000, maxBuffer: 96 * 1024 * 1024 };
const run = (...args) => execFileSync(binary, args, opts);
const scene = (...actions) => JSON.parse(run("--do", ...actions));
const active = ({ fields, rows }) =>
  rows
    .map((row) => Object.fromEntries(fields.map((key, i) => [key, row[i]])))
    .filter((r) => r.occupied);
assert.equal(lock.batch.columns.fixed_set.enabled, false);
assert.equal(lock.batch.session.steps, 10);
assert.deepEqual(lock.batch.session.configure, {});
assert.equal(active(scene("step 1")).length, 0);
assert.ok(graph.nodes["behavior/events"]);
assert.equal(active(scene("step 29")).length, 0);
assert.equal(active(scene("step 30"))[0].position_x, 160);
assert.equal(active(scene("step 60")).length, 1);
assert.deepEqual(
  active(scene("twin")).map((r) => r.position_x),
  [200, 440]
);
assert.equal(active(scene("undo")).length, 0);
const traced = spawnSync(
  binary,
  [
    "--do",
    "twin",
    "step 4",
    "undo",
    "drop 350",
    "step 4",
    "save live.sqlite",
    "step 2",
    "load live.sqlite",
    "step 1",
    "reset",
    "step 1",
  ],
  {
    ...opts,
    env: { ...process.env, HUSHC_TRACE_NATIVE: "1" },
    encoding: "utf8",
  }
);
assert.equal(traced.status, 0, traced.stderr);
assert.deepEqual(traced.stderr.trim().split(/\r?\n/), [
  "native open",
  "native create 0",
  "native create 1",
  "native release 1",
  "native create 1",
  "native close",
  "native open",
  "native create 0",
  "native create 1",
  "native close",
  "native open",
  "native close",
]);
writeFileSync(path.join(out, "lifetime.log"), traced.stderr);
const failed = spawnSync(binary, ["--do", "drop 150", "step 1", "drop 1e40", "step 1"], {
  ...opts,
  env: { ...process.env, HUSHC_TRACE_NATIVE: "1" },
  encoding: "utf8",
});
assert.ok(failed.status && failed.stderr.includes("native session failed"), failed.stderr);
assert.equal(failed.stderr.match(/native close/g)?.length, 1);
assert.equal(active(JSON.parse(traced.stdout)).length, 0);
assert.deepEqual(scene("twin", "step 4", "undo", "step 4"), scene("drop 200", "step 8"));
const ir = readFileSync(file(".hush/run.ir"), "utf8");
const asm = readFileSync(file(".hush/run.s"), "utf8");
for (const name of ["app_frame", "app_twin", "app_undo", "app_row", "scene_draw"]) {
  assert.ok(graph.nodes["fn/" + name], name);
  assert.ok(ir.includes('Label("Lfn_' + name + '")'), name);
  assert.ok(asm.includes("Lfn_" + name), name);
}
assert.match(ir, /Jump\("Lbranch_fn_app_row_/);
assert.doesNotMatch(
  readFileSync(file(".hush/main.rs"), "utf8"),
  /enum Guard|struct Rule|const RULES|const PANEL/
);
const loop = lock.behavior.program.rules.find((r) => r.event === "row");
assert.equal(loop.actions.length, 1);
assert.equal(loop.actions[0].repeat, 4);
assert.deepEqual(
  active(scene("row")).map((r) => r.position_x),
  [80, 200, 320, 440]
);
assert.equal(active(scene("row", "step 3", "undo", "step 1")).length, 3);
console.log("Native row loop", loop.actions[0]);
const start = scene("drop 320");
assert.equal(start.rows.length, 8);
assert.equal(active(start).length, 1);
const [first] = active(start);
assert.equal(first.position_x, 320);
assert.equal(first.position_y, 30);
const falling = scene("drop 320", "step 6");
const [moving] = active(falling);
assert.ok(moving.position_y > 30 && moving.position_y < 330 && !moving.isGrounded);
const grounded = scene("drop 320", "step 100");
const [contact] = active(grounded);
console.log({ first, moving, contact });
assert.ok(Math.abs(contact.position_y - 330) < 5 && contact.isGrounded);
// A symmetric overlap has no horizontal input. Only a disk-disk contact
// can separate the centers before either reaches the floor.
const pair = active(scene("drop 313", "drop 327", "step 3"));
console.log("Separation", pair);
assert.equal(pair.length, 2);
assert.ok(pair.every((body) => body.position_y > 30 && body.position_y < 100));
assert.ok(pair[0].position_x < 313 && pair[1].position_x > 327);
assert.ok(pair[1].position_x - pair[0].position_x > 18);
const saved = scene("drop 200", "step 8", "drop 400", "step 4", "save test.sqlite");
assert.deepEqual(scene("load test.sqlite"), saved);
assert.deepEqual(
  scene("load test.sqlite", "step 24"),
  scene("drop 200", "step 8", "drop 400", "step 28")
);
const drops = Array.from({ length: 8 }, (_, i) => "drop " + (40 + i * 80));
assert.equal(active(scene(...drops, "step 100")).length, 8);
const overflow = spawnSync(binary, ["--do", ...drops, "drop 123"], opts);
assert.ok(overflow.status && overflow.stderr.toString().includes("collection full"));
const pixel = (rgb, x, y) => rgb.subarray((y * 640 + x) * 3, (y * 640 + x) * 3 + 3);
for (const [count, item, tag] of [
  [6, moving, "fall"],
  [100, contact, "contact"],
]) {
  const rgb = run("--rgb", String(count), "drop 320").subarray(-640 * 360 * 3);
  const [r, g, b] = pixel(rgb, Math.floor(item.position_x), Math.floor(item.position_y));
  assert.ok(r > 190 && b < 150 && (tag === "contact" ? g < 100 : g > 130), tag);
  assert.notDeepEqual(pixel(rgb, 320, 350), pixel(rgb, 320, 5));
  writeFileSync(
    path.join(out, tag + ".ppm"),
    Buffer.concat([Buffer.from("P6\n640 360\n255\n"), rgb])
  );
}
execFileSync(binary, ["--window", "3"], {
  ...opts,
  env: { ...process.env, SDL_VIDEODRIVER: "dummy" },
});
const stats = run("--budget", "240", "60", ...drops).toString();
console.log("PASS", model, calls, stats);
writeFileSync(
  path.join(out, "result.json"),
  JSON.stringify({ model, calls, stats, falling, grounded, pair, saved }, null, 2)
);

// Ask for a second application policy entirely in English. Keep the same
// discovered library and base canvas, with no supplied record or event IR.
const base = readFileSync(file("Canvas.md"), "utf8").split("\n## Behavior")[0];
writeFileSync(file("Canvas.md"), base + `
## State
Remember a launcher with a real horizontal coordinate x starting at 120.

## Behavior
The command "launch" drops one disk at the launcher's current x,
then increases the launcher's x by 80 for the next launch.
`);
await command("/hushc build");
assert.ok(turns.length > calls);
const revisedCalls = turns.length;
await command("/hushc verify");
assert.equal(turns.length, revisedCalls);
const revised = JSON.parse(readFileSync(file(".hush/graph.json")));
assert.ok(revised.nodes["type/AppState"] && revised.nodes["fn/app_launch"]);
const one = scene("launch", "save launch.sqlite");
const two = scene("load launch.sqlite", "launch");
assert.deepEqual(active(one).map((r) => r.position_x), [120]);
assert.deepEqual(active(two).map((r) => r.position_x), [120, 200]);
assert.deepEqual(scene("launch", "launch"), two);
assert.deepEqual(scene("launch", "reset", "launch"), one);
for (const name of ["Canvas.md", ".hush/hushc.lock", ".hush/graph.json", ".hush/run.ir", ".hush/run.s", "build/program"]) {
  copyFileSync(file(name), path.join(out, "state-" + path.basename(name)));
}
console.log("PASS typed application", model, revisedCalls - calls, one.state, two.state);
