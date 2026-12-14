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

// Keep API keys out of process arguments and provider diagnostics out of the UI.
export async function discover_models(python, request, signal, token_dir, on_code) {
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
