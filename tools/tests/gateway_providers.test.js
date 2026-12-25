import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Gateway } from "../../desktop/gateway.js";
import { chat_models } from "../../desktop/gateway_providers.js";

test("existing ChatGPT logins pick up new LiteLLM models and retain them offline", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hush-catalog-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const deployments = [
    { model_name: "chatgpt/*", model_info: { hush_models: ["chatgpt/old"] } },
    { model_name: "openai/*", model_info: { hush_models: ["openai/gpt-4o"] } },
  ];
  const gateway = new Gateway(root);
  gateway.keys = { master: "test" };
  gateway.deployments = async () => deployments;
  const chat = { litellm_provider: "chatgpt", supported_endpoints: ["/v1/chat/completions"] };
  let reloads = 0;
  gateway.request = async (route) => {
    if (route === "/model/cost_map/source") return { source: "local" };
    if (route === "/reload/model_cost_map") {
      reloads++;
      return;
    }
    assert.equal(route, "/public/litellm_model_cost_map?catalog_only=true");
    return {
      "chatgpt/gpt-6.3-astra": chat,
      "chatgpt/retired": { ...chat, deprecation_date: "2025-01-01" },
      "chatgpt/responses": { ...chat, supported_endpoints: ["/v1/responses"] },
      "openai/other": chat,
    };
  };
  const [list, other] = await Promise.all([gateway.list_models(), gateway.list_models()]);
  assert.deepEqual(
    list.data.map((item) => item.id),
    ["chatgpt/gpt-6.3-astra", "openai/gpt-4o"]
  );
  assert.deepEqual(other, list);
  assert.deepEqual(await gateway.list_models(), list);
  assert.equal(reloads, 1);
  const offline = new Gateway(root);
  offline.keys = gateway.keys;
  offline.deployments = gateway.deployments;
  offline.request = async () => {
    throw new Error("offline");
  };
  t.mock.method(console, "warn", () => {});
  assert.deepEqual(await offline.list_models(), list);
  deployments.shift();
  assert.deepEqual(
    (await offline.list_models()).data.map((item) => item.id),
    ["openai/gpt-4o"]
  );
});

test("LiteLLM discovery normalizes provider prefixes and skips non-chat models", () => {
  assert.deepEqual(
    chat_models("gemini", [
      "gemini/gemini-flash",
      "gemini-embedding-2",
      "gemini-live-test",
      "imagen-3",
    ]),
    ["gemini/gemini-flash"]
  );
  assert.deepEqual(chat_models("anthropic", ["anthropic/claude-a", "claude-a", "claude-b"]), [
    "anthropic/claude-a",
    "anthropic/claude-b",
  ]);
  assert.deepEqual(
    chat_models("openai", ["gpt-4o", "gpt-image-1", "o3", "text-embedding-3-small"]),
    ["openai/gpt-4o", "openai/o3"]
  );
});

test("all chats use the virtual key; legacy and unsupported account routes are unavailable", async () => {
  const gateway = new Gateway("unused");
  gateway.state = "ready";
  gateway.router_key = "virtual";
  const calls = [];
  gateway.request = async (route, body, key) => calls.push([route, body.model, key]);
  for (const model of [
    "chatgpt/gpt-6-sol",
    "openai/gpt-4o",
    "anthropic/claude-a",
    "gemini/gemini-flash",
  ]) {
    await gateway.invoke("chat", { model, messages: [] });
    assert.deepEqual(calls.at(-1), ["/v1/chat/completions", model, "virtual"]);
  }
  for (const id of ["gemini", "anthropic"])
    await assert.rejects(gateway.invoke("connectAccount", id), /API key/);
  await assert.rejects(
    gateway.invoke("addModel", { name: "alias", model: "chatgpt/test" }),
    /ChatGPT/
  );
  await assert.rejects(gateway.invoke("chat", { model: "account/openai/old" }), /Reconnect/);
  assert.equal(calls.length, 4);
});

test("cancelled device code and failed registration preserve the existing ChatGPT session", async (t) => {
  const gateway = new Gateway("unused");
  gateway.state = "ready";
  gateway.token_dir = await mkdtemp(path.join(tmpdir(), "hush-login-"));
  t.after(() => rm(gateway.token_dir, { recursive: true, force: true }));
  const auth = path.join(gateway.token_dir, "auth.json");
  const pending = path.join(gateway.token_dir, "pending.json");
  await writeFile(auth, "previous");
  gateway.discover = async (request, signal, on_code) => {
    assert.equal(request.provider, "chatgpt");
    await writeFile(pending, "replacement");
    on_code("TEST-CODE");
    signal.throwIfAborted();
    return ["chatgpt/test"];
  };
  await assert.rejects(
    gateway.invoke("connectAccount", "openai", (code) => {
      assert.equal(code, "TEST-CODE");
      void gateway.invoke("stop");
    }),
    /aborted/
  );
  assert.equal(await readFile(auth, "utf8"), "previous");
  gateway.deployments = async () => {
    throw new Error("offline");
  };
  await assert.rejects(
    gateway.invoke("connectAccount", "openai", () => {}),
    /offline/
  );
  assert.equal(await readFile(auth, "utf8"), "previous");
  await assert.rejects(readFile(pending), { code: "ENOENT" });
});

test("OpenRouter sync prioritizes free tool models and routes only :free IDs", async (t) => {
  const gateway = new Gateway("unused");
  gateway.state = "ready";
  gateway.keys = { master: "test" };
  const model = {
    id: "vendor/chat:free",
    pricing: { prompt: "0", completion: "0" },
    architecture: { output_modalities: ["text"] },
    supported_parameters: ["tools"],
  };
  const data = [
    model,
    { ...model, id: "vendor/chat" },
    { ...model, id: "vendor/paid:free", pricing: { ...model.pricing, request: "1" } },
    { ...model, id: "vendor/image:free", architecture: { output_modalities: ["image"] } },
    { ...model, id: "vendor/plain:free", supported_parameters: [] },
    { ...model, id: "z-ai/glm-5.3:free" },
  ];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    assert.equal(url, "https://openrouter.ai/api/v1/models/user");
    assert.equal(options.headers.Authorization, "Bearer test-key");
    return Response.json({ data });
  });
  const deployments = [];
  gateway.deployments = async () => deployments;
  gateway.request = async (route, body) => {
    assert.equal(route, "/model/new");
    assert.equal(body.model_name, "free/*");
    assert.equal(body.litellm_params.model, "openrouter/*");
    deployments.push(body);
  };
  const input = { provider: "free", apiKey: "test-key" };
  await gateway.invoke("registerProvider", input);
  assert.deepEqual(
    (await gateway.list_models()).data.map(({ id }) => id),
    ["free/z-ai/glm-5.3:free", "free/vendor/chat:free"]
  );
  await assert.rejects(gateway.invoke("chat", { model: "free/vendor/chat" }), /free OpenRouter/);
  data.length = 0;
  await assert.rejects(gateway.invoke("registerProvider", input), /No free OpenRouter/);
});

test("each completion can recover on its last retry without changing the payload", async (t) => {
  const gateway = new Gateway(".");
  gateway.state = "ready";
  const bodies = [];
  t.mock.method(globalThis, "fetch", async (_, { body }) => {
    bodies.push(body);
    if (bodies.length <= 3) return new Response(null, { status: 500 });
    if (bodies.length === 5) return new Response(null, { status: 503 });
    const content = bodies.length === 4 ? "answer".repeat(90) : "summary";
    return Response.json({ choices: [{ message: { content } }] });
  });
  const result = await gateway.invoke("chat", {
    model: "test",
    messages: [{ role: "user", content: "hello" }],
    summary: { text: "hello" },
  });
  assert.equal(result.summary, "summary");
  assert.equal(result.turn_usage.requests, 6);
  assert.equal(bodies.length, 6);
  assert.deepEqual(bodies.slice(0, 4), Array(4).fill(bodies[0]));
  assert.notEqual(bodies[3], bodies[4]);
  assert.equal(bodies[4], bodies[5]);
});

test("persistent completion errors stop after three retries", async (t) => {
  const gateway = new Gateway(".");
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response(null, { status: 500, statusText: "Internal Server Error" })
  );
  await assert.rejects(
    gateway.request("/v1/chat/completions", {}),
    /HTTP 500 Internal Server Error after 3 retries/
  );
  assert.equal(fetch.mock.callCount(), 4);
});

test("permanent errors and model mutations are not retried", async (t) => {
  const gateway = new Gateway(".");
  const fetch = t.mock.method(
    globalThis,
    "fetch",
    async (url) => new Response(null, { status: url.endsWith("/model/new") ? 500 : 401 })
  );
  await assert.rejects(gateway.request("/v1/chat/completions", {}), /HTTP 401/);
  await assert.rejects(gateway.request("/model/new", {}), /HTTP 500/);
  assert.equal(fetch.mock.callCount(), 2);
});

test("Stop cancels a pending completion retry", async (t) => {
  const gateway = new Gateway(".");
  gateway.state = "ready";
  const fetch = t.mock.method(globalThis, "fetch", async () => new Response(null, { status: 500 }));
  const pending = gateway.invoke("chat", { model: "test", run_id: "run", messages: [] });
  await new Promise((resolve) => setImmediate(resolve));
  await gateway.invoke("stop", "run");
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(fetch.mock.callCount(), 1);
});
