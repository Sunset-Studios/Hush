import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";

export function chat_models(provider, ids) {
  const models = new Set();
  const prefix = `${provider}/`;
  for (const value of ids) {
    const id = value.startsWith(prefix) ? value.slice(prefix.length) : value;
    if (!id || /[\s*]/.test(id)) continue;
    if (
      provider === "openai" &&
      (!/^(?:ft:)?(?:gpt-|chatgpt-|o\d)/.test(id) ||
        /(?:^|-)(?:audio|realtime|transcribe|tts|image|embedding|moderation|codex|deep-research|search|instruct|pro)(?:-|$)/.test(
          id
        ))
    )
      continue;
    if (
      provider === "gemini" &&
      (!/^(gemini-|gemma-)/.test(id) ||
        /(?:^|-)(?:tts|image|live|embedding|robotics-er|audio)(?:-|$)/i.test(id))
    )
      continue;
    models.add(prefix + id);
  }
  if (!models.size) throw new Error("No compatible chat models found in LiteLLM.");
  return [...models];
}

const preferred_free_models = [
  "z-ai/glm-5.3:free",
  "nvidia/nemotron-3-ultra-550b-a55b:free",
  "google/gemma-4-31b-it:free",
];

async function discover_free_models(key, signal) {
  const response = await fetch("https://openrouter.ai/api/v1/models/user", {
    headers: { Authorization: `Bearer ${key}` },
    signal: AbortSignal.any([signal, AbortSignal.timeout(30000)]),
    redirect: "error",
  });
  if (!response.ok)
    throw new Error(`OpenRouter sync failed (${response.status}). Check your API key and access.`);
  const { data } = await response.json();
  const available = new Set();
  for (const { id, pricing, architecture, supported_parameters } of data) {
    if (
      /^[\w.-]+\/[\w.-]+:free$/.test(id) &&
      pricing?.prompt === "0" &&
      pricing.completion === "0" &&
      Object.values(pricing).every((cost) => Number(cost) === 0) &&
      architecture?.output_modalities?.includes("text") &&
      supported_parameters?.includes("tools")
    )
      available.add(id);
  }
  if (!available.size)
    throw new Error("No free OpenRouter models with tool support are available.");
  const preferred = preferred_free_models.filter((id) => available.has(id));
  return chat_models("free", [...preferred, ...available]);
}

// Keep API keys out of process arguments and provider diagnostics out of the UI.
export async function discover_models(python, request, signal, token_dir, on_code) {
  if (request.provider === "free") return discover_free_models(request.key, signal);
  const script = await readFile(new URL("./gateway_providers.py", import.meta.url), "utf8");
  const login = request.provider === "chatgpt";
  const env = {
    ...process.env,
    LITELLM_LOCAL_MODEL_COST_MAP: "True",
    LITELLM_TELEMETRY: "False",
    CHATGPT_TOKEN_DIR: token_dir,
    CHATGPT_AUTH_FILE: "pending.json",
  };
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const child = execFile(
      python,
      ["-I", "-u", "-c", script],
      {
        env,
        signal,
        timeout: login ? 960000 : 45000,
        windowsHide: true,
      },
      (error, stdout) => {
        if (signal.aborted) return reject(new Error("Operation aborted."));
        const line = stdout?.split(/\r?\n/).find((line) => line.startsWith("HUSH_MODELS "));
        if (error || !line)
          return reject(
            new Error(
              login
                ? "LiteLLM sign-in failed. Check ChatGPT device code permissions."
                : "LiteLLM discovery failed. Check your key and model access."
            )
          );
        try {
          resolve(chat_models(request.provider, JSON.parse(line.slice("HUSH_MODELS ".length))));
        } catch (reason) {
          reject(reason);
        }
      }
    );
    if (login) {
      createInterface({ input: child.stdout }).on("line", (line) => {
        const code = /^2\) Enter code: ([A-Za-z0-9-]{4,32})$/.exec(line);
        if (code && !signal.aborted) on_code?.(code[1]);
      });
    }
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") reject(error);
    });
    child.stdin.end(JSON.stringify(request));
  });
}
