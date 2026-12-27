export function task_limits({ requests = 80, tokens = 0, usd = 0 } = {}) {
  if (
    !Number.isSafeInteger(requests) ||
    requests < 1 ||
    requests > 500 ||
    !Number.isSafeInteger(tokens) ||
    tokens < 0 ||
    !Number.isFinite(usd) ||
    usd < 0
  )
    throw new Error("Use 1–500 requests, whole tokens and a nonnegative dollar limit.");
  return { requests, tokens, usd };
}
