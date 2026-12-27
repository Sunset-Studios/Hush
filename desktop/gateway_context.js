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

// Allow for chat framing and cache annotations. Images are billed by resolution, not URL length.
function message_tokens(message) {
  let images = 0;
  if (Array.isArray(message.content)) {
    const content = message.content.filter((part) => part.type !== "image_url");
    images = message.content.length - content.length;
    message = { ...message, content };
  }
  return 8 + images * 2048 + Math.ceil(Buffer.byteLength(JSON.stringify(message)) / 3);
}

export function context_limits(model, catalog, output_cap) {
  const configured = Number(process.env.HUSH_CONTEXT_TOKENS ?? 32768);
  if (!Number.isSafeInteger(configured) || configured < 2048)
    throw new Error("HUSH_CONTEXT_TOKENS must be an integer of at least 2048.");
  const info = catalog?.[model] ?? catalog?.[model.slice(model.indexOf("/") + 1)];
  const limit = (value) => (Number.isSafeInteger(value) && value > 0 ? value : Infinity);
  const window = Math.min(configured, limit(info?.max_input_tokens));
  const output = Math.min(
    output_cap ?? 4096,
    Math.floor(window / 4),
    limit(info?.max_output_tokens)
  );
  return { budget: window - output, output };
}

// Keep one record per discarded batch. Tool output stays in a tool message, never in instructions.
function batch_note(batch, first_result) {
  const progress = batch.content?.slice(0, 220) ?? "";
  const calls = batch.tool_calls.map(({ function: call }, index) => {
    let source = "";
    try {
      const args = JSON.parse(call.arguments);
      source = args.path ?? args.command ?? args.question ?? "";
    } catch {
      source = "invalid arguments";
    }
    return `#${first_result + index} ${call.name} ${String(source).slice(0, 120)}`;
  });
  return [progress, ...calls].filter(Boolean).join(" | ");
}

// Project full checkpoint history onto a bounded request. Never split a tool batch or edit its arguments.
export function bound_context(messages, tools, budget) {
  const sizes = messages.map(message_tokens);
  let estimate =
    64 +
    Math.ceil(Buffer.byteLength(JSON.stringify(tools ?? [])) / 3) +
    sizes.reduce((a, b) => a + b, 0);
  const original = estimate;
  if (estimate <= budget) return { messages, context: { estimate, budget } };
  const projected = messages.slice();
  const current = messages.findLastIndex((message) => message.role === "user");
  const latest = messages.findLastIndex((message) => message.tool_calls?.length);
  let result = 0;
  let excerpts = 0;
  let omitted = 0;
  const recall = tools?.some((tool) => tool.function.name === "recall_result");
  function replace(index, message) {
    const size = message ? message_tokens(message) : 0;
    estimate += size - sizes[index];
    sizes[index] = size;
    projected[index] = message;
  }
  function excerpt(index) {
    const message = messages[index];
    if (message.role !== "tool") return;
    result++;
    const text = message.content;
    if (typeof text !== "string" || text.length < 800) return;
    const marker = recall
      ? `recall_result ${result} for details`
      : "excerpt; request a narrower range";
    replace(index, {
      ...message,
      content: `${text.slice(0, 320)}\n[${marker}]\n${text.slice(-240)}`,
    });
    excerpts++;
  }
  for (let index = current + 1; index < latest && estimate > budget; index++) excerpt(index);

  let dropped_results = 0;
  const notes = [];
  for (let index = 0; index < Math.max(current, latest) && estimate > budget;) {
    const message = messages[index];
    if (message.role === "system" || index === current) {
      index++;
      continue;
    }
    if (!omitted) estimate += 64;
    if (message.tool_calls?.length && index > current) {
      if (recall) notes.push(batch_note(message, dropped_results + 1));
      dropped_results += message.tool_calls.length;
    }
    const boundary = index < current ? "user" : "assistant";
    do {
      replace(index++, null);
      omitted++;
    } while (
      index < messages.length &&
      messages[index].role !== boundary &&
      messages[index].role !== "system"
    );
  }
  if (omitted && current >= 0) {
    const prompt = messages[current];
    const notice = `[Hush omitted ${omitted} older messages for space. Verify prior actions before repeating them.]\n`;
    const content =
      typeof prompt.content === "string"
        ? notice + prompt.content
        : [{ type: "text", text: notice }, ...prompt.content];
    estimate -= 64;
    replace(current, { ...prompt, content });
  }
  if (latest > current) {
    for (let index = latest + 1; index < messages.length && estimate > budget; index++)
      excerpt(index);
  }
  if (estimate > budget)
    throw new Error(
      `Context too large: estimated ${estimate} input tokens after compaction, budget ${budget}. Shorten the prompt or attachments, or increase HUSH_CONTEXT_TOKENS.`
    );
  if (notes.length && projected.at(-1).role === "tool") {
    const last = projected.at(-1);
    const memory = notes.join("\n").slice(-2400);
    replace(messages.length - 1, {
      ...last,
      content: `${last.content}\n[Previous investigation; recall_result 1-${dropped_results} available. Verify outcomes.]\n${memory}`,
    });
    if (estimate > budget) replace(messages.length - 1, last);
  }
  return {
    messages: projected.filter(Boolean),
    context: { estimate, budget, original, excerpts, omitted },
  };
}
