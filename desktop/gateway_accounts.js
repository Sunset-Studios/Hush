import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { client, methods, ndJsonStream, PROTOCOL_VERSION } from "@agentclientprotocol/sdk";

const clients = {
  openai: { binary: "codex", name: "Codex", url: "https://developers.openai.com/codex/cli/" },
  anthropic: {
    binary: "claude",
    name: "Claude Code",
    url: "https://code.claude.com/docs/en/quickstart",
  },
  gemini: {
    binary: "agy",
    name: "Antigravity CLI",
    url: "https://antigravity.google/docs/getting-started?tab=cli",
  },
};

function account_client(provider) {
  if (!Object.hasOwn(clients, provider)) throw new Error("Unknown account provider.");
  return clients[provider];
}

export function installation_url(provider) {
  return account_client(provider).url;
}

// Keep provider credentials in the installed clients, never in Hush's renderer or database.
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

async function with_client(provider, signal, run) {
  const { binary, name } = account_client(provider);
  const cwd = await mkdtemp(path.join(tmpdir(), "hush-account-"));
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(300000)]);
  function launch(args) {
    deadline.throwIfAborted();
    const child = spawn(binary, args, {
      cwd,
      env: client_environment(),
      windowsHide: true,
      signal: deadline,
    });
    child.stdin.on("error", (error) => {
      if (error.code !== "EPIPE") child.emit("error", error);
    });
    return child;
  }
  try {
    return await run(launch, cwd);
  } catch (error) {
    deadline.throwIfAborted();
    if (error.code === "ENOENT") throw new Error(`Install ${name} to use this account.`);
    throw error;
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
}

function command(launch, args, input = "") {
  return new Promise((resolve, reject) => {
    const child = launch(args);
    let stdout = "",
      stderr = "";
    child.stdout.setEncoding("utf8").on("data", (data) => {
      stdout += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data) => {
      stderr = (stderr + data).slice(-4096);
    });
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, stdout: stdout.trim(), stderr }));
    child.stdin.end(input);
  });
}

async function verify_login(provider, launch, interactive) {
  const codex = provider === "openai";
  const args = codex ? ["login", "status"] : ["auth", "status"];
  const result = await command(launch, args);
  if (result.code === 0) {
    const valid = codex
      ? /Logged in using ChatGPT/i.test(result.stderr + result.stdout)
      : JSON.parse(result.stdout).authMethod === "claude.ai";
    if (valid) return;
    throw new Error(`Switch ${clients[provider].name} to account login first.`);
  }
  if (!interactive) throw new Error(`Reconnect ${clients[provider].name} in Add provider.`);
  const login = await command(launch, codex ? ["login"] : ["auth", "login", "--claudeai"]);
  if (login.code !== 0) throw new Error(`Sign in with ${clients[provider].name} and retry.`);
  await verify_login(provider, launch, false);
}

async function antigravity(launch, cwd, prompt) {
  const file = path.join(homedir(), ".gemini", "antigravity-cli", "settings.json");
  const settings = await readFile(file, "utf8").catch((error) => {
    if (error.code === "ENOENT") return "{}";
    throw error;
  });
  const config = JSON.parse(settings);
  if (config.modelProvider || config.gcp?.project)
    throw new Error("Switch Antigravity to personal Google sign-in first.");
  const child = launch(["acp", "--sandbox"]);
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
    throw new Error("Antigravity failed. Check sign-in and Gemini access in agy.");
  } finally {
    child.kill();
  }
}

export class AccountRoutes {
  constructor(root, signal) {
    this.file = path.join(root, "accounts.json");
    this.signal = signal;
  }

  async models() {
    const saved = await readFile(this.file, "utf8").catch((error) => {
      if (error.code === "ENOENT") return "[]";
      throw error;
    });
    return JSON.parse(saved)
      .filter((provider) => Object.hasOwn(clients, provider))
      .map((provider) => `account/${provider}`);
  }

  async configure(provider, connect) {
    account_client(provider);
    if (connect) {
      await with_client(provider, this.signal, (launch, cwd) =>
        provider === "gemini" ? antigravity(launch, cwd) : verify_login(provider, launch, true)
      );
    }
    const others = (await this.models())
      .map((id) => id.split("/")[1])
      .filter((id) => id !== provider);
    if (connect) others.push(provider);
    await writeFile(this.file, JSON.stringify(others), { mode: 0o600 });
  }

  async chat(model, messages, signal) {
    if (!(await this.models()).includes(model))
      throw new Error("Reconnect this account in Add provider.");
    const provider = model.slice("account/".length);
    const prompt = messages
      .map(({ role, content }) => {
        if (typeof content !== "string")
          throw new Error("Account routes support text and text files only.");
        return `${role}: ${content}`;
      })
      .join("\n\n");
    const answer = await with_client(
      provider,
      AbortSignal.any([signal, this.signal]),
      async (launch, cwd) => {
        if (provider === "gemini") return antigravity(launch, cwd, prompt);
        await verify_login(provider, launch, false);
        const args =
          provider === "openai"
            ? [
                "exec",
                "--ignore-user-config",
                "--skip-git-repo-check",
                "--ephemeral",
                "--sandbox",
                "read-only",
                "-",
              ]
            : [
                "-p",
                "--tools",
                "",
                "--strict-mcp-config",
                "--disable-slash-commands",
                "--no-session-persistence",
                "--output-format",
                "text",
              ];
        const result = await command(launch, args, prompt);
        if (result.code !== 0)
          throw new Error(`${clients[provider].name} failed. Check sign-in and plan limits.`);
        return result.stdout;
      }
    );
    if (!answer) throw new Error("No response from the account client.");
    return { choices: [{ message: { role: "assistant", content: answer } }] };
  }
}
