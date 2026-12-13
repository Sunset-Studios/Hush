import { spawn, execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { postgres_binary, prepare_runtime } from "./gateway_runtime.js";
import { discover_models } from "./gateway_providers.js";
import { AccountRoutes } from "./gateway_accounts.js";

const run = promisify(execFile);
const host = "127.0.0.1";
const secret = () => randomBytes(32).toString("hex");

async function free_port() {
  const server = createServer();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const port = server.address().port;
      server.close(() => resolve(port));
    });
  });
}

async function stop_child(child) {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 10000);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    child.kill("SIGTERM");
  });
}

export class Gateway {
  controller = new AbortController();
  state = "starting";

  constructor(root, desktop) {
    this.root = root;
    this.accounts = new AccountRoutes(root, this.controller.signal, desktop);
  }

  async start() {
    try {
      await this.initialize();
      this.controller.signal.throwIfAborted();
      this.state = "ready";
      console.log("Hush gateway ready:", this.url);
    } catch (error) {
      if (!this.controller.signal.aborted) this.fail(error);
      await this.stop();
    }
  }

  fail(error) {
    this.state = "failed";
    this.error = error.message;
    console.error("Hush gateway:", error.message);
    void this.stop();
  }

  stop() {
    this.controller.abort();
    return (this.stopping ??= this.shutdown());
  }

  async shutdown() {
    await stop_child(this.proxy);
    await stop_child(this.database);
  }

  launch(label, command, args, env) {
    this.controller.signal.throwIfAborted();
    const child = spawn(command, args, {
      cwd: this.root,
      env,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let detail = "";
    for (const stream of [child.stdout, child.stderr])
      stream.on("data", (chunk) => {
        detail = (detail + chunk).slice(-3000);
      });
    child.once("error", (error) => this.fail(error));
    child.once("exit", (code, signal) => {
      if (this.controller.signal.aborted) return;
      for (const value of Object.values(this.keys)) detail = detail.replaceAll(value, "[redacted]");
      console.error(detail);
      this.fail(new Error(`${label} exited (${signal ?? code}). Check the desktop log.`));
    });
    return child;
  }

  async initialize() {
    const { root } = this;
    const { signal } = this.controller;
    await mkdir(root, { recursive: true, mode: 0o700 });
    const data = path.join(root, "postgres");
    const credentials = path.join(root, "credentials.json");
    if (!existsSync(credentials)) {
      if (existsSync(data))
        throw new Error("Restore Hush credentials.json before starting the existing database.");
      await writeFile(
        credentials,
        JSON.stringify({ password: secret(), master: `sk-${secret()}`, salt: `sk-${secret()}` }),
        { mode: 0o600, flag: "wx" }
      );
    }
    this.keys = JSON.parse(await readFile(credentials, "utf8"));
    this.state = "preparing runtime";
    const python = await prepare_runtime(root, signal);
    this.state = "starting PostgreSQL";
    if (!existsSync(data)) {
      const pending = path.join(root, "postgres.init");
      const password = path.join(root, "init.password");
      await rm(pending, { recursive: true, force: true });
      await writeFile(password, this.keys.password + "\n", { mode: 0o600 });
      try {
        await run(
          postgres_binary("initdb"),
          [
            "-D",
            pending,
            "-U",
            "hush",
            "--auth=scram-sha-256",
            `--pwfile=${password}`,
            "--locale=C",
            "--encoding=UTF8",
          ],
          { signal, windowsHide: true, timeout: 60000 }
        );
        await rename(pending, data);
      } finally {
        await rm(password, { force: true });
      }
    }
    const port = await free_port();
    this.database = this.launch(
      "PostgreSQL",
      postgres_binary("postgres"),
      ["-D", data, "-h", host, "-p", String(port), "-c", "unix_socket_directories="],
      process.env
    );
    let ready = false;
    this.database.stderr.on("data", (chunk) => {
      if (chunk.toString().includes("database system is ready to accept connections")) ready = true;
    });
    const deadline = Date.now() + 60000;
    while (!ready) {
      if (Date.now() > deadline) throw new Error("PostgreSQL startup timed out");
      await delay(100, null, { signal });
    }
    this.state = "starting LiteLLM";
    const proxy_port = await free_port();
    this.url = `http://${host}:${proxy_port}`;
    this.proxy = this.launch(
      "LiteLLM",
      python,
      [
        "-u",
        "-c",
        "from litellm_cli.main import proxy_server; proxy_server()",
        "--host",
        host,
        "--port",
        String(proxy_port),
      ],
      {
        ...process.env,
        PATH: `${path.dirname(python)}${path.delimiter}${process.env.PATH}`,
        DATABASE_URL: `postgresql://hush:${this.keys.password}@${host}:${port}/postgres`,
        LITELLM_MASTER_KEY: this.keys.master,
        LITELLM_SALT_KEY: this.keys.salt,
        STORE_MODEL_IN_DB: "True",
        LITELLM_LOCAL_MODEL_COST_MAP: "True",
        LITELLM_TELEMETRY: "False",
      }
    );
    const timeout = Date.now() + 120000;
    while (true) {
      try {
        const health = await this.request("/health/readiness", undefined, this.keys.master, 3000);
        if (health.db !== "connected") throw new Error(`Database status: ${health.db}`);
        break;
      } catch (error) {
        if (Date.now() > timeout) throw new Error(`LiteLLM startup timed out: ${error.message}`);
        await delay(350, null, { signal });
      }
    }
    const key_file = path.join(root, "router.key");
    if (!existsSync(key_file)) {
      const result = await this.request("/key/generate", { models: [] }, this.keys.master);
      await writeFile(key_file, result.key, { flag: "wx", mode: 0o600 });
    }
    this.router_key = await readFile(key_file, "utf8");
    await this.request("/v1/models");
  }

  async request(
    route,
    body,
    key = this.router_key,
    timeout = 120000,
    signal = this.controller.signal,
    method = body ? "POST" : "GET"
  ) {
    const response = await fetch(this.url + route, {
      method,
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      redirect: "error",
      signal: AbortSignal.any([this.controller.signal, signal, AbortSignal.timeout(timeout)]),
    });
    if (!response.ok)
      throw new Error(`LiteLLM ${route}: HTTP ${response.status} ${response.statusText}`);
    return response.json();
  }

  async deployments() {
    const deployments = [];
    for (let page = 1; ; page++) {
      const result = await this.request(
        `/v2/model/info?page=${page}&size=100`,
        undefined,
        this.keys.master
      );
      deployments.push(...result.data);
      if (page >= result.total_pages || !result.data.length) return deployments;
    }
  }

  async register_provider({ provider, apiKey }) {
    const ids = await discover_models(provider, apiKey, this.controller.signal);
    const name = `${provider}/*`;
    const existing = (await this.deployments()).find((item) => item.model_name === name);
    if (existing && !existing.model_info.hush_models)
      throw new Error("Provider alias already in use.");
    const deployment = {
      model_name: name,
      litellm_params: { model: name, api_key: apiKey },
      model_info: { hush_models: ids },
    };
    if (existing) {
      await this.request(
        `/model/${existing.model_info.id}/update`,
        deployment,
        this.keys.master,
        30000,
        this.controller.signal,
        "PATCH"
      );
    } else {
      await this.request("/model/new", deployment, this.keys.master);
    }
    return ids;
  }

  async invoke(action, input) {
    if (action === "status") return { state: this.state, error: this.error };
    if (this.state !== "ready") throw new Error(`Hush gateway: ${this.state}`);
    switch (action) {
      case "models": {
        const names = new Set(
          (await this.deployments()).flatMap(
            (item) => item.model_info.hush_models ?? [item.model_name]
          )
        );
        const data = Array.from(names, (id) => ({ id, object: "model" }));
        data.push(...(await this.accounts.models()));
        return { object: "list", data };
      }
      case "connectAccount":
      case "disconnectAccount":
        if (this.chat_controller) throw new Error("Wait for the current chat to finish.");
        return this.accounts.configure(input, action === "connectAccount");
      case "registerProvider":
        return this.register_provider(input);
      case "spend":
        return this.request("/global/spend/models", undefined, this.keys.master);
      case "addModel": {
        const { name, model, apiKey, apiBase } = input;
        if (!name || !model) throw new Error("Model name and provider/model required");
        if (name.startsWith("account/")) throw new Error("Reserved account alias.");
        await this.request(
          "/model/new",
          { model_name: name, litellm_params: { model, api_key: apiKey, api_base: apiBase } },
          this.keys.master
        );
        return name;
      }
      case "stop":
        this.chat_controller?.abort();
        this.accounts.configuring?.abort();
        return;
      case "chat": {
        if (this.accounts.configuring) throw new Error("Finish connecting your account first.");
        if (this.chat_controller) throw new Error("A request is already running");
        this.chat_controller = new AbortController();
        try {
          if (input.model.startsWith("account/")) {
            return await this.accounts.chat(
              input.model,
              input.messages,
              this.chat_controller.signal
            );
          }
          return await this.request(
            "/v1/chat/completions",
            {
              model: input.model,
              messages: input.messages,
              stream: false,
            },
            this.router_key,
            120000,
            this.chat_controller.signal
          );
        } finally {
          this.chat_controller = null;
        }
      }
      default:
        throw new Error("Unknown gateway operation");
    }
  }
}
