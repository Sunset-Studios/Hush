export function task_limits({ tokens = 0, usd = 0 } = {}) {
  if (!Number.isSafeInteger(tokens) || tokens < 0 || !Number.isFinite(usd) || usd < 0)
    throw new Error("Use a nonnegative whole number of tokens and a nonnegative dollar limit.");
  return { tokens, usd };
}
