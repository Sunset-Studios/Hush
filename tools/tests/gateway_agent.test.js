import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { render_transcript } from "../../app/session_markdown.js";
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
    if (requests.length === 2) return structuredClone(done);
    assert.deepEqual(events.at(-1), { state: "reply", label: "Done" });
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
  const events = [];
  const result = await gateway.invoke("chat", input, (event) => events.push(event));
  assert.deepEqual(events, [{ state: "reply", label: "Done" }]);
  assert.equal(requests, 2);
  assert.equal(result.choices[0].message.content, "Done");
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
  const transcript = transcript_entries([
    { text: "Earlier", reply: "Previous reply", steps: [] },
    {
      text: "Work here",
      reply: result.choices[0].message.content,
      steps: events.filter((event) => event.state !== "running"),
    },
  ]);
  assert.equal(
    Array.from(transcript, ({ role, text }) => (role === "Tool" ? text : `${role}: ${text}`)).join(
      "\n\n"
    ),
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
    /<strong>Checking<\/strong>.*1 tool call.*running · Read &lt;file&gt;.*<\/details>.*Read &lt;file&gt;/s
  );
  turn.steps.at(-1).state = "done";
  turn.reply = "**Finished**";
  assert.match(render_transcript(turns), /done · Read.*<strong>Finished<\/strong>.*Summarizing…/s);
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
  assert.match(html, /failed · `literal` &lt;script&gt;/);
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
  assert.match(
    html,
    /<details><summary>2 tool calls<\/summary>.*Read.*Build.*<\/details>.*Retrying/s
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
  assert.equal(await chat, done);
  assert.equal(gateway.runs.size, 1);
  requests.get("two").resolve(done);
  assert.equal(await second, done);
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
  sessions.finish(sender, other.run_id);
  await gateway.invoke("stop", `1:${other.run_id}`);
  await assert.rejects(stopped, /abort/i);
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
  assert.equal(requests.length, 2);
  assert.deepEqual(restored.pending(), []);
  const before_ack = new GatewaySessions(next, directory);
  const completed = await before_ack.run(sender, "resumeSession", input.run_id);
  assert.equal(completed.summary, "Done");
  assert.equal(requests.length, 2);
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
    return done;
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
  assert.equal(result.choices[0].message.content, "Done");
});
