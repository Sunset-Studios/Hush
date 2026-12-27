import { readFile } from "node:fs/promises";

// Subscription entries have zero rates. Only use a matching OpenAI API model.
export function api_rate(model, prices) {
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
  return rate;
}

function api_estimate(row, prices) {
  const rate = api_rate(row.model || "", prices);
  if (!rate) return null;
  return (
    row.input_tokens * rate.input_cost_per_token + row.output_tokens * rate.output_cost_per_token
  );
}

// Compare both directions so a cheaper prompt cannot hide more expensive completions.
export function research_model(primary, ids, prices) {
  const baseline = api_rate(primary, prices);
  if (!baseline) return null;
  const prefix = primary.split("/")[0] + "/";
  let best = null;
  let cost = Infinity;
  for (const id of ids) {
    if (!id.startsWith(prefix) || id === primary) continue;
    const rate = api_rate(id, prices);
    if (!rate?.supports_function_calling) continue;
    const { input_cost_per_token: input, output_cost_per_token: output } = rate;
    if (input >= baseline.input_cost_per_token || output >= baseline.output_cost_per_token)
      continue;
    if (input + output < cost) {
      best = id;
      cost = input + output;
    }
  }
  return best;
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

function subscription_window(window, fallback) {
  const used = window?.used_percent;
  if (!Number.isFinite(used) || used < 0) return null;
  const duration = window.limit_window_seconds;
  let label = fallback;
  if (Number.isSafeInteger(duration) && duration > 0) {
    if (duration === 604800) label = "Weekly";
    else if (duration % 3600 === 0) label = `${duration / 3600}-hour`;
    else label = `${Math.ceil(duration / 60)}-minute`;
  }
  let reset = window.reset_at;
  if (!Number.isFinite(reset) || reset <= 0) {
    const delay = window.reset_after_seconds;
    reset = Number.isFinite(delay) && delay >= 0 ? Date.now() / 1000 + delay : null;
  }
  return { label, remaining: Math.max(0, 100 - used), reset };
}

function subscription_details(data) {
  const limits = data?.rate_limit;
  const windows = [
    subscription_window(limits?.primary_window, "Primary"),
    subscription_window(limits?.secondary_window, "Secondary"),
  ].filter(Boolean);
  const plan =
    typeof data?.plan_type === "string" && /^[\w -]{1,40}$/.test(data.plan_type)
      ? data.plan_type.replaceAll("_", " ").replace(/\b\w/g, (letter) => letter.toUpperCase())
      : null;
  const balance = data?.credits?.balance;
  let credits = null;
  if (data?.credits?.unlimited === true) credits = "Unlimited";
  else if (
    (typeof balance === "number" || (typeof balance === "string" && balance.trim())) &&
    Number.isFinite(Number(balance))
  )
    credits = Number(balance);
  const limited = limits?.limit_reached === true || limits?.allowed === false;
  if (!plan && !windows.length && credits === null && !limited)
    throw new Error("Invalid usage response");
  return { plan, windows, credits, limited };
}

// Only read LiteLLM's active session. Opening usage must never start device login.
export async function subscription_usage(file, signal) {
  let saved;
  try {
    saved = await readFile(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw new Error("Cannot read ChatGPT session");
  }
  try {
    const { access_token, account_id } = JSON.parse(saved);
    if (!access_token) throw new Error("Missing token");
    const headers = { Authorization: `Bearer ${access_token}` };
    if (account_id) headers["ChatGPT-Account-Id"] = account_id;
    const response = await fetch("https://chatgpt.com/backend-api/wham/usage", {
      headers,
      redirect: "error",
      signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
    });
    if (response.status === 401) return { message: "ChatGPT session expired" };
    if (!response.ok) throw new Error("Usage request failed");
    return subscription_details(await response.json());
  } catch {
    signal.throwIfAborted();
    throw new Error("ChatGPT usage unavailable");
  }
}
