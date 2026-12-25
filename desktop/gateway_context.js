// Preserve every prompt and the last four exchanges. Only elide replies we can restore.
export function compact_history(messages) {
  const originals = new Map();
  if (messages.length < 11) return { messages, originals };
  let size = 0;
  for (const message of messages.slice(0, -1)) size += message.content?.length ?? 0;
  if (size < 32000) return { messages, originals };
  let turn = 0;
  const reduced = messages.map((message, index) => {
    if (message.role !== "assistant") return message;
    turn++;
    const text = message.content;
    if (index >= messages.length - 9 || typeof text !== "string" || text.length < 1600)
      return message;
    originals.set(String(turn), text);
    const decisions = text
      .slice(420, -420)
      .split("\n")
      .filter((line) => /\b(decided|agreed|chosen|must|requires?|blocker|decision)\b/i.test(line))
      .join("\n")
      .slice(0, 400);
    return {
      ...message,
      content: `${text.slice(0, 420)}\n[Condensed reply ${turn}; use recall_reply before relying on omitted details.]\n${decisions}\n${text.slice(-420)}`,
    };
  });
  return { messages: reduced, originals };
}

// Automatic caching routes need identical prefixes, not provider-specific request fields.
export function cache_messages(model, messages) {
  if (!model.startsWith("anthropic/claude-")) return messages;
  let length = 0;
  let breakpoint = -1;
  for (const [index, message] of messages.entries()) {
    if (typeof message.content !== "string") continue;
    length += message.content.length;
    if (length >= 16000 && message.content.trim() && ["user", "tool"].includes(message.role))
      breakpoint = index;
  }
  if (breakpoint < 0) return messages;
  const cached = messages.slice();
  const message = messages[breakpoint];
  cached[breakpoint] = {
    ...message,
    content: [{ type: "text", text: message.content, cache_control: { type: "ephemeral" } }],
  };
  return cached;
}

// Providers report totals, not attribution. Estimate the relative input mix from serialized sizes.
export function record_usage(stats, usage, messages, tools, summary) {
  const input = usage?.prompt_tokens ?? usage?.input_tokens;
  const output = usage?.completion_tokens ?? usage?.output_tokens;
  if (!Number.isFinite(input) || !Number.isFinite(output)) stats.incomplete = true;
  const cached =
    usage?.prompt_tokens_details?.cached_tokens ??
    usage?.input_tokens_details?.cached_tokens ??
    usage?.cache_read_input_tokens;
  const total =
    (input ?? 0) +
    (usage?.prompt_tokens == null
      ? (usage?.cache_read_input_tokens ?? 0) + (usage?.cache_creation_input_tokens ?? 0)
      : 0);
  stats.input += total;
  stats.output += output ?? 0;
  if (cached != null) stats.cached = (stats.cached ?? 0) + cached;
  else stats.cache_unknown = true;
  if (summary) {
    stats.summary += total + (output ?? 0);
    return;
  }
  const current = messages.findLastIndex((message) => message.role === "user");
  const sizes = {
    instructions: tools ? JSON.stringify(tools).length : 0,
    history: 0,
    user: 0,
    results: 0,
    activity: 0,
  };
  for (const [index, message] of messages.entries()) {
    const key =
      message.role === "system"
        ? "instructions"
        : index < current
          ? "history"
          : index === current
            ? "user"
            : message.role === "tool"
              ? "results"
              : "activity";
    const content = Array.isArray(message.content)
      ? message.content.map((part) => part.text ?? "").join("")
      : message.content;
    sizes[key] +=
      (content?.length ?? 0) +
      8 +
      (message.tool_calls ? JSON.stringify(message.tool_calls).length : 0);
  }
  const weight = Object.values(sizes).reduce((sum, size) => sum + size, 0) || 1;
  for (const [key, size] of Object.entries(sizes))
    stats[key] = (stats[key] ?? 0) + Math.round((total * size) / weight);
}
