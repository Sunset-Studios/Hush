import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { Gateway } from "../../desktop/gateway.js";
import { price_usage } from "../../desktop/gateway_usage.js";

function usage(model, total_spend = 0) {
  return { model, total_spend, requests: 2, input_tokens: 1000, output_tokens: 500 };
}

const rate = { input_cost_per_token: 0.001, output_cost_per_token: 0.004 };

test("subscription estimates use matching API rates without changing spend", () => {
  const rows = price_usage([usage("chatgpt/a"), usage("openai/a", 1), usage("chatgpt/b")], {
    "chatgpt/a": { input_cost_per_token: 0, output_cost_per_token: 0 },
    a: { ...rate, litellm_provider: "openai" },
    "openai/b": rate,
  });
  assert.deepEqual(
    rows.map((row) => [row.model, row.total_spend, row.api_estimate]),
    [
      ["openai/a", 1, 3],
      ["chatgpt/a", 0, 3],
      ["chatgpt/b", 0, 3],
    ]
  );
});

test("missing, unrelated and incomplete prices leave usage intact", () => {
  const row = usage("chatgpt/a");
  for (const prices of [
    {},
    { a: { ...rate, litellm_provider: "anthropic" } },
    { a: { input_cost_per_token: 0.01 } },
    { a: { input_cost_per_token: 0, output_cost_per_token: 0 } },
  ]) {
    assert.deepEqual(price_usage([{ ...row }], prices), [{ ...row, api_estimate: null }]);
  }
  assert.throws(() => price_usage([{ ...row, requests: null }], {}), /Invalid model usage/);
});

async function usage_gateway(t) {
  const root = await mkdtemp(path.join(tmpdir(), "hush-usage-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const gateway = new Gateway(root);
  gateway.state = "ready";
  await mkdir(gateway.token_dir);
  await writeFile(
    path.join(gateway.token_dir, "auth.json"),
    JSON.stringify({
      access_token: "local-token",
      account_id: "local-account",
      refresh_token: "private",
    })
  );
  return gateway;
}

test("subscription usage returns only sanitized account limits and credits", async (t) => {
  const gateway = await usage_gateway(t);
  const request = t.mock.method(globalThis, "fetch", async () =>
    Response.json({
      email: "private",
      plan_type: "pro",
      credits: { balance: "0.00" },
      rate_limit: {
        allowed: false,
        primary_window: { used_percent: 40, limit_window_seconds: 18000, reset_at: 1800000000 },
        secondary_window: { used_percent: 101, limit_window_seconds: 604800 },
      },
    })
  );
  assert.deepEqual(await gateway.invoke("subscriptionUsage"), {
    plan: "Pro",
    limited: true,
    credits: 0,
    windows: [
      { label: "5-hour", remaining: 60, reset: 1800000000 },
      { label: "Weekly", remaining: 0, reset: null },
    ],
  });
  const [url, options] = request.mock.calls[0].arguments;
  assert.equal(url, "https://chatgpt.com/backend-api/wham/usage");
  assert.equal(options.redirect, "error");
  assert.deepEqual(options.headers, {
    Authorization: "Bearer local-token",
    "ChatGPT-Account-Id": "local-account",
  });
});

test("usage handles missing, expired and malformed sessions without exposing secrets", async (t) => {
  const gateway = await usage_gateway(t);
  const request = t.mock.method(
    globalThis,
    "fetch",
    async () => new Response("private", { status: 401 })
  );
  assert.deepEqual(await gateway.invoke("subscriptionUsage"), {
    message: "ChatGPT session expired",
  });
  request.mock.mockImplementation(async () => Response.json({ error: "private" }));
  await assert.rejects(gateway.invoke("subscriptionUsage"), {
    message: "ChatGPT usage unavailable",
  });
  const file = path.join(gateway.token_dir, "auth.json");
  await writeFile(file, "private");
  await assert.rejects(gateway.invoke("subscriptionUsage"), {
    message: "ChatGPT usage unavailable",
  });
  await rm(file);
  assert.equal(await gateway.invoke("subscriptionUsage"), null);
  assert.equal(request.mock.callCount(), 2);
});
