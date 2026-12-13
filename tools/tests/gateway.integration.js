import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Gateway } from "../../desktop/gateway.js";

test("Hush provisions a private gateway and routes a saved model after restart", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hush test-"));
  const provider = createServer(async (request, response) => {
    if (request.url !== "/v1/chat/completions" || request.method !== "POST") {
      response.writeHead(404).end();
      return;
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    const input = JSON.parse(body);
    response.setHeader("Content-Type", "application/json");
    response.end(
      JSON.stringify({
        id: "chatcmpl-local",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: input.model,
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: `echo: ${input.messages[0].content}` },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      })
    );
  });
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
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
  const original_fetch = globalThis.fetch;
  let catalog = ["gpt-4o-mini"];
  t.mock.method(globalThis, "fetch", async (url, options) => {
    if (String(url) === "https://api.openai.com/v1/models") {
      return Response.json({ data: catalog.map((id) => ({ id })) });
    }
    if (options?.body && String(url).includes("/model/")) {
      const body = JSON.parse(options.body);
      if (body.model_name === "openai/*") {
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
  await gateway.stop();
  gateway = new Gateway(root);
  await gateway.start();
  assert.equal(gateway.state, "ready", gateway.error);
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
  await gateway.invoke("spend");
});
