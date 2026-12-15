import assert from "node:assert/strict";
import test from "node:test";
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
