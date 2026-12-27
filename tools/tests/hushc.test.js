import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Gateway } from "../../desktop/gateway.js";
import { compiler_command } from "../../desktop/gateway_compiler.js";

test("only explicit compiler commands invoke hushc", () => {
  const command = (content) => compiler_command([{ role: "user", content }]);
  assert.equal(command("discuss /hushc build"), null);
  assert.deepEqual(command("/hushc run add 2 -4"), ["run", "add", "2", "-4"]);
  assert.deepEqual(command("/hushc run lows [2, -4, 5]"), ["run", "lows", "[2, -4, 5]"]);
  assert.deepEqual(command("/hushc run lows []"), ["run", "lows", "[]"]);
  assert.throws(() => command("/hushc run lows [2,]"));
  assert.throws(() => command("/hushc run add 1 --bridge"));
  assert.throws(() => command("/hushc build ../other"));
});

async function setup(t) {
  const project = await mkdtemp(path.join(tmpdir(), "hush specs "));
  t.after(() => rm(project, { recursive: true, force: true }));
  await writeFile(path.join(project, "Math.md"), "Return the larger of two integers.");
  const gateway = new Gateway(project);
  gateway.state = "ready";
  const input = { model: "test", project, messages: [{ role: "user", content: "/hushc emit" }] };
  const events = [];
  const run = () => gateway.invoke("agent", input, (event) => events.push(event), project);
  return { project, gateway, input, events, run };
}

const manifest = {
  name: "math",
  invariants: [],
  conflicts: [],
  assumptions: [],
  operations: [
    {
      id: "maximum",
      description: "signed maximum",
      source: "Math.md",
      tests: [[7, -1, 7, 0]],
    },
  ],
};
const valid = { instructions: ["cmp x0, x1", "csel x0, x0, x1, ge", "mov x1, #0", "ret"] };
const invalid = { instructions: ["svc #0", "ret"] };
const reply = (object) => ({ choices: [{ message: { content: JSON.stringify(object) } }] });

test("gateway runs real compiler, repairs invalid assembly and reuses it offline", async (t) => {
  const { gateway, run, project, events } = await setup(t);
  const requests = [];
  gateway.request = async (_, body) => {
    assert.equal(body.tools, undefined);
    requests.push(body);
    return reply([manifest, invalid, valid][requests.length - 1]);
  };
  await run();
  assert.match(requests[0].messages[1].content, /larger of two integers/);
  assert.match(requests[2].messages[1].content, /unsupported instruction/);
  assert.match(await readFile(path.join(project, ".hush", "maximum.s"), "utf8"), /csel/);
  assert.ok(events.some((e) => e.label?.includes("Emitted only")));
  await run();
  assert.equal(requests.length, 3);
  await writeFile(path.join(project, "Math.md"), "Return maximum. Now 7 and -1 must give -1.");
  gateway.request = async () =>
    reply({ ...manifest, operations: [{ ...manifest.operations[0], tests: [[7, -1, -1, 0]] }] });
  await assert.rejects(run, /conflicting tests/);
});

test("compiler stops after three repairs", async (t) => {
  const { gateway, run } = await setup(t);
  let count = 0;
  gateway.request = async () => reply(count++ ? invalid : manifest);
  await assert.rejects(run, /unsupported instruction/);
  assert.equal(count, 5);
});

test("stopping a compiler turn cancels the pending completion", async (t) => {
  const { gateway, run, input } = await setup(t);
  input.run_id = "stop";
  const started = Promise.withResolvers();
  gateway.request = async (url, body, key, timeout, signal) => {
    started.resolve();
    return new Promise((resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    );
  };
  const pending = run();
  await started.promise;
  await gateway.invoke("stop", input.run_id);
  await assert.rejects(pending, /Stopped/);
});

test(
  "native model build repairs a wrong result before publication",
  {
    skip: process.platform !== "darwin" || process.arch !== "arm64",
  },
  async (t) => {
    const { gateway, run, input } = await setup(t);
    input.messages[0].content = "/hushc run maximum 9 20";
    const responses = [manifest, { instructions: ["mov x0, #0", "mov x1, #0", "ret"] }, valid];
    gateway.request = async (_, body) => {
      if (responses.length === 1) assert.match(body.messages[1].content, /verification failed/);
      return reply(responses.shift());
    };
    const response = await run();
    assert.match(response.choices[0].message.content, /\n20$/);
    assert.equal(responses.length, 0);
  }
);
