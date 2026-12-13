import assert from "node:assert/strict";
import test from "node:test";
import { discover_models } from "../../desktop/gateway_providers.js";

const signal = new AbortController().signal;

test("Gemini follows page tokens and skips embedding-only models", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    assert.equal(url.origin, "https://generativelanguage.googleapis.com");
    assert.equal(headers["x-goog-api-key"], "test");
    const token = url.searchParams.get("pageToken");
    return Response.json({
      models: [
        { name: "models/embed", supportedGenerationMethods: ["embedContent"] },
        {
          name: `models/gemini-${token || "flash"}`,
          supportedGenerationMethods: ["generateContent"],
        },
      ],
      nextPageToken: token ? undefined : "pro",
    });
  });
  assert.deepEqual(await discover_models("gemini", "test", signal), [
    "gemini/gemini-flash",
    "gemini/gemini-pro",
  ]);
});

test("Anthropic uses versioned authentication and the last ID cursor", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, { headers }) => {
    assert.equal(headers["x-api-key"], "test");
    assert.equal(headers["anthropic-version"], "2023-06-01");
    const next = url.searchParams.get("after") === "claude-a";
    return Response.json({
      data: [{ id: next ? "claude-b" : "claude-a" }],
      has_more: !next,
      last_id: "claude-a",
    });
  });
  assert.deepEqual(await discover_models("anthropic", "test", signal), [
    "anthropic/claude-a",
    "anthropic/claude-b",
  ]);
});

test("OpenAI filters non-chat IDs, deduplicates and keeps errors free of the key", async (t) => {
  t.mock.method(globalThis, "fetch", async (url, { headers, redirect }) => {
    assert.equal(redirect, "error");
    if (headers.Authorization === "Bearer invalid") return new Response("invalid", { status: 401 });
    assert.equal(headers.Authorization, "Bearer test");
    return Response.json({
      data: ["gpt-4o", "gpt-4o", "gpt-image-1", "text-embedding-3-small", "o3"].map((id) => ({
        id,
      })),
    });
  });
  assert.deepEqual(await discover_models("openai", "test", signal), ["openai/gpt-4o", "openai/o3"]);
  await assert.rejects(discover_models("openai", "invalid", signal), /Check your API key/);
});
