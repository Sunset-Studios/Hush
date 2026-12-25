import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Gateway } from "../../desktop/gateway.js";

test("Hush provisions a private gateway and routes a saved model after restart", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hush test-"));
  let catalog = ["gpt-4o-mini"];
  let free_model;
  const provider = createServer(async (request, response) => {
    if (request.url.startsWith("/v1/models") && request.headers["anthropic-version"]) {
      assert.equal(request.headers["x-api-key"], "local-test");
      const next = request.url.includes("after_id=claude-a");
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          data: [{ id: next ? "claude-b" : "claude-a" }],
          has_more: !next,
          last_id: "claude-a",
        })
      );
      return;
    }
    if (request.url.startsWith("/v1beta/models")) {
      assert.equal(request.headers["x-goog-api-key"], "local-test");
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          models: [{ name: "models/gemini-flash" }, { name: "models/gemini-embedding-2" }],
        })
      );
      return;
    }
    if (request.url === "/v1/models") {
      assert.match(request.headers.authorization, /^Bearer local-test/);
      response.setHeader("Content-Type", "application/json");
      response.end(JSON.stringify({ data: catalog.map((id) => ({ id })) }));
      return;
    }
    if (request.url === "/responses") {
      assert.equal(request.headers.authorization, "Bearer local-subscription");
      const result = {
        id: "resp_1",
        object: "response",
        created_at: Math.floor(Date.now() / 1000),
        status: "completed",
        model: "gpt-6.1-sol",
        output: [
          {
            type: "message",
            role: "assistant",
            id: "msg_1",
            status: "completed",
            content: [{ type: "output_text", text: "subscription", annotations: [] }],
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 },
      };
      response.setHeader("Content-Type", "text/event-stream");
      response.end(
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: result })}\n\n`
      );
      return;
    }
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    if (request.headers.authorization === "Bearer local-free") free_model = input.model;
    const last = input.messages.at(-1);
    const calling = input.tools && last.role === "user";
    const message = { role: "assistant", content: `echo: ${input.messages[0].content}` };
    if (calling) {
      message.content = null;
      message.tool_calls = [
        {
          type: "function",
          id: "call_write",
          function: {
            name: "write_file",
            arguments: JSON.stringify({ path: "src/test.txt", content: "first" }),
          },
        },
        {
          type: "function",
          id: "call_edit",
          function: {
            name: "edit_file",
            arguments: JSON.stringify({
              path: "src/test.txt",
              old_text: "first",
              new_text: "second",
            }),
          },
        },
      ];
    } else if (input.tools) {
      message.content = input.messages
        .slice(-2)
        .map((item) => `${item.tool_call_id}: ${item.content}`)
        .join("\n");
    }
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({
        id: `chatcmpl-local-${input.model}`,
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: input.model,
        choices: [
          {
            index: 0,
            finish_reason: calling ? "tool_calls" : "stop",
            message,
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })
    );
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${provider.address().port}`;
  const launch = Gateway.prototype.launch;
  t.mock.method(Gateway.prototype, "launch", function (label, command, args, env) {
    if (label === "LiteLLM") env.CHATGPT_API_BASE = base;
    return launch.call(this, label, command, args, env);
  });
  let gateway = new Gateway(root);
  t.after(async () => {
    provider.close();
    await gateway.stop();
    await rm(root, { recursive: true, force: true });
  });
  await gateway.start();
  assert.equal(gateway.state, "ready", gateway.error);
  const unauthenticated = await fetch(`${gateway.url}/v1/models`);
  assert.ok([401, 403].includes(unauthenticated.status));
  await gateway.invoke("addModel", {
    name: "test-router",
    model: "openai/gpt-4o-mini",
    apiKey: "local-test",
    apiBase: `http://127.0.0.1:${provider.address().port}/v1`,
  });
  const project = await mkdtemp(path.join(tmpdir(), "hush-project-"));
  t.after(() => rm(project, { recursive: true, force: true }));
  const events = [];
  const answer = await gateway.invoke(
    "agent",
    { project, model: "test-router", messages: [{ role: "user", content: "Change the file" }] },
    (event) => events.push(event),
    project
  );
  assert.deepEqual(
    events.map((event) => event.state),
    ["model", "model", "running", "done", "running", "done", "model", "model"]
  );
  for (const index of [0, 6]) {
    assert.ok(events[index].started_at > 0);
    assert.ok(events[index + 1].success);
    assert.ok(events[index + 1].duration_ms >= events[index + 1].headers_ms);
  }
  assert.equal(
    answer.choices[0].message.content,
    "call_write: File written.\ncall_edit: File edited."
  );
  assert.equal(await readFile(path.join(project, "src/test.txt"), "utf8"), "second");
  const original_fetch = globalThis.fetch;
  const discover = gateway.discover.bind(gateway);
  for (const [provider, expected] of [
    ["gemini", ["gemini/gemini-flash"]],
    ["anthropic", ["anthropic/claude-a", "anthropic/claude-b"]],
  ]) {
    assert.deepEqual(
      await discover({ provider, key: "local-test", base }, gateway.controller.signal),
      expected
    );
  }
  gateway.discover = async (request, signal, on_code) => {
    if (request.provider === "chatgpt") {
      await writeFile(
        path.join(gateway.token_dir, "pending.json"),
        JSON.stringify({
          access_token: "local-subscription",
          refresh_token: "local-refresh",
          account_id: "local-account",
          expires_at: Date.now() / 1000 + 3600,
        })
      );
    }
    return discover({ ...request, base }, signal, on_code);
  };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (options?.body && String(url).includes("/model/")) {
      const body = JSON.parse(options.body);
      if (body.model_name === "openai/*" || body.model_name === "free/*") {
        body.litellm_params.api_base = `http://127.0.0.1:${provider.address().port}/v1`;
        options.body = JSON.stringify(body);
      }
    }
    return original_fetch(url, options);
  });
  await gateway.invoke("registerProvider", { provider: "openai", apiKey: "local-test" });
  assert.ok((await gateway.invoke("models")).data.some((item) => item.id === "openai/gpt-4o-mini"));
  catalog = ["gpt-4o", "gpt-4o-mini"];
  await gateway.invoke("registerProvider", { provider: "openai", apiKey: "local-test-2" });
  const subscription = await gateway.invoke("connectAccount", "openai");
  assert.ok(subscription.includes("chatgpt/gpt-6.1-sol"));
  await gateway.stop();
  gateway = new Gateway(root);
  await gateway.start();
  assert.equal(gateway.state, "ready", gateway.error);
  assert.ok(
    (await gateway.invoke("models")).data.some((item) => item.id === "chatgpt/gpt-6.1-sol")
  );
  const chat = await gateway.invoke("chat", {
    model: "chatgpt/gpt-6.1-sol",
    messages: [{ role: "user", content: "test" }],
  });
  assert.equal(chat.choices[0].message.content, "subscription");
  await gateway.invoke("disconnectAccount", "openai");
  const models = await gateway.invoke("models");
  assert.ok(models.data.some((model) => model.id === "test-router"));
  assert.deepEqual(models.data.map((item) => item.id).sort(), [
    "openai/gpt-4o",
    "openai/gpt-4o-mini",
    "test-router",
  ]);
  const routed = await gateway.invoke("chat", {
    model: "openai/gpt-4o",
    messages: [{ role: "user", content: "provider" }],
  });
  assert.equal(routed.choices[0].message.content, "echo: provider");
  const result = await gateway.invoke("chat", {
    model: "test-router",
    messages: [{ role: "user", content: "hello" }],
  });
  assert.equal(result.choices[0].message.content, "echo: hello");
  const deadline = Date.now() + 30000;
  let spend = await gateway.invoke("spend");
  while (spend.length < 3 && Date.now() < deadline) {
    await delay(1000);
    spend = await gateway.invoke("spend");
  }
  const account = spend.find((row) => row.model === "chatgpt/gpt-6.1-sol");
  assert.ok(account, JSON.stringify(spend));
  assert.equal(account.requests, 1);
  assert.equal(account.input_tokens, 10);
  assert.equal(account.output_tokens, 5);
  assert.equal(account.total_spend, 0);
  assert.ok(
    spend.some((row) => row.model.includes("gpt-4o") && row.api_estimate > 0),
    JSON.stringify(spend)
  );
  assert.ok(
    spend.some((row) => row.model.includes("gpt-4o") && Number(row.total_spend) > 0),
    JSON.stringify(spend)
  );

  const model = "free/vendor/chat:free";
  await gateway.save_provider("free", [model], "local-free");
  const free_reply = await gateway.invoke("chat", {
    model,
    messages: [{ role: "user", content: "free prompt" }],
  });
  assert.equal(free_model, "vendor/chat:free");
  assert.equal(free_reply.choices[0].message.content, "echo: free prompt");
});
