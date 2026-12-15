// Subscription entries have zero rates. Only use a matching OpenAI API model.
function api_estimate(row, prices) {
  const model = row.model || "";
  const subscription = model.startsWith("chatgpt/");
  const id = subscription ? `openai/${model.slice(8)}` : model;
  const bare = id.slice(id.indexOf("/") + 1);
  const provider = id.includes("/") ? id.split("/")[0] : null;
  const rate = prices[id] ?? prices[bare];
  if (!rate || (provider && rate.litellm_provider && rate.litellm_provider !== provider))
    return null;
  if (!prices[id] && provider !== "openai" && !rate.litellm_provider) return null;
  const { input_cost_per_token: input, output_cost_per_token: output } = rate;
  if (
    ![input, output].every((value) => Number.isFinite(value) && value >= 0) ||
    (subscription && !input && !output)
  )
    return null;
  return row.input_tokens * input + row.output_tokens * output;
}

export function price_usage(rows, prices) {
  for (const row of rows) {
    if (
      !Number.isFinite(row.total_spend) ||
      ![row.requests, row.input_tokens, row.output_tokens].every(
        (value) => Number.isSafeInteger(value) && value >= 0
      )
    )
      throw new Error("Invalid model usage data");
    row.api_estimate = api_estimate(row, prices);
  }
  return rows.sort((a, b) => b.total_spend - a.total_spend || b.requests - a.requests);
}
