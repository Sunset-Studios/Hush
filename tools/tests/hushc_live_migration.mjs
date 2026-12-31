// The only project input is the user's brief. The assertions below never enter prompts.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  renameSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Gateway } from "../../desktop/gateway.js";

const out = path.resolve(process.env.HUSHC_EVIDENCE);
mkdirSync(out, { recursive: true });
const project = mkdtempSync(path.join(tmpdir(), "migration-"));
const file = (name) => path.join(project, name);
console.log("Project", project);
const binary = file("build/program");
let gateway = new Gateway(file(".gateway-cache"));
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
async function build(name, brief) {
  writeFileSync(file("Canvas.md"), brief);
  const before = turns.length;
  await command("/hushc build");
  const calls = turns.length;
  assert.ok(calls > before);
  await command("/hushc verify");
  assert.equal(calls, turns.length);
  for (const f of ["Canvas.md", ".hush/hushc.lock", ".hush/graph.json", "build/program"])
    copyFileSync(file(f), path.join(out, name + "-" + path.basename(f)));
}
assert.equal(process.arch, "arm64");
assert.equal(process.platform, "darwin");
assert.deepEqual(readdirSync(project), []);
const foreign = process.argv.includes("--foreign");
if (foreign) process.env.HUSHC_SOURCES = path.resolve("tools/tests/hushc_sandbox_sources.json");
const transaction = process.argv.includes("--transaction");
const schema =
  (foreign && process.argv.includes("--history")) ||
  transaction ||
  process.argv.includes("--schema");
function brief(revised) {
  if (schema && revised && !foreign)
    return `Make a 128 by 128 black canvas with two named collections.
The lamps collection contains two lamps with stable IDs green, red in that order. Initialize level to ten plus ten times the index, then add one to level each tick. Lamps are invisible.
The dots collection contains two dots with stable IDs east, west in that order. Initialize choice to the index and y to zero. Each tick set y to the previous level of the lamp selected by choice, using lamps[choice].level. Draw a white square of size 2 at x equal to the index and y equal to y. No commands.

## Migration
In lamps rename x to level. Multiply the old value by 2 and then add 5. When lamps are deleted, redirect references to green. Use tick lifetime.`;
  if (foreign)
    return (
      readFileSync("compiler/examples/sandbox/Canvas.md", "utf8")
        .split("## Behavior")[0]
        .trimEnd()
        .concat("\n")
        .replace("up to eight disks", revised ? "up to four disks" : "up to three disks") +
      (revised
        ? "Use these four stable slot IDs in order: mint, blue, red, gold."
        : "Use these three stable slot IDs in order: red, blue, gold.") +
      (schema
        ? "\n\n## Migration\nUse a long-lived native context for the entire world across ticks. Reject deletion of items. No field changes."
        : "")
    );
  return `Make a 128 by 128 black canvas with two named collections.
The lamps collection contains ${revised ? "three lamps with stable IDs green, blue, red" : "two lamps with stable IDs red, blue"} in that order. Initialize x to ten plus ten times the index, then add one to x each tick. Lamps are invisible.
The dots collection contains two dots with stable IDs ${revised ? "east, west" : "west, east"} in that order. Initialize choice to the index and y to zero. Each tick set y to the previous x of the lamp selected by choice, using lamps[choice].x. Draw a white square of size 2 at x equal to the index and y equal to y. No commands.`;
}
async function verify_history() {
  const events = [];
  async function local(action) {
    const before = turns.length;
    const reply = await command("/hushc " + action);
    const text = reply.choices[0].message.content;
    assert.equal(turns.length, before);
    console.log(action, text);
    events.push({ action, text });
    writeFileSync(path.join(out, "history.json"), JSON.stringify(events, null, 2));
    return text;
  }
  async function current() {
    const list = await local("history");
    return list.match(/^([0-9a-f]{16}) published /m)[1];
  }
  function check_files(name) {
    for (const f of [".hush/graph.json", ".hush/hushc.lock", "build/program"])
      assert.deepEqual(
        readFileSync(file(f)),
        readFileSync(path.join(out, name + "-" + path.basename(f)))
      );
  }
  await build("initial", brief(false));
  const daemon = gateway.compiler_daemon.pid;
  assert.ok(daemon);
  console.log("Compiler daemon", daemon);
  const first = await current();
  await local("live");
  if (foreign) {
    await local("input drop 310");
    await local("input drop 325");
  }
  await new Promise((resolve) => setTimeout(resolve, 150));
  const frozen = await local("pause");
  assert.match(frozen, /tick [1-9]\d* paused true/);
  await build("incompatible", brief(false).replace("red, blue", "red, violet"));
  const bad = await current();
  assert.notEqual(first, bad);
  const rejection = await local("reload");
  assert.match(
    rejection,
    foreign ? /deletion forbidden for items.blue/ : /dangling object reference lamps.blue/
  );
  assert.match(rejection, /Reload rolled back/);
  assert.equal(await local("status"), frozen);
  assert.equal(await current(), first);
  check_files("initial");
  await local("verify");
  await build("revised", brief(false).replace("red, blue", "blue, red"));
  const revised = await current();
  assert.notEqual(first, revised);
  assert.match(await local("reload"), /Reload committed/);
  const updated = await local("status");
  assert.ok(updated.includes(revised) && updated.endsWith(frozen.split(" tick ")[1]));
  assert.match(await local("rollback " + first), /Reload committed/);
  check_files("initial");
  assert.equal(gateway.compiler_daemon.pid, daemon);
  console.log("Reused compiler daemon", daemon);
  await gateway.stop();
  assert.equal(gateway.compiler_daemon.pid, undefined);
  gateway = new Gateway(file(".gateway-cache"));
  gateway.state = "ready";
  gateway.request = async () => assert.fail("unexpected model request after restart");
  assert.equal(await current(), first);
  const resumed = await local("live");
  assert.ok(resumed.includes(first) && resumed.endsWith(frozen.split(" tick ")[1]));
  await local("stop");
  renameSync(binary, file("retired"));
  assert.match(await local("rollback " + revised), /Restored verified artifact/);
  check_files("revised");
  await local("verify");
  assert.ok((await local("live")).includes(revised));
  await local("stop");
  assert.equal(await current(), revised);
  console.log("PASS", model, turns.length, first, bad, revised);
}

if (process.argv.includes("--history")) {
  try {
    await verify_history();
  } finally {
    await gateway.stop();
  }
  process.exit(0);
}

const run = (...args) => execFileSync(binary, args, { cwd: project, timeout: 15000 });
await build("initial", brief(false));
const actions = foreign ? ["drop 310", "drop 325"] : [];
const snapshot = run("--snapshot", "4", ...actions);
writeFileSync(path.join(out, "snapshot.txt"), snapshot);
if (foreign) run("--do", ...actions, "step 4", "save old.sqlite");
const expected = JSON.parse(run("--state", "7", ...actions));
const live = spawn(binary, ["--live"], {
  cwd: project,
  env: transaction ? { ...process.env, HUSHC_TRACE_CONTEXT: "1" } : process.env,
});
const changes = [];
let previous;
let terminal = "";
live.stderr.on("data", (chunk) => {
  terminal = (terminal + chunk).slice(-60000);
});
async function wait_for(pattern) {
  for (let i = 0; i < 150; i++) {
    if (pattern.test(terminal)) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.fail(terminal.slice(-1000));
}
let resumed;
try {
  await wait_for(/records \| tick [1-9]/);
  if (transaction) {
    if (foreign) {
      live.stdin.write(actions.join("\n") + "\n");
      await wait_for(/native context opened/);
    }
    live.stdin.write("pause\n");
    if (foreign) live.stdin.write("save before.sqlite\n");
    const incompatible = foreign
      ? brief(true).replace("mint, blue, red, gold", "mint, blue, violet, gold")
      : brief(true).split("## Migration")[0].trim();
    await build("incompatible", incompatible);
    for (let attempt = 0; attempt < 2; attempt++) {
      terminal = "";
      live.stdin.write("reload\n");
      await wait_for(/Reload rolled back pid \d+ tick \d+ paused true/);
      const checkpoint = terminal.match(/Reload checkpoint (pid \d+ tick \d+ paused true)/)[1];
      previous ??= checkpoint;
      assert.equal(checkpoint, previous);
      assert.ok(terminal.includes("Reload rolled back " + previous));
      assert.match(
        terminal,
        foreign ? /deletion forbidden for items.red/ : /dangling object reference lamps.blue/
      );
      assert.doesNotMatch(terminal, /native context closed|Reload committed/);
      changes.push(terminal.slice(terminal.indexOf("Reload checkpoint")).split("\x1b")[0].trim());
      if (foreign && !attempt) live.stdin.write("save after.sqlite\n");
    }
    if (foreign) {
      const load = (name) =>
        JSON.parse(
          execFileSync(path.join(out, "initial-program"), ["--do", "load " + name + ".sqlite"], {
            cwd: project,
          })
        );
      const before = load("before");
      assert.deepEqual(load("after"), before);
      assert.equal(before.tick, Number(previous.split(" ")[3]));
      assert.equal(
        before.rows.filter((row) => row[before.fields.indexOf("occupied")] === 1).length,
        2
      );
      for (const name of ["before.sqlite", "after.sqlite"])
        copyFileSync(file(name), path.join(out, name));
    }
  } else {
    live.stdin.write([...actions, "pause"].join("\n") + "\n");
  }
  await build("revised", brief(true));
  terminal = "";
  live.stdin.write("reload\n");
  await wait_for(/Resumed [34] records by name at tick [1-9]/);
  if (transaction) {
    await wait_for(/Reload committed pid \d+ tick \d+ paused true/);
    const committed = terminal.match(/Reload committed (pid \d+ tick \d+ paused true)/)[1];
    assert.ok(terminal.includes("Reload checkpoint " + previous));
    assert.notEqual(committed.split(" ")[1], previous.split(" ")[1]);
    assert.equal(committed.split(" ")[3], previous.split(" ")[3]);
    changes.push("Reload committed " + committed);
    console.log(changes);
    writeFileSync(path.join(out, "transactions.log"), changes.join("\n") + "\n");
  }
  resumed = terminal.match(/Resumed .* at tick \d+/)[0];
  await wait_for(new RegExp(expected.ids.length + (schema && !foreign ? 0 : 1) + " records"));
} finally {
  live.stdin.end("quit\n");
}

const actual = JSON.parse(execFileSync(binary, ["--resume", "3"], { input: snapshot }));
const read = (s, key) =>
  Object.fromEntries(s.fields.map((field, i) => [field, s.rows[s.ids.indexOf(key)][i]]));
writeFileSync(
  path.join(out, "result.json"),
  JSON.stringify({ model, calls: turns.length, resumed, changes, expected, actual }, null, 2)
);
assert.equal(actual.tick, 7);
const arch = execFileSync("file", [binary], { encoding: "utf8" });
assert.match(arch, /Mach-O 64-bit executable arm64/);
const graph = JSON.parse(readFileSync(file(".hush/graph.json")));
for (const id of actual.ids) assert.ok(graph.nodes["member/" + id.replace(".", "/")]);

if (foreign) {
  assert.deepEqual(expected.ids, ["items.red", "items.blue", "items.gold"]);
  assert.deepEqual(actual.ids, ["items.mint", "items.blue", "items.red", "items.gold"]);
  for (const key of expected.ids) assert.deepEqual(read(actual, key), read(expected, key));
  assert.equal(read(actual, "items.mint").occupied, 0);
  const loaded = JSON.parse(run("--do", "load old.sqlite", "step 3"));
  assert.deepEqual(loaded.rows, actual.rows);
  assert.equal(loaded.tick, actual.tick);
  copyFileSync(file("old.sqlite"), path.join(out, "old.sqlite"));
  assert.ok(read(actual, "items.red").position_y > 30);
  if (schema) {
    const check = spawnSync(binary, ["--do", "drop 100", "step 4", "load old.sqlite", "step 3"], {
      cwd: project,
      encoding: "utf8",
      env: { ...process.env, HUSHC_TRACE_CONTEXT: "1" },
    });
    assert.equal(check.status, 0, check.stderr);
    writeFileSync(path.join(out, "lifecycle.log"), check.stderr);
    assert.deepEqual(check.stderr.match(/native context (opened|closed)/g), [
      "native context opened",
      "native context closed",
      "native context opened",
      "native context closed",
    ]);
    assert.deepEqual(JSON.parse(check.stdout).rows, actual.rows);
    const deleted = spawnSync(binary, ["--resume", "1"], {
      input: snapshot.toString().replace("gold ", "gone "),
      encoding: "utf8",
    });
    assert.notEqual(deleted.status, 0);
    assert.match(deleted.stderr, /deletion forbidden/);
  }
} else if (schema) {
  assert.deepEqual(actual.ids, ["dots.east", "dots.west", "lamps.green", "lamps.red"]);
  assert.equal(read(actual, "lamps.red").level, 36);
  assert.equal(read(actual, "lamps.green").level, 13);
  assert.equal(read(actual, "dots.west").choice, 1);
  assert.equal(read(actual, "dots.east").choice, 0);
  assert.equal(read(actual, "dots.west").y, 35);
  assert.equal(read(actual, "dots.east").y, 12);
} else {
  assert.deepEqual(expected.ids, ["dots.west", "dots.east", "lamps.red", "lamps.blue"]);
  assert.deepEqual(actual.ids, [
    "dots.east",
    "dots.west",
    "lamps.green",
    "lamps.blue",
    "lamps.red",
  ]);
  for (const key of ["lamps.red", "lamps.blue"])
    assert.deepEqual(read(actual, key), read(expected, key));
  assert.equal(read(actual, "dots.west").choice, 2);
  assert.equal(read(actual, "dots.east").choice, 1);
  assert.equal(read(actual, "lamps.green").x, 13);
  for (const key of ["dots.west", "dots.east"])
    assert.equal(read(actual, key).y, read(expected, key).y);
}
console.log("PASS", model, turns.length, resumed, actual);
