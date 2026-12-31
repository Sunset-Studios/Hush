// The only project input is the user's brief. The assertions below never enter prompts.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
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
const project = mkdtempSync(path.join(tmpdir(), "pendulum-"));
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
const original = readFileSync("compiler/examples/pendulum/Physics.md", "utf8");
async function build(name, brief) {
  writeFileSync(file("Physics.md"), brief);
  const before = turns.length;
  await command("/hushc build");
  const calls = turns.length;
  assert.ok(calls > before);
  await command("/hushc verify");
  assert.equal(calls, turns.length);
  for (const f of ["Physics.md", ".hush/hushc.lock", ".hush/graph.json", "build/program"])
    copyFileSync(file(f), path.join(out, name + "-" + path.basename(f)));
}
assert.equal(process.arch, "arm64");
assert.equal(process.platform, "darwin");
assert.deepEqual(readdirSync(project), []);
await build("initial", original);
const run = (...args) => execFileSync(binary, args, { cwd: project, timeout: 15000 });
const state = (n, ...commands) => JSON.parse(run("--state", String(n), ...commands));
const row = (s, id) =>
  Object.fromEntries(s.fields.map((field, i) => [field, s.rows[s.ids.indexOf(id)][i]]));
const links = [
  ["arm", "pivot", "bob"],
  ["link", "bob", "bead"],
];
function check(s) {
  assert.deepEqual(s.links, links);
  for (const [id, a, b] of links) {
    const p = row(s, a),
      q = row(s, b);
    assert.equal(row(s, id).length, 80);
    assert.ok(Math.abs(Math.hypot(p.x - q.x, p.y - q.y) - 80) < 0.01);
  }
  for (const [id, x, y] of [
    ["pivot", 100, 80],
    ["bumper", 380, 210],
  ]) {
    assert.ok(s.fixed.includes(id));
    assert.deepEqual([row(s, id).x, row(s, id).y], [x, y]);
  }
}
const initial = state(0);
assert.deepEqual(initial.ids.slice(0, 3), ["bob", "bead", "ball"]);
check(initial);
assert.equal(row(initial, "bob").y, 80);
assert.ok(row(state(15), "bob").y > 80);
assert.ok(row(state(40), "ball").vy > 0 && row(state(45), "ball").vy < 0);
const checkpoint = run("--snapshot", "45", "push 3");
const expected = state(60, "push 3");
check(expected);
writeFileSync(path.join(out, "tick45.txt"), checkpoint);
const player = spawn(binary, ["--live"], { cwd: project });
let terminal = "";
player.stderr.on("data", (chunk) => {
  terminal = (terminal + chunk).slice(-50000);
});
async function waitFor(pattern) {
  for (let i = 0; i < 150; i++) {
    if (pattern.test(terminal)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(terminal.slice(-500));
}
let resumed;
try {
  await waitFor(/7 records \| tick [1-9]/);
  player.stdin.write("pause\n");
  const revised = original
    .replace(/(- bob.*\n)(- bead.*\n)(- ball.*\n)/, "$3$2$1")
    .replace("- pivot", "- post at (40,260).\n- pivot");
  await build("revised", revised);
  player.stdin.write("reload\n");
  await waitFor(/Resumed 3 bodies by name at tick [1-9]/);
  await waitFor(/8 records \| tick [1-9]/);
  resumed = terminal.match(/Resumed 3 bodies by name at tick \d+/)[0];
} finally {
  player.stdin.end("quit\n");
}
const actual = JSON.parse(execFileSync(binary, ["--resume", "15"], { input: checkpoint }));
assert.deepEqual(actual.ids.slice(0, 3), ["ball", "bead", "bob"]);
assert.equal(actual.tick, 60);
check(actual);
for (const name of expected.ids) assert.deepEqual(row(actual, name), row(expected, name));
assert.ok(actual.fixed.includes("post"));
assert.deepEqual([row(actual, "post").x, row(actual, "post").y], [40, 260]);
const graph = JSON.parse(readFileSync(file(".hush/graph.json")));
for (const [id, a, b] of links)
  assert.deepEqual(
    graph.nodes["constraint/" + id].dependencies,
    ["object/" + a, "object/" + b].sort()
  );
const rgb = run("--rgb", "1");
const pixel = (x, y) => [...rgb.subarray((480 * y + x) * 3, (480 * y + x) * 3 + 3)];
assert.deepEqual(pixel(140, 80), [202, 219, 238]);
assert.deepEqual(pixel(180, 80), [255, 189, 87]);
assert.deepEqual(pixel(40, 260), [85, 215, 195]);
execFileSync(binary, ["--window", "3"], {
  env: { ...process.env, SDL_VIDEODRIVER: "dummy" },
  timeout: 15000,
});
run("--do", "step 45", "screenshot frame.png");
copyFileSync(file("frame.png"), path.join(out, "frame.png"));
const arch = execFileSync("file", [binary], { encoding: "utf8" }).trim();
assert.match(arch, /Mach-O 64-bit executable arm64/);
const stats = run("--budget", "240", "60").toString().trim();
writeFileSync(
  path.join(out, "result.json"),
  JSON.stringify({ model, calls: turns.length, arch, resumed, expected, actual, stats }, null, 2)
);
console.log("PASS", model, turns.length, resumed, stats);
