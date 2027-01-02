import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { apply_progress, new_question } from "../../desktop/gateway_progress.js";
import { render_transcript, render_turn_usage } from "../../app/session_markdown.js";
import { transcript_entries } from "../../app/transcript.js";
import { EventEmitter } from "node:events";
import { GatewaySessions } from "../../desktop/gateway_sessions.js";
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

const long_reply = "Detailed outcome. ".repeat(40).trim();
const detailed = { choices: [{ message: { role: "assistant", content: long_reply } }] };

test("session titles use the preferred free route without tools or conversation history", async (t) => {
  const { gateway, input } = await setup(t);
  const free_models = ["free/test/first:free", "free/test/second:free"];
  const requests = [];
  gateway.request = async (_, body) => {
    requests.push(body);
    return { choices: [{ message: { content: '"Fix   Tray Icons"' } }] };
  };
  const title = await gateway.invoke("sessionTitle", {
    ...input,
    free_models,
    text: "Fix my icons",
  });
  assert.equal(title, "Fix Tray Icons");
  assert.equal(requests.length, 1);
  assert.equal(requests[0].model, free_models[0]);
  assert.equal(requests[0].tools, undefined);
  assert.deepEqual(requests[0].messages.slice(1), [{ role: "user", content: "Fix my icons" }]);
});

test("titles prefer another free route over a paid fallback and reject invalid lengths", async (t) => {
  const { gateway, input } = await setup(t);
  const free_models = ["free/test/first:free", "free/test/second:free"];
  const routes = [];
  gateway.request = async (_, { model }) => {
    routes.push(model);
    if (model === free_models[0]) throw new Error("Unavailable");
    return { choices: [{ message: { content: "Tray Icons" } }] };
  };
  const request = { model: input.model, text: "Fix the icons" };
  await gateway.invoke("sessionTitle", { ...request, free_models });
  await gateway.invoke("sessionTitle", request);
  assert.deepEqual(routes, [...free_models, input.model]);
  for (const content of ["Icons", "This session title has six words"]) {
    gateway.request = async () => ({ choices: [{ message: { content } }] });
    await assert.rejects(gateway.invoke("sessionTitle", request), /2-5 word/);
  }
});

test("one tool-free summary follows the final response without changing conversation history", async (t) => {
  const { gateway, input, run, events } = await setup(t);
  input.summary = { text: "Work here", previous: "The project was initialized." };
  const requests = [];
  gateway.request = async (_, body) => {
    requests.push(structuredClone(body));
    if (requests.length === 1) return calls(["read_file", { path: "missing" }]);
    if (requests.length === 2) return structuredClone(detailed);
    assert.deepEqual(events.at(-1), { state: "reply", label: long_reply });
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
  assert.equal(summary.messages.at(-2).content, long_reply);
  assert.match(summary.messages.at(-1).content, /one or two/);
  assert.match(summary.messages[1].content, /project was initialized/);
  assert.equal(result.summary, "Project initialized. File missing.");
  assert.equal(result.choices[0].message.content, long_reply);
  assert.deepEqual(input.messages, [{ role: "user", content: "Work here" }]);
});

test("a failed summary preserves a completed chat reply", async (t) => {
  const { gateway, input } = await setup(t);
  input.summary = { text: "Question" };
  let requests = 0;
  gateway.request = async () => {
    if (++requests === 1) return structuredClone(detailed);
    throw new Error("Summary timed out");
  };
  const events = [];
  const result = await gateway.invoke("chat", input, (event) => events.push(event));
  assert.deepEqual(events, [{ state: "reply", label: long_reply }]);
  assert.equal(requests, 2);
  assert.equal(result.choices[0].message.content, long_reply);
  assert.equal(result.summary_error, "Summary timed out");
});

test("Quick Actions combine the custom and project prompts without changing history", async (t) => {
  const { gateway, input, run } = await setup(t);
  input.messages.unshift({ role: "system", content: "Review the diff for regressions." });
  const history = structuredClone(input.messages);
  gateway.request = async (_, { messages }) => {
    assert.equal(messages.length, 2);
    assert.equal(messages[0].role, "system");
    assert.match(messages[0].content, /You are Hush/);
    assert.ok(messages[0].content.endsWith(history[0].content));
    assert.deepEqual(messages[1], history[1]);
    return done;
  };
  await run();
  assert.deepEqual(input.messages, history);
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
  assert.equal((await run()).choices, done.choices);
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
  assert.equal((await run()).choices, done.choices);
});

test("project turns can complete after more than 48 tool calls", async (t) => {
  const { gateway, project, run, events } = await setup(t);
  await writeFile(path.join(project, "example.txt"), "Hello");
  let rounds = 0;
  gateway.request = async (_, { messages }) => {
    if (++rounds <= 50) return calls(["read_file", { path: "example.txt" }]);
    assert.equal(messages.filter((message) => message.role === "tool").length, 50);
    return done;
  };
  assert.equal((await run()).choices, done.choices);
  assert.equal(events.filter((event) => event.state === "done").length, 50);
});

test("session transcript keeps intermediate responses in order without duplicating final replies", async (t) => {
  const { gateway, events, run } = await setup(t);
  const first = calls(["read_file", { path: "missing" }]);
  first.choices[0].message.content = "Checking the file.";
  const second = calls(["read_file", { path: "other" }]);
  second.choices[0].message.content = "Trying another file.";
  const responses = [first, second, done];
  gateway.request = async () => responses.shift();
  const result = await run();
  assert.deepEqual(
    events.map((event) => event.state),
    ["response", "running", "failed", "response", "running", "failed"]
  );
  assert.ok(events[2].duration_ms >= 0);
  assert.ok(events[2].reason.length > 0);
  const transcript = transcript_entries([
    { text: "Earlier", reply: "Previous reply", steps: [] },
    {
      text: "Work here",
      reply: result.choices[0].message.content,
      steps: events.filter((event) => event.state !== "running"),
    },
  ]);
  assert.equal(
    Array.from(transcript, ({ role, text }) =>
      role === "Tool" ? text.split(" · ").slice(0, 3).join(" · ") : `${role}: ${text}`
    ).join("\n\n"),
    [
      "You: Earlier",
      "Hush: Previous reply",
      "You: Work here",
      "Hush: Checking the file.",
      "failed · read_file · missing",
      "Hush: Trying another file.",
      "failed · read_file · other",
      "Hush: Done",
    ].join("\n\n")
  );
});

test("live transcript includes pending prompts and trailing tools before a final reply", () => {
  const turn = { text: "New", steps: [], running: true };
  const turns = [{ text: "Earlier", reply: "Previous" }, turn];
  assert.match(render_transcript(turns), /Previous.*New.*Thinking…/s);
  turn.steps.push(
    { state: "response", label: "**Checking**" },
    { state: "running", label: "Read <file>" }
  );
  const html = render_transcript(turns);
  assert.match(
    html,
    /<strong>Checking<\/strong>.*1 tool call.*running<.*Read &lt;file&gt;.*<\/details>.*Read &lt;file&gt;/s
  );
  turn.steps.at(-1).state = "done";
  turn.reply = "**Finished**";
  assert.match(render_transcript(turns), /done<.*Read.*<strong>Finished<\/strong>.*Summarizing…/s);
  turn.running = false;
  assert.doesNotMatch(render_transcript(turns), /role="status"/);
});

test("an unsaved stopped turn shows a plain text status without inventing a reply", () => {
  const html = render_transcript([{ text: "New", steps: [], error: "Stopped <now>" }]);
  assert.match(html, /Stopped &lt;now&gt;/);
  assert.doesNotMatch(html, /<header>Hush|Thinking…/);
});

test("session formats assistant Markdown but keeps prompts, tools and untrusted markup inert", () => {
  const html = render_transcript([
    {
      text: "**literal** <img src=x>",
      steps: [
        { state: "response", label: "## Checking\n\n- **tests**" },
        { state: "failed", label: "`literal` <script>alert(1)</script>" },
      ],
      reply:
        "Use `npm test`\n\n```js\na < b\n```\n\n<img src=x> ![x](https://example.org) [go](https://example.org)",
    },
  ]);
  assert.match(html, /\*\*literal\*\* &lt;img/);
  assert.match(html, /<h2>Checking<\/h2>[\s\S]*<li><strong>tests<\/strong>/);
  assert.match(html, /failed<.*`literal` &lt;script&gt;/);
  assert.match(html, /Use <code>npm test<\/code>/);
  assert.match(html, /<pre><code class="language-js">a &lt; b/);
  assert.doesNotMatch(html, /<(img|script)\b/);
  assert.ok(
    html.includes('<a href="https://example.org" target="_blank" rel="noopener noreferrer">go</a>')
  );
});

test("transcript links web destinations only in assistant responses outside code", () => {
  const html = render_transcript([
    {
      text: "https://prompt.example",
      steps: [
        { state: "done", label: "https://tool.example" },
        { state: "response", label: "See https://example.org/path." },
      ],
      reply: [
        "[Guide][docs] and <http://example.org>.",
        "`https://code.example` [unsafe](javascript:alert(1)) [local](file:///tmp/test)",
        "[docs]: https://example.org/docs?a=1&b=2#intro",
      ].join("\n\n"),
    },
  ]);
  assert.deepEqual(
    Array.from(html.matchAll(/<a href="([^"]+)"/g), (match) => match[1]),
    ["https://example.org/path", "https://example.org/docs?a=1&amp;b=2#intro", "http://example.org"]
  );
});

test("tool rows separate metrics, multiline arguments and escaped failures", () => {
  const step = {
    state: "failed",
    label: "run_command · echo <x>\nnext",
    duration_ms: 1200,
    bytes: 42,
    reason: "bad <script>",
  };
  const html = render_transcript([{ text: "Run", steps: [step], reply: "Stopped" }]);
  assert.match(html, /<b>run_command<\/b>.*1.2 s · 42 B/s);
  assert.match(html, /tool-detail">echo &lt;x&gt;\nnext/);
  assert.match(html, /tool-reason">bad &lt;script&gt;/);
});

test("full session collapses consecutive tools without hiding intermediate replies", () => {
  const html = render_transcript([
    {
      text: "Check",
      steps: [
        { state: "done", label: "Read" },
        { state: "failed", label: "Build" },
        { state: "response", label: "Retrying" },
        { state: "done", label: "Retry" },
      ],
      reply: "Finished",
    },
  ]);
  assert.match(html, /Hush · Progress/);
  assert.match(
    html,
    /<details><summary>2 tool calls · 1 failed<\/summary>.*Read.*Build.*<\/details>.*Retrying/s
  );
  assert.match(
    html,
    /Retrying.*<details><summary>1 tool call<\/summary>.*Retry.*<\/details>.*Finished/s
  );
});

test("parallel sessions isolate cancellation, replies and cleanup", async (t) => {
  const { gateway, project, input } = await setup(t);
  const requests = new Map();
  const started = Promise.withResolvers();
  gateway.request = (url, body, key, timeout, signal) =>
    new Promise((resolve, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      requests.set(body.model, { signal, resolve });
      if (requests.size === 3) started.resolve();
    });
  const first = gateway.invoke(
    "agent",
    { ...input, model: "one", run_id: "first" },
    () => {},
    project
  );
  const second = gateway.invoke(
    "agent",
    { ...input, model: "two", run_id: "second" },
    () => {},
    project
  );
  const chat = gateway.invoke("chat", { ...input, model: "three", run_id: "third" });
  await started.promise;
  await assert.rejects(
    gateway.invoke("chat", { ...input, model: "one", run_id: "first" }),
    /already running/
  );
  await gateway.invoke("stop", "first");
  await assert.rejects(first, { name: "AbortError" });
  assert.equal(requests.get("two").signal.aborted, false);
  assert.equal(requests.get("three").signal.aborted, false);
  requests.get("three").resolve(done);
  assert.equal((await chat).choices, done.choices);
  assert.equal(gateway.runs.size, 1);
  requests.get("two").resolve(done);
  assert.equal((await second).choices, done.choices);
  assert.equal(gateway.runs.size, 0);
});

function session_request(input) {
  const id = crypto.randomUUID();
  return {
    ...input,
    run_id: id,
    started: Date.now(),
    summary: { text: "Work here" },
    entry: { id, model: input.model, turns: [{ text: "Work here", steps: [], running: true }] },
  };
}

function panel() {
  return Object.assign(new EventEmitter(), { id: 1, isDestroyed: () => false, send() {} });
}

function wait_for_abort(url, request, key, timeout, signal) {
  return new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
}

test("a replacement panel joins the same live request and can stop it", async (t) => {
  const { gateway, project } = await setup(t);
  const directory = path.join(project, "pending");
  const sessions = new GatewaySessions(gateway, directory);
  const request = session_request({ model: "test", messages: [] });
  const first = panel();
  const second = panel();
  second.id = 2;
  const events = [];
  second.send = (_, event) => events.push(event);
  gateway.request = t.mock.fn(wait_for_abort);
  const original = sessions.run(first, "chat", request);
  first.emit("did-start-navigation", { isMainFrame: false });
  first.emit("did-start-navigation", { isSameDocument: true });
  assert.equal(sessions.pending().length, 0);
  first.emit("did-start-navigation", { isMainFrame: true });
  assert.equal(sessions.pending().length, 1);
  const joined = sessions.run(second, "resumeSession", request.run_id);
  assert.equal(events[0].state, "snapshot");
  assert.equal(gateway.request.mock.callCount(), 1);
  await sessions.stop(first, request.run_id);
  assert.equal(gateway.runs.size, 1);
  await sessions.stop(second, request.run_id);
  assert.deepEqual(await joined, { stopped: true });
  assert.equal(await original, null);
  assert.equal(gateway.runs.size, 0);
  assert.deepEqual(new GatewaySessions(gateway, directory).pending(), []);
});

test("a detached request finishes once and waits for history acknowledgement", async (t) => {
  const { gateway, project } = await setup(t);
  const directory = path.join(project, "pending");
  const alerts = [];
  const notify = (notification) => alerts.push(notification);
  const sessions = new GatewaySessions(gateway, directory, undefined, notify);
  const sender = panel();
  const request = session_request({ model: "test", messages: [] });
  const pending = Promise.withResolvers();
  const reply = "Launcher changes. ".repeat(40);
  gateway.request = t.mock.fn(() => pending.promise);
  gateway.request.mock.mockImplementationOnce(() => Promise.resolve(done), 1);
  const running = sessions.run(sender, "chat", request);
  sender.emit("destroyed");
  pending.resolve({ choices: [{ message: { role: "assistant", content: reply } }] });
  assert.equal(await running, null);
  assert.deepEqual(alerts, [{ outcome: "reply", preview: "Done" }]);
  const recovered = new GatewaySessions(gateway, directory, undefined, notify);
  assert.equal(recovered.pending().length, 1);
  const next = panel();
  const result = await recovered.run(next, "resumeSession", request.run_id);
  assert.equal(result.choices[0].message.content, reply);
  assert.equal(gateway.request.mock.callCount(), 2);
  assert.deepEqual(alerts, [{ outcome: "reply", preview: "Done" }]);
  recovered.finish(next, request.run_id);
  assert.equal(next.listenerCount("destroyed"), 0);
});

test("transient turns survive navigation without creating recovery files", async (t) => {
  const { gateway, project } = await setup(t);
  const directory = path.join(project, "pending");
  const sessions = new GatewaySessions(gateway, directory);
  const request = session_request({ model: "test", messages: [], transient: true });
  const sender = panel();
  gateway.request = async () => done;
  const running = sessions.run(sender, "chat", request);
  sender.emit("render-process-gone");
  await running;
  assert.equal(sessions.pending()[0].transient, true);
  assert.equal(new GatewaySessions(gateway, directory).pending().length, 0);
  await sessions.run(panel(), "resumeSession", request.run_id);
  assert.equal(sessions.records.size, 0);
});

test("gateway failure resumes once from recorded tool output", async (t) => {
  const { gateway, project, input } = await setup(t);
  const directory = path.join(project, "pending");
  const next = new Gateway(project);
  next.state = "ready";
  const restart = t.mock.fn(async () => next);
  const sessions = new GatewaySessions(gateway, directory, restart);
  const request = session_request(input);
  let calls_made = 0;
  gateway.request = async () => {
    if (!calls_made++) return calls(["write_file", { path: "result.txt", content: "first" }]);
    await writeFile(path.join(project, "result.txt"), "changed");
    gateway.error = "Proxy exited";
    await gateway.stop();
    throw new Error("aborted");
  };
  next.request = async (_, body) => {
    assert.equal(body.messages.at(-1).content, "File written.");
    return done;
  };
  const sender = panel();
  const result = await sessions.run(sender, "agent", request, [{ folder: project }]);
  assert.equal(result.choices[0].message.content, "Done");
  assert.equal(restart.mock.callCount(), 1);
  assert.equal(await readFile(path.join(project, "result.txt"), "utf8"), "changed");
  const html = render_transcript(request.entry.turns);
  assert.match(html, /Gateway stopped: Proxy exited/);
  assert.match(html, /Resuming from checkpoint/);
  sessions.finish(sender, request.run_id);
});

test("Stop during a shared gateway restart cancels only the selected turn", async (t) => {
  const { gateway, project } = await setup(t);
  const directory = path.join(project, "pending");
  const next = new Gateway(project);
  next.state = "ready";
  next.request = t.mock.fn(async () => done);
  const recovery = Promise.withResolvers();
  const restart = t.mock.fn(() => recovery.promise);
  const sessions = new GatewaySessions(gateway, directory, restart);
  const sender = panel();
  const first = session_request({ model: "test", messages: [] });
  const second = session_request({ model: "test", messages: [] });
  gateway.request = wait_for_abort;
  const stopped = sessions.run(sender, "chat", first);
  const active = sessions.run(sender, "chat", second);
  gateway.error = "Proxy exited";
  await gateway.stop();
  await new Promise((resolve) => setImmediate(resolve));
  await sessions.stop(sender, first.run_id);
  assert.deepEqual(await stopped, { stopped: true });
  recovery.resolve(next);
  assert.equal((await active).choices[0].message.content, "Done");
  assert.equal(restart.mock.callCount(), 1);
  assert.equal(next.request.mock.callCount(), 1);
  assert.equal(new GatewaySessions(next, directory).pending().length, 1);
});

test("a second gateway failure pauses with a recoverable checkpoint", async (t) => {
  const { gateway, project } = await setup(t);
  const directory = path.join(project, "pending");
  const next = new Gateway(project);
  next.state = "ready";
  for (const active of [gateway, next]) {
    active.request = async () => {
      active.error = "Database exited";
      await active.stop();
      throw new Error("aborted");
    };
  }
  const restart = t.mock.fn(async () => next);
  const sessions = new GatewaySessions(gateway, directory, restart);
  const request = session_request({ model: "test", messages: [] });
  const result = await sessions.run(panel(), "chat", request);
  assert.match(result.paused, /Database exited/);
  assert.equal(restart.mock.callCount(), 1);
  assert.equal(new GatewaySessions(next, directory).pending().length, 1);
});

test("timeouts and dropped connections retry the model, not completed tools", async (t) => {
  const { gateway, project, run, events } = await setup(t);
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    bodies.push(body);
    if (bodies.length === 1)
      return Response.json(calls(["write_file", { path: "sample", content: "first" }]));
    if (bodies.length === 2) {
      await writeFile(path.join(project, "sample"), "changed");
      throw new DOMException("deadline", "TimeoutError");
    }
    if (bodies.length === 3) throw new TypeError("socket closed");
    return Response.json(done);
  });
  const result = await run();
  assert.equal(result.turn_usage.requests, 4);
  assert.equal(await readFile(path.join(project, "sample"), "utf8"), "changed");
  assert.deepEqual(bodies.slice(1), Array(3).fill(bodies[1]));
  const turn = { text: "Retry", running: true, steps: [] };
  const phases = [];
  for (const event of events) {
    apply_progress(turn, event);
    if (turn.operation || event.state === "running") phases.push(render_transcript([turn]));
  }
  assert.match(phases[0], /Waiting for model response.*data-start="\d+"/);
  assert.match(phases[1], /Running · write_file.*data-start="\d+"/);
  assert.match(phases[2], /done<.*write_file<.*13 B.*sample.*Waiting for model response/s);
  assert.match(phases[3], /Retrying \(1\/3\) in 0.5s.*Waiting to retry/s);
  assert.match(phases[4], /Waiting for model response · retry 1/);
  assert.equal(turn.operation, undefined);
  assert.deepEqual(
    turn.attempts.map((a) => a.success),
    [true, false, false, true]
  );
  const status = events.filter((event) => event.state === "status");
  assert.match(status[0].label, /timed out/);
  assert.match(status[1].label, /connection interrupted: socket closed/);
});

test("quit preserves running chats, not stopped chats, and recovery reuses the original request", async (t) => {
  const { gateway, project } = await setup(t);
  const directory = path.join(project, "pending");
  const sessions = new GatewaySessions(gateway, directory);
  const sender = panel();
  const input = session_request({
    model: "original",
    messages: [
      { role: "system", content: "Action" },
      {
        role: "user",
        content: [{ type: "image_url", image_url: { url: "data:image/png;base64,abc" } }],
      },
    ],
  });
  const other = session_request({ model: "other", messages: [] });
  gateway.request = wait_for_abort;
  const running = sessions.run(sender, "chat", input);
  const stopped = sessions.run(sender, "chat", other);
  await sessions.stop(sender, other.run_id);
  assert.deepEqual(await stopped, { stopped: true });
  await gateway.stop();
  assert.equal(await running, null);
  const next = new Gateway(project);
  next.state = "ready";
  const restored = new GatewaySessions(next, directory);
  assert.deepEqual(restored.pending(), [
    { entry: input.entry, started: input.started, project: null },
  ]);
  const requests = [];
  next.request = async (url, body) => {
    requests.push(body);
    return done;
  };
  await restored.run(sender, "resumeSession", input.run_id);
  assert.equal(requests[0].model, input.model);
  assert.deepEqual(requests[0].messages, input.messages);
  assert.equal(requests.length, 1);
  assert.deepEqual(restored.pending(), []);
  const before_ack = new GatewaySessions(next, directory);
  const completed = await before_ack.run(sender, "resumeSession", input.run_id);
  assert.equal(completed.summary, "Done");
  assert.equal(requests.length, 1);
  before_ack.finish(sender, input.run_id);
  assert.deepEqual(new GatewaySessions(next, directory).pending(), []);
});

test("reload during a tool batch preserves results, flags unknown actions and resumes in the original checkout", async (t) => {
  const { gateway, project, input } = await setup(t);
  const directory = path.join(project, "pending");
  const sessions = new GatewaySessions(gateway, directory);
  const sender = panel();
  const request = session_request(input);
  let snapshot;
  sender.send = (channel, event) => {
    if (event.state === "running" && event.label.includes("second.txt"))
      snapshot = new GatewaySessions(gateway, directory);
  };
  let turn = 0;
  gateway.request = async () =>
    turn++
      ? done
      : calls(
          ["write_file", { path: "first.txt", content: "first" }],
          ["write_file", { path: "second.txt", content: "second" }]
        );
  await sessions.run(sender, "agent", request, [{ folder: project }]);
  const [restored] = snapshot.pending();
  assert.equal(restored.project, project);
  assert.deepEqual(
    restored.entry.turns[0].steps.map((step) => step.state),
    ["done", "interrupted"]
  );
  await writeFile(path.join(project, "second.txt"), "changed");
  const requests = [];
  gateway.request = async (url, body) => {
    requests.push(body);
    return done;
  };
  await snapshot.run(sender, "resumeSession", request.run_id, [
    { folder: directory },
    { folder: project },
  ]);
  assert.equal(requests[0].messages.at(-2).content, "File written.");
  assert.match(requests[0].messages.at(-1).content, /may have run/);
  assert.equal(await readFile(path.join(project, "second.txt"), "utf8"), "changed");
});

test("restart during summarization never resends the answered prompt", async (t) => {
  const { gateway, project, input } = await setup(t);
  const directory = path.join(project, "pending");
  const sessions = new GatewaySessions(gateway, directory);
  const sender = panel();
  const request = session_request(input);
  let turn = 0;
  gateway.request = async () => {
    if (turn++) {
      await gateway.stop();
      throw new Error("quit");
    }
    return structuredClone(detailed);
  };
  assert.equal(await sessions.run(sender, "agent", request, [{ folder: project }]), null);
  const next = new Gateway(project);
  next.state = "ready";
  const restored = new GatewaySessions(next, directory);
  const requests = [];
  next.request = async (url, body) => {
    requests.push(body);
    return done;
  };
  const result = await restored.run(sender, "resumeSession", request.run_id, [{ folder: project }]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].tools, undefined);
  assert.equal(result.choices[0].message.content, long_reply);
});

async function build_setup(t) {
  const { gateway, project, events } = await setup(t);
  gateway.list_models = async () => ({ data: [{ id: "test" }] });
  const input = { folder: project, run_id: "build", model: "test" };
  const proposal = { build: "echo build > steps", run: "echo run >> steps" };
  gateway.request = async () => ({ choices: [{ message: { content: JSON.stringify(proposal) } }] });
  const build = (options = {}, checkout = project) =>
    gateway.invoke("build", { ...input, ...options }, (event) => events.push(event), checkout);
  return { build, gateway, project, events, proposal };
}

test("Build & Run requires a configured route and discovers with read-only tools before approval", async (t) => {
  const { build, gateway, project, events, proposal } = await build_setup(t);
  await assert.rejects(build({ model: "missing" }), /connected model/);
  await writeFile(path.join(project, "README.md"), "Development instructions");
  const answer = gateway.request;
  gateway.request = async (_, { messages, tools }) => {
    assert.deepEqual(
      tools.map((tool) => tool.function.name),
      ["read_file", "list_directory"]
    );
    if (messages.length === 2) {
      assert.match(messages[1].content, /README.md/);
      return calls(
        ["run_command", { command: "echo unexpected > steps" }],
        ["read_file", { path: "README.md" }]
      );
    }
    assert.match(messages.at(-2).content, /Unknown tool/);
    assert.equal(messages.at(-1).content, "Development instructions");
    return answer();
  };
  const review = await build();
  assert.deepEqual(review.proposal, proposal);
  const steps = path.join(project, "steps");
  await assert.rejects(readFile(steps), { code: "ENOENT" });
  gateway.request = () => assert.fail("saved commands should not use inference");
  await build({ key: review.key, approved: proposal });
  assert.deepEqual((await readFile(steps, "utf8")).trim().split(/\s+/), ["build", "run"]);
  await build();
  assert.deepEqual(
    events.filter((event) => ["build", "run"].includes(event.state)).map((event) => event.state),
    ["build", "run", "build", "run"]
  );
  gateway.request = answer;
  assert.deepEqual((await build({ configure: true })).proposal, proposal);
  gateway.request = () => assert.fail("only approved changes should be saved");
  await build();
});

test(
  "Build & Run does not launch after failure and Stop interrupts long-running commands",
  { timeout: 10000 },
  async (t) => {
    const { gateway, build, events, proposal } = await build_setup(t);
    const { key } = await build();
    await assert.rejects(build({ key, approved: { ...proposal, build: "exit 12" } }), /exited 12/);
    assert.ok(!events.some((event) => event.state === "run"));
    const active = build({
      key,
      approved: {
        build: "",
        run: `"${process.execPath}" -e "console.log('ready');setTimeout(()=>{},30000)"`,
      },
    });
    const stopped = assert.rejects(active, { name: "AbortError" });
    await t.waitFor(() =>
      events.some((event) => event.state === "output" && event.label.includes("ready"))
    );
    await assert.rejects(build({ run_id: "duplicate" }), /idle project/);
    await gateway.invoke("stop", "build");
    await stopped;
    assert.equal(gateway.runs.size, 0);
  }
);

test("Build & Run scopes approvals to the actual checkout and branch", async (t) => {
  const { project, build, proposal, events } = await build_setup(t);
  const git = (...args) => execFileSync("git", args, { cwd: project, stdio: "pipe" });
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-m",
    "initial"
  );
  const { key } = await build();
  await build({ key, approved: proposal });
  git("switch", "-c", "feature");
  await assert.rejects(build({ key, approved: proposal }), /Checkout changed/);
  const feature = await build();
  assert.notEqual(feature.key, key);
  const linked = await mkdtemp(path.join(tmpdir(), "hush-linked-"));
  t.after(() => rm(linked, { recursive: true, force: true }));
  git("worktree", "add", linked, "main");
  const tree = await realpath(linked);
  const linked_review = await build({}, tree);
  assert.notEqual(linked_review.key, key);
  assert.equal(events.filter((event) => event.state === "target").at(-1).branch, "main");
  await build(
    { key: linked_review.key, approved: { build: "", run: "echo linked > steps" } },
    tree
  );
  assert.equal((await readFile(path.join(tree, "steps"), "utf8")).trim(), "linked");
});

test("range reads batch, reject invalid bounds and only suppress identical results", async (t) => {
  const { gateway, project, run } = await setup(t);
  const path_name = "lines.txt";
  const line = "a".repeat(500);
  await writeFile(path.join(project, path_name), `skip\n${line}\r\ntail`);
  const range = ["read_file", { path: path_name, start_line: 2, end_line: 2 }];
  let count = 0;
  gateway.request = async (_, body) => {
    if (++count === 1)
      return calls(
        range,
        range,
        ["read_file", { path: path_name, start_line: 0 }],
        ["edit_file", { path: path_name, old_text: line, new_text: "changed" }],
        range
      );
    const results = body.messages.slice(-5).map((message) => message.content);
    assert.equal(results[0], line + "\r\n");
    assert.match(results[1], /Identical output/);
    assert.match(results[2], /positive line/);
    assert.equal(results[4], "changed\r\n");
    return done;
  };
  assert.equal((await run()).turn_usage.requests, 2);
});

test("brief test output only shortens successful runs", async (t) => {
  const { gateway, run } = await setup(t);
  let count = 0;
  const command = `"${process.execPath}" -e "console.log('start'+'x'.repeat(2000)+'end');`;
  gateway.request = async (_, body) => {
    if (++count === 1)
      return calls(
        ["run_command", { command: command + '"', brief_tests: true }],
        ["run_command", { command: command + 'process.exit(1)"', brief_tests: true }]
      );
    assert.ok(body.messages.at(-2).content.length < 900);
    assert.match(body.messages.at(-2).content, /end/);
    assert.match(body.messages.at(-1).content, /exited 1.\nstart/);
    return done;
  };
  await run();
});

test("short replies and rapid follow-ups update summaries without extra requests", async (t) => {
  const { gateway, input } = await setup(t);
  input.summary = { text: "test" };
  let count = 0;
  gateway.request = async () => structuredClone(++count === 1 ? done : detailed);
  const first = await gateway.invoke("chat", input);
  assert.equal(first.summary, "Done");
  input.summary = { text: "again", previous: first.summary, last_completed: Date.now() };
  const second = await gateway.invoke("chat", input);
  assert.match(second.summary, /Done Detailed outcome/);
  assert.equal(count, 2);
  assert.equal(second.turn_usage.summary, 0);
});

test("large chats retain prompts, recent exchanges and exact recall without exposing project tools", async (t) => {
  const { gateway, input } = await setup(t);
  const original = "a".repeat(18000) + "\nDecision: keep it\n" + "b".repeat(18000);
  input.messages = [
    { role: "user", content: "Original objective" },
    { role: "assistant", content: original },
    ...Array.from({ length: 4 }, (_, i) => [
      { role: "user", content: `Keep ${i}` },
      { role: "assistant", content: `Answer ${i}` },
    ]).flat(),
    ...input.messages,
  ];
  const history = structuredClone(input.messages);
  let count = 0;
  gateway.request = async (_, body) => {
    assert.deepEqual(
      body.tools.map((tool) => tool.function.name),
      ["recall_reply"]
    );
    if (++count === 1) {
      assert.equal(body.messages[0].content, "Original objective");
      assert.match(body.messages[1].content, /Decision: keep it/);
      assert.ok(body.messages[1].content.length < 1600);
      assert.deepEqual(body.messages.slice(2), history.slice(2));
      return calls(["recall_reply", { turn: "1" }]);
    }
    assert.equal(body.messages.at(-1).content, original);
    return done;
  };
  const result = await gateway.invoke("chat", input);
  assert.equal(result.turn_usage.requests, 2);
  assert.deepEqual(input.messages, history);
  gateway.request = async (_, body) => {
    if (body.tools) throw new Error("HTTP 400 Unsupported tools");
    assert.deepEqual(body.messages, history);
    return done;
  };
  assert.equal((await gateway.invoke("chat", input)).turn_usage.requests, 2);
});

test("Claude caching is request-local and usage includes tool rounds and cache hits", async (t) => {
  const { gateway, input, run } = await setup(t);
  const prompt = "task ".repeat(3400);
  input.messages[0].content = prompt;
  input.model = "anthropic/claude-sonnet-4";
  let count = 0;
  gateway.request = async (_, body) => {
    assert.equal(body.messages.at(-1).content[0].cache_control.type, "ephemeral");
    const response =
      ++count === 1 ? calls(["read_file", { path: "missing" }]) : structuredClone(done);
    response.usage = {
      prompt_tokens: 5000,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: count === 1 ? 0 : 4200 },
    };
    return response;
  };
  const { turn_usage } = await run();
  assert.equal(input.messages[0].content, prompt);
  assert.equal(turn_usage.cached, 4200);
  assert.equal(turn_usage.input, 10000);
  assert.equal(turn_usage.output, 40);
  assert.ok(turn_usage.instructions > 0 && turn_usage.results > 0 && turn_usage.user > 0);
});

test("turn usage separates reported totals from estimated input shares", () => {
  const html = render_turn_usage({
    requests: 2,
    input: 100,
    output: 20,
    cached: 60,
    user: 20,
    results: 60,
    summary: 25,
  });
  assert.match(html, /2 requests.*120 tokens/s);
  assert.match(html, /60%.*60 cached.*40 uncached/);
  assert.match(html, /Prompt.*--share:25%.*Tool results.*--share:75%/s);
  assert.match(html, /Includes 25 summary tokens/);
});

test("turn usage distinguishes partial and absent cache reports", () => {
  assert.equal(render_turn_usage(undefined), "");
  const unknown = render_turn_usage({ requests: 1, incomplete: true });
  assert.match(unknown, /1 request<.*Partial.*Cache not reported/s);
  assert.doesNotMatch(unknown, /usage-mix|NaN/);
  const partial = render_turn_usage({ input: 100, cached: 50, cache_unknown: true });
  assert.match(partial, /50 cached.*partial data/);
  assert.doesNotMatch(partial, /uncached|50%/);
});

const research_request = ["delegate_research", { question: "Trace the sample file" }];

test("research selects a cheaper managed route, isolates context and accounts for both models", async (t) => {
  const { gateway, input, run, events, project } = await setup(t);
  await writeFile(path.join(project, "sample"), "sample data");
  input.model = "openai/primary";
  const worker = "openai/small";
  const rate = (input, output, tools = true) => ({
    input_cost_per_token: input,
    output_cost_per_token: output,
    supports_function_calling: tools,
  });
  const prices = {
    [input.model]: rate(5, 10),
    [worker]: rate(1, 2),
    "openai/no-tools": rate(0.1, 0.1, false),
    "openai/alias": rate(0.1, 0.1),
    "openai/expensive-output": rate(0.1, 11),
    "openai/not-connected": rate(0.1, 0.1),
    "gemini/other": rate(0.1, 0.1),
  };
  gateway.deployments = async () => [
    {
      model_name: "openai/*",
      model_info: {
        hush_models: Object.keys(prices).filter((id) => id !== "openai/not-connected"),
      },
    },
    { model_name: "openai/alias" },
  ];
  const requests = [];
  gateway.request = async (url, body) => {
    if (url.startsWith("/public/")) return prices;
    requests.push(structuredClone(body));
    const response = [
      calls(research_request),
      calls(
        ["read_file", { path: "sample" }],
        ["write_file", { path: "sample", content: "bad" }],
        ["read_file", { path: ".env" }]
      ),
      { choices: [{ message: { role: "assistant", content: "Found evidence" } }] },
      structuredClone(done),
    ][requests.length - 1];
    response.usage = { prompt_tokens: 10, completion_tokens: 3 };
    return response;
  };
  const { turn_usage } = await run();
  assert.deepEqual(
    requests.map((req) => req.model),
    [input.model, worker, worker, input.model]
  );
  assert.equal(requests[1].max_tokens, 1000);
  assert.deepEqual(
    requests[1].tools.map((tool) => tool.function.name),
    ["read_file", "list_directory"]
  );
  assert.doesNotMatch(JSON.stringify(requests[1].messages), /Work here/);
  assert.equal(requests[2].messages.at(-3).content, "sample data");
  assert.match(requests[2].messages.at(-2).content, /Unknown tool/);
  assert.match(requests[2].messages.at(-1).content, /Private paths/);
  assert.equal(requests[3].messages.at(-1).content, "Found evidence");
  assert.doesNotMatch(JSON.stringify(requests[3].messages), /sample data/);
  assert.equal(turn_usage.requests, 4);
  assert.equal(turn_usage.input, 40);
  assert.equal(turn_usage.output, 12);
  assert.ok(events.some((event) => event.state === "status" && event.label.includes(worker)));
});

test("unpriced models stay on the original route", async (t) => {
  const { gateway, input, run } = await setup(t);
  input.model = "chatgpt/primary";
  gateway.deployments = async () => [
    { model_name: "chatgpt/*", model_info: { hush_models: [input.model, "chatgpt/mini"] } },
  ];
  const requests = [];
  gateway.request = async (url, body) => {
    if (url.startsWith("/public/")) return {};
    requests.push(body);
    return requests.length === 1 ? calls(research_request) : structuredClone(done);
  };
  await run();
  assert.deepEqual(
    requests.map((req) => req.model),
    [input.model, input.model]
  );
  assert.match(requests[1].messages.at(-1).content, /No cheaper/);
});

test("research limits nested loops and batched delegations", async (t) => {
  const { gateway, input, run } = await setup(t);
  input.model = "gemini/large";
  gateway.research_route = async () => "gemini/small";
  const workers = [];
  let results;
  gateway.request = async (_, body) => {
    if (body.model !== input.model) {
      workers.push(body.tools);
      return calls(["list_directory", { path: "." }]);
    }
    if (body.messages.at(-1).role === "user")
      return calls(research_request, research_request, research_request);
    results = body.messages.slice(-3);
    return structuredClone(done);
  };
  await run();
  assert.equal(workers.length, 8);
  assert.equal(workers[3], undefined);
  for (const result of results) assert.match(result.content, /budget used/);
});

test("resumed investigations project full batches and recall omitted evidence without changing the checkpoint", async (t) => {
  const { gateway, input, project } = await setup(t);
  const activity = [];
  for (let i = 0; i < 12; i++) {
    const batch = calls(
      ["read_file", { path: `file-${i}.js` }],
      ["read_file", { path: `detail-${i}.js` }]
    ).choices[0].message;
    activity.push(batch);
    for (const call of batch.tool_calls) {
      call.id += `_${i}`;
      activity.push({
        role: "tool",
        tool_call_id: call.id,
        content: "x".repeat(7000) + `evidence ${call.id}` + "y".repeat(7000),
      });
    }
  }
  const original = structuredClone(activity);
  const checkpoint = { data: { activity, entry: { turns: [{}] } }, save() {} };
  gateway.context_catalog = { test: { max_input_tokens: 12000 } };
  let count = 0;
  gateway.request = async (_, body) => {
    assert.equal(body.max_tokens, 3000);
    assert.ok(Buffer.byteLength(JSON.stringify(body)) < 27000);
    const pending = [];
    for (const message of body.messages) {
      if (message.role === "assistant") pending.push(...message.tool_calls.map((call) => call.id));
      if (message.role === "tool") assert.equal(message.tool_call_id, pending.shift());
    }
    assert.deepEqual(pending, []);
    if (!count++) return calls(["recall_result", { result: "1", offset: 7001 }]);
    assert.match(body.messages.at(-1).content, /^evidence call_0_0/);
    return { ...done, usage: { prompt_tokens: 7111, completion_tokens: 3 } };
  };
  const { turn_usage } = await gateway.invoke("agent", input, null, project, checkpoint);
  assert.equal(turn_usage.compactions, 2);
  assert.equal(turn_usage.context.budget, 9000);
  assert.ok(turn_usage.context.estimate <= 9000);
  assert.ok(turn_usage.context.original > 100000);
  assert.deepEqual(checkpoint.data.activity.slice(0, original.length), original);
  assert.match(render_turn_usage(turn_usage), /7,111 reported.*2 compacted requests/);
});

test("oversized prompts fail locally while image URLs are not counted as text", async (t) => {
  const { gateway, input } = await setup(t);
  gateway.context_catalog = { test: { max_input_tokens: 8192 } };
  let requests = 0;
  gateway.request = async () => {
    requests++;
    return done;
  };
  input.messages[0].content = "a".repeat(30000);
  await assert.rejects(gateway.invoke("chat", input), /Context too large.*budget 6144/);
  assert.equal(requests, 0);
  input.messages[0].content = [
    { type: "image_url", image_url: { url: "data:image/png;base64," + "A".repeat(60000) } },
  ];
  const { turn_usage } = await gateway.invoke("chat", input);
  assert.ok(turn_usage.context.estimate > 2048);
  assert.equal(requests, 1);
});

test("architecture overviews report changed sources and outlines retain line numbers", async (t) => {
  const { gateway, project, run } = await setup(t);
  const guide = ".agents/docs/overview.md";
  const source = "main.js";
  await writeFile(
    path.join(project, source),
    "// Notes\nexport class Demo {\n  render() {\n    draw();\n  }\n}"
  );
  const overview = `# Rendering\n<!-- hush-sources ${"0".repeat(64)}\nmain.js\n-->`;
  const read = ["read_file", { path: guide }];
  let count = 0;
  gateway.request = async (_, body) => {
    const last = body.messages.at(-1).content;
    switch (++count) {
      case 1:
        assert.match(body.messages[0].content, /\.agents\/docs\/INDEX.md/);
        return calls(["write_file", { path: guide, content: overview }], read);
      case 2: {
        assert.match(last, /Guide may be stale/);
        const hash = last.match(/fingerprint: ([a-f0-9]{64})/)[1];
        return calls(
          ["edit_file", { path: guide, old_text: "0".repeat(64), new_text: hash }],
          read,
          ["read_file", { path: source, outline: true }]
        );
      }
      case 3:
        assert.match(body.messages.at(-2).content, /^# Rendering/);
        assert.match(last, /2: export class Demo.*\n3: render/);
        assert.doesNotMatch(last, /draw/);
        await writeFile(path.join(project, source), "export class Next {}");
        return calls(read);
      default:
        assert.match(last, /Guide may be stale/);
        return done;
    }
  };
  await run();
});

async function wait_for_question(sessions, id) {
  for (let i = 0; i < 100; i++) {
    const record = sessions.records.get(id);
    if (record?.resolve_answer) return record.task;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail("Expected a pending decision");
}

test("a project decision survives restart, accepts only the current owner and retains budget and plan", async (t) => {
  const { gateway, project, input } = await setup(t);
  const projects = [{ folder: project }];
  const dir = path.join(project, "pending");
  const alerts = [];
  const notify = (notification) => alerts.push(notification);
  const sessions = new GatewaySessions(gateway, dir, undefined, notify);
  const request = session_request({ ...input, limits: { tokens: 100 } });
  const id = request.run_id;
  const responses = [
    calls(["update_plan", { text: "done: Review\nworking: Choose format" }]),
    calls(["ask_user", { text: "Which format?" }]),
  ];
  gateway.request = async () => ({
    ...responses.shift(),
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
  const original = sessions.run(panel(), "agent", request, projects);
  const task = await wait_for_question(sessions, id);
  assert.equal(task.limits.tokens, 100);
  assert.equal(task.objective, "Work here");
  assert.equal(task.status, "waiting_for_user");
  assert.deepEqual(alerts, [{ outcome: "waiting", preview: "Which format?" }]);
  gateway.controller.abort();
  assert.equal(await original, null);
  const next = new Gateway(project);
  next.state = "ready";
  const restored = new GatewaySessions(next, dir, undefined, notify);
  const owner = panel();
  const events = [];
  owner.send = (_, event) => events.push(structuredClone(event));
  next.request = t.mock.fn(async (_, body) => {
    assert.deepEqual(body.messages.at(-1), { role: "user", content: "JSON" });
    assert.equal(body.messages.at(-2).role, "tool");
    return calls(["complete_task", { text: "Checked JSON." }]);
  });
  const resumed = restored.run(owner, "resumeSession", id, projects);
  assert.deepEqual(await wait_for_question(restored, id), task);
  assert.deepEqual(alerts, [{ outcome: "waiting", preview: "Which format?" }]);
  assert.equal(next.request.mock.callCount(), 0);
  const answer = { id, question_id: task.question_id, text: "JSON" };
  assert.throws(() => restored.answer(panel(), answer), /pending/);
  assert.throws(() => restored.answer(owner, { ...answer, question_id: "old" }), /pending/);
  restored.answer(owner, answer);
  assert.throws(() => restored.answer(owner, answer), /pending/);
  const result = await resumed;
  assert.equal(result.turn_usage.requests, 3);
  assert.equal(result.choices[0].message.content, "Checked JSON.");
  const turn = { steps: [] };
  for (const event of events) apply_progress(turn, event);
  assert.equal(turn.task.status, "completed");
  assert.equal(turn.task.question, undefined);
  assert.match(render_transcript([turn]), /Which format\?[\s\S]*JSON[\s\S]*done: Review/);
});

test("stop cancels a waiting decision without requesting another completion", async (t) => {
  const { gateway, project, input } = await setup(t);
  const dir = path.join(project, "pending");
  const sessions = new GatewaySessions(gateway, dir);
  const owner = panel();
  const request = session_request(input);
  gateway.request = t.mock.fn(async () => calls(["ask_user", { text: "Choose?" }]));
  const run = sessions.run(owner, "agent", request, [{ folder: project }]);
  await wait_for_question(sessions, request.run_id);
  await sessions.stop(owner, request.run_id);
  assert.deepEqual(await run, { stopped: true });
  assert.equal(gateway.request.mock.callCount(), 1);
  assert.deepEqual(new GatewaySessions(gateway, dir).pending(), []);
});

test("planned work gets a bounded completion check and preserves explicit blockers", async (t) => {
  const { gateway, project, input } = await setup(t);
  const sessions = new GatewaySessions(gateway, path.join(project, "pending"));
  const request = session_request(input);
  const responses = [
    calls(["update_plan", { text: "verifying: Run tests" }]),
    done,
    calls(["report_blocker", { text: "Missing credentials." }]),
  ];
  gateway.request = async () => responses.shift();
  const result = await sessions.run(panel(), "agent", request, [{ folder: project }]);
  assert.equal(result.turn_usage.requests, 3);
  assert.equal(result.choices[0].message.content, "Missing credentials.");
  assert.equal(sessions.records.get(request.run_id).task.status, "blocked");
});

test("research shares the primary token and API estimate limits using worker prices", async (t) => {
  const { gateway, input, run } = await setup(t);
  input.model = "openai/primary";
  gateway.research_route = async () => "openai/small";
  const rate = (input_cost_per_token) => ({ input_cost_per_token, output_cost_per_token: 1 });
  for (const limits of [{ usd: 8 }, { tokens: 4 }]) {
    input.limits = limits;
    const models = [];
    gateway.request = async (url, body) => {
      if (url.startsWith("/public/")) return { "openai/primary": rate(5), "openai/small": rate(1) };
      models.push(body.model);
      assert.ok(models.length <= 2);
      return {
        ...(models.length === 1 ? calls(research_request) : done),
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      };
    };
    const result = await run();
    assert.equal(result.task_status, "blocked");
    assert.deepEqual(models, ["openai/primary", "openai/small"]);
    assert.equal(result.turn_usage.requests, 2);
    if (limits.usd) assert.equal(result.turn_usage.estimated_usd, 8);
  }
});

test("metered requests fail closed without usage or prices", async (t) => {
  const { gateway, input, run } = await setup(t);
  input.limits = { tokens: 100 };
  gateway.request = async () => calls(["list_directory", { path: "." }]);
  assert.match((await run()).choices[0].message.content, /missing usage/);
  input.limits = { usd: 1 };
  gateway.request = async () => ({});
  assert.match((await run()).choices[0].message.content, /no API pricing/);
});

test("retries and summaries count requests without enforcing legacy caps", async (t) => {
  const { gateway, input, run } = await setup(t);
  input.limits = { requests: 1 };
  input.summary = { text: "Work here" };
  let attempts = 0;
  gateway.request = async (...args) => {
    if (++attempts === 1) {
      args[6]("retry");
      return structuredClone(detailed);
    }
    return done;
  };
  const result = await run();
  assert.equal(result.choices[0].message.content, long_reply);
  assert.equal(result.turn_usage.requests, 3);
  assert.equal(result.summary_error, undefined);
});

test("notify only for fresh questions, not snapshots or repeated progress", () => {
  const task = { status: "waiting_for_user", question_id: "one" };
  const event = { state: "task", task };
  assert.equal(new_question(undefined, event), true);
  assert.equal(new_question(task, event), false);
  assert.equal(new_question({ ...task, question_id: "two" }, event), true);
  assert.equal(new_question(undefined, { state: "snapshot", task }), false);
});
