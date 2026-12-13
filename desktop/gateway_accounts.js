import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

import { ChatGPT } from "./gateway_chatgpt.js";
import { prepare_antigravity } from "./gateway_runtime.js";

// Antigravity owns Google sign-in and must not inherit API or cloud credentials.
function client_environment() {
  const env = {};
  for (const key of [
    "HOME",
    "USER",
    "USERPROFILE",
    "LOCALAPPDATA",
    "APPDATA",
    "SystemRoot",
    "TEMP",
    "TMP",
    "TMPDIR",
    "LANG",
    "DISPLAY",
    "WAYLAND_DISPLAY",
    "XDG_RUNTIME_DIR",
    "DBUS_SESSION_BUS_ADDRESS",
    "XDG_DATA_HOME",
    "XDG_CONFIG_HOME",
  ]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  env.PATH = [
    process.env.PATH,
    path.join(homedir(), ".local", "bin"),
    "/opt/homebrew/bin",
    "/usr/local/bin",
  ]
    .filter(Boolean)
    .join(path.delimiter);
  return env;
}

async function with_client(binary, signal, prompt) {
  const cwd = await mkdtemp(path.join(tmpdir(), "hush-account-"));
  try {
    signal.throwIfAborted();
    const child = spawn(binary, ["acp", "--process-per-session", "--sandbox"], {
      cwd,
      env: client_environment(),
      windowsHide: true,
      signal,
    });
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") child.emit("error", error);
    });
    try {
      return await antigravity(child, cwd, prompt);
    } finally {
      child.kill();
    }
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

async function check_google_settings() {
  const file = path.join(homedir(), ".gemini", "antigravity-cli", "settings.json");
  const settings = await readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const config = JSON.parse(settings);
  if (config.modelProvider || config.gcp?.project)
    throw new Error("Switch Antigravity to personal Google sign-in first.");
}

async function antigravity(child, cwd, prompt) {
  child.stderr.resume();
  await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("spawn", resolve);
  });
  const stream = ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
  let answer = "";
  const app = client({ name: "Hush" });
  app.onRequest(methods.client.session.requestPermission, () => ({
    outcome: { outcome: "cancelled" },
  }));
  app.onNotification(methods.client.session.update, ({ params: { update } }) => {
    if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text")
      answer += update.content.text;
  });
  try {
    return await app.connectWith(stream, async (connection) => {
      const request = (method, params) => connection.request(method, params);
      await request(methods.agent.initialize, {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: "hush", version: "1.0.0" },
      });
      if (!prompt) await request(methods.agent.authenticate, { methodId: "oauth-personal" });
      const session = await request(methods.agent.session.new, { cwd, mcpServers: [] });
      const sessionId = session.sessionId;
      const options = session.configOptions?.find((item) => item.id === "model")?.options ?? [];
      const models = options.flatMap((item) => item.options ?? [item]);
      const gemini = models.find((item) => /gemini/i.test(item.name));
      if (!gemini) throw new Error("No Gemini model available in Antigravity.");
      if (!prompt) return;
      await request(methods.agent.session.setMode, { sessionId, modeId: "default" });
      await request(methods.agent.session.setConfigOption, {
        sessionId,
        configId: "model",
        value: gemini.value,
      });
      await request(methods.agent.session.prompt, {
        sessionId,
        prompt: [{ type: "text", text: prompt }],
      });
      return answer;
    });
  } catch (error) {
    if (error.code === -32000) throw new Error("Reconnect Google in Add provider.");
    throw new Error("Antigravity failed. Check Google sign-in and Gemini access.");
  }
}

export class AccountRoutes {
  constructor(root, signal, desktop) {
    this.root = root;
    this.chatgpt = new ChatGPT(root, desktop);
    this.runtime = prepare_antigravity;
    this.file = path.join(root, "accounts.json");
    this.signal = signal;
  }

  async models() {
    const saved = await readFile(this.file, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    const session = await this.chatgpt.record();
    const models =
      session?.models.map(({ slug, display_name }) => ({
        id: `account/openai/${slug}`,
        display_name: display_name || slug,
        object: "model",
      })) ?? [];
    if (JSON.parse(saved).includes("gemini"))
      models.push({ id: "account/gemini", object: "model" });
    return models;
  }

  async google(signal, prompt) {
    await check_google_settings();
    return with_client(await this.runtime(this.root, signal), signal, prompt);
  }

  async configure(provider, connect) {
    if (this.configuring) throw new Error("An account change is already in progress.");
    this.configuring = new AbortController();
    const signal = AbortSignal.any([
      this.signal,
      this.configuring.signal,
      AbortSignal.timeout(connect ? 300000 : 20000),
    ]);
    try {
      if (provider === "openai") {
        if (connect) await this.chatgpt.connect(signal);
        else await this.chatgpt.disconnect(signal);
      } else if (provider === "gemini") {
        if (connect) await this.google(signal);
        signal.throwIfAborted();
        await writeFile(this.file, JSON.stringify(connect ? ["gemini"] : []), { mode: 0o600 });
      } else throw new Error("Account sign-in is unavailable for this provider.");
    } catch (error) {
      signal.throwIfAborted();
      throw error;
    } finally {
      this.configuring = null;
    }
  }

  async chat(model, messages, signal) {
    const deadline = AbortSignal.any([signal, this.signal, AbortSignal.timeout(300000)]);
    let answer;
    if (model.startsWith("account/openai/")) {
      answer = await this.chatgpt.chat(model.slice("account/openai/".length), messages, deadline);
    } else {
      if (model !== "account/gemini" || !(await this.models()).some((item) => item.id === model))
        throw new Error("Reconnect this account in Add provider.");
      const prompt = messages
        .map(({ role, content }) => {
          if (typeof content !== "string")
            throw new Error("Gemini accounts support text and text files only.");
          return `${role}: ${content}`;
        })
        .join("\n\n");
      answer = await this.google(deadline, prompt);
      deadline.throwIfAborted();
    }
    if (!answer) throw new Error("No response from the account client.");
    return { choices: [{ message: { role: "assistant", content: answer } }] };
  }
}
