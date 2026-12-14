import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Gateway } from "../../desktop/gateway.js";

async function setup(t) {
  const project = await mkdtemp(path.join(tmpdir(), "hush-agent-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const gateway = new Gateway(project);
  gateway.state = "ready";
  const input = { model: "test", project, messages: [{ role: "user", content: "Work here" }] };
  const events = [];
  const run = () => gateway.invoke("agent", input, (event) => events.push(event), project);
  return { gateway, project, input, events, run };
}

function calls(...requests) {
  const tool_calls = requests.map(([name, args], index) => ({
    type: "function",
    id: `call_${index}`,
    function: { name, arguments: JSON.stringify(args) },
  }));
  return { choices: [{ message: { role: "assistant", tool_calls } }] };
}

const done = { choices: [{ message: { role: "assistant", content: "Done" } }] };

test("one tool-free summary follows the final response without changing conversation history", async (t) => {
  const { gateway, input, run } = await setup(t);
  input.summary = { text: "Work here", previous: "The project was initialized." };
  const requests = [];
  gateway.request = async (_, body) => {
    requests.push(structuredClone(body));
    if (requests.length === 1) return calls(["read_file", { path: "missing" }]);
    if (requests.length === 2) return structuredClone(done);
    return {
      choices: [{ message: { content: "Project initialized. File missing. Extra detail." } }],
    };
  };
  const result = await run();
  assert.equal(requests.length, 3);
  assert.ok(requests[1].tools.length);
  const summary = requests[2];
  assert.equal(summary.tools, undefined);
  assert.equal(summary.model, input.model);
  assert.equal(summary.messages.at(-2).content, "Done");
  assert.match(summary.messages.at(-1).content, /one or two/);
  assert.match(summary.messages[1].content, /project was initialized/);
  assert.equal(result.summary, "Project initialized. File missing.");
  assert.equal(result.choices[0].message.content, "Done");
  assert.deepEqual(input.messages, [{ role: "user", content: "Work here" }]);
});

test("a failed summary preserves a completed chat reply", async (t) => {
  const { gateway, input } = await setup(t);
  input.summary = { text: "Question" };
  let requests = 0;
  gateway.request = async () => {
    if (++requests === 1) return structuredClone(done);
    throw new Error("Summary timed out");
  };
  const result = await gateway.invoke("chat", input);
  assert.equal(requests, 2);
  assert.equal(result.choices[0].message.content, "Done");
  assert.equal(result.summary_error, "Summary timed out");
});

test("agent rejects a mismatched project before requesting a completion", async (t) => {
  const { input, run, gateway } = await setup(t);
  gateway.request = () => assert.fail("unexpected request");
  input.project = tmpdir();
  await assert.rejects(run(), /Select a project/);
});

test("agent returns tool errors and can recover using project-local shell and Git", async (t) => {
  const { gateway, project, events, run } = await setup(t);
  await writeFile(path.join(project, "example.txt"), "Hello");
  await symlink(tmpdir(), path.join(project, "outside"), "junction");
  let round = 0;
  gateway.request = async (_, { messages }) => {
    switch (round++) {
      case 0:
        return calls(
          ["read_file", { path: "../other" }],
          ["read_file", { path: "outside/file" }],
          ["edit_file", { path: "example.txt", old_text: "missing", new_text: "wrong" }],
          ["run_command", { command: "exit 17" }]
        );
      case 1:
        assert.match(messages.at(-4).content, /project-relative/);
        assert.match(messages.at(-3).content, /symbolic links/);
        assert.match(messages.at(-2).content, /match exactly once/);
        assert.match(messages.at(-1).content, /exited 17/);
        return calls(
          ["read_file", { path: "example.txt" }],
          ["run_command", { command: "git init -q" }],
          ["run_command", { command: "git status --short" }]
        );
      default:
        assert.equal(messages.at(-3).content, "Hello");
        assert.match(messages.at(-1).content, /\?\? example.txt/);
        return done;
    }
  };
  assert.equal(await run(), done);
  assert.equal(events.filter((event) => event.state === "failed").length, 4);
  assert.equal(await readFile(path.join(project, "example.txt"), "utf8"), "Hello");
});

test("Stop interrupts the active command and skips queued calls", { timeout: 10000 }, async (t) => {
  const { gateway, project, run } = await setup(t);
  gateway.request = async () =>
    calls(
      ["run_command", { command: `"${process.execPath}" -e "setTimeout(()=>{},30000)"` }],
      ["write_file", { path: "unexpected", content: "wrong" }]
    );
  const pending = run();
  const timer = setTimeout(() => gateway.invoke("stop"), 250);
  t.after(() => clearTimeout(timer));
  await assert.rejects(pending, { name: "AbortError" });
  await assert.rejects(readFile(path.join(project, "unexpected")), { code: "ENOENT" });
  gateway.request = async () => done;
  assert.equal(await run(), done);
});

test("runaway tool loops stop at the turn budget", async (t) => {
  const { gateway, run, events } = await setup(t);
  gateway.request = async () => calls(["unknown", {}]);
  await assert.rejects(run(), /limit reached/);
  assert.equal(events.length, 48);
});
