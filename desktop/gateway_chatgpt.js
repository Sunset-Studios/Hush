import { createHash, randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { createRemoteJWKSet, jwtVerify } from "jose";

const issuer = "https://auth.openai.com";
const resource = "https://api.openai.com/v1";
const keys = createRemoteJWKSet(new URL("/.well-known/jwks.json", issuer));
const registration = "dynamic_agent_client";
const permission = "chatgpt.tokens.use.direct";
const random = () => randomBytes(32).toString("base64url");

async function authorize(open_browser, host, previous, signal) {
  const state = random(),
    nonce = random(),
    verifier = random();
  const server = createServer();
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const redirect_uri = `http://127.0.0.1:${server.address().port}/auth/callback`;
    const url = new URL("/api/accounts/authorize", issuer);
    url.search = new URLSearchParams({
      client_id: previous?.client_id ?? registration,
      ...(!previous && { agent_name_hint: "Hush" }),
      ext_agent_host_id: host,
      response_type: "code",
      redirect_uri,
      resource,
      scope: `openid profile email offline_access resource.invoke ${permission}`,
      state,
      nonce,
      code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    });
    const callback = new Promise((resolve, reject) => {
      server.on("request", (req, res) => {
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("Content-Type", "text/plain; charset=utf-8");
        let params;
        try {
          params = new URL(req.url, redirect_uri).searchParams;
        } catch {
          return res.writeHead(400).end();
        }
        if (
          req.method !== "GET" ||
          `http://${req.headers.host}${req.url.split("?")[0]}` !== redirect_uri ||
          params.get("state") !== state
        ) {
          res.writeHead(400).end("Invalid sign-in request.");
          return;
        }
        const client_id = params.get("client_id") ?? previous?.client_id;
        const code = params.get("code");
        if (
          params.has("error") ||
          !code ||
          !client_id ||
          client_id === registration ||
          (previous && previous.client_id !== client_id)
        ) {
          res.writeHead(400).end("Sign-in cancelled or invalid. Return to Hush.");
          reject(new Error("ChatGPT sign-in cancelled or invalid."));
          return;
        }
        res.end("Return to Hush to finish connecting ChatGPT. You can close this tab.");
        resolve({ client_id, code, code_verifier: verifier, redirect_uri, nonce });
      });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    });
    const [result] = await Promise.all([callback, open_browser(url.href)]);
    return result;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}

async function exchange(params, signal, previous) {
  const response = await fetch(`${issuer}/api/accounts/oauth/token`, {
    method: "POST",
    body: new URLSearchParams({ ...params, resource }),
    signal,
    redirect: "error",
  });
  if (!response.ok) throw new Error("ChatGPT authorization failed. Reconnect in Add provider.");
  const tokens = await response.json();
  const scope = tokens.scope ?? previous?.scope;
  if (!scope?.split(" ").includes(permission))
    throw new Error("Allow ChatGPT plan usage to connect.");
  if (
    !tokens.access_token ||
    !(tokens.refresh_token || previous?.refresh_token) ||
    !(tokens.expires_in > 0) ||
    tokens.token_type?.toLowerCase() !== "bearer"
  )
    throw new Error("Incomplete ChatGPT authorization.");
  return {
    ...previous,
    client_id: params.client_id,
    scope,
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token ?? previous.refresh_token,
    id_token: tokens.id_token ?? previous?.id_token,
    expires: Date.now() + tokens.expires_in * 1000,
  };
}

async function request(session, endpoint, signal, body) {
  const response = await fetch(`${resource}/${endpoint}`, {
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      "Content-Type": "application/json",
    },
    method: body ? "POST" : "GET",
    body: JSON.stringify(body),
    signal,
    redirect: "error",
  });
  if (response.status === 429)
    throw new Error("ChatGPT usage limit reached. Check ChatGPT Settings → Usage.");
  if (!response.ok)
    throw new Error(
      `ChatGPT ${endpoint}: HTTP ${response.status}. Check plan access or reconnect.`
    );
  return response;
}

async function read_answer(response) {
  let buffer = "",
    answer = "";
  for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end).trimEnd();
      buffer = buffer.slice(end + 1);
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (data === "[DONE]") break;
      const event = JSON.parse(data);
      if (event.type === "response.output_text.delta") answer += event.delta;
      if (event.type === "response.completed" && event.response?.status === "completed") {
        return (
          answer ||
          event.response.output
            ?.flatMap((item) => item.content ?? [])
            .map((part) => part.text ?? part.refusal ?? "")
            .join("")
        );
      }
      if (["response.failed", "response.incomplete", "error"].includes(event.type))
        throw new Error("ChatGPT could not finish the response. Check plan limits.");
    }
  }
  throw new Error("ChatGPT stream ended before completion.");
}

export class ChatGPT {
  constructor(root, desktop) {
    this.file = path.join(root, "chatgpt.enc");
    this.host_file = path.join(root, "chatgpt-host");
    this.desktop = desktop;
  }

  storage() {
    const storage = this.desktop?.safeStorage;
    if (
      !storage?.isEncryptionAvailable() ||
      (process.platform === "linux" && storage.getSelectedStorageBackend() === "basic_text")
    )
      throw new Error("Unlock your OS credential store to use ChatGPT.");
    return storage;
  }

  async record() {
    try {
      return JSON.parse(await readFile(this.file, "utf8"));
    } catch (error) {
      if (error.code === "ENOENT") return null;
      throw error;
    }
  }

  async load() {
    const record = await this.record();
    if (!record) return null;
    const bytes = Buffer.from(record.encrypted, "base64");
    return JSON.parse(this.storage().decryptString(bytes));
  }

  // Catalog reads must not prompt for keychain access or block unrelated API providers.
  async save(session) {
    const bytes = this.storage().encryptString(JSON.stringify(session));
    const temp = `${this.file}.tmp`;
    await writeFile(
      temp,
      JSON.stringify({ models: session.models, encrypted: bytes.toString("base64") }),
      { mode: 0o600 }
    );
    await rename(temp, this.file);
  }

  async connect(signal) {
    this.storage();
    const previous = await this.load();
    let host;
    try {
      host = await readFile(this.host_file, "utf8");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
      host = `urn:uuid:${randomUUID()}`;
      await writeFile(this.host_file, host, { mode: 0o600, flag: "wx" });
    }
    const { nonce, ...grant } = await authorize(this.desktop.open_browser, host, previous, signal);
    const session = await exchange({ grant_type: "authorization_code", ...grant }, signal);
    const { payload } = await jwtVerify(session.id_token, this.desktop.keys ?? keys, {
      issuer,
      audience: session.client_id,
      requiredClaims: ["exp", "sub", "nonce"],
      algorithms: ["RS256"],
    });
    if (payload.nonce !== nonce || (previous && previous.subject !== payload.sub))
      throw new Error("ChatGPT sign-in identity mismatch.");
    session.subject = payload.sub;
    const response = await request(session, "models", signal);
    const { models } = await response.json();
    session.models = models
      .filter((item) => item.visibility === "list" && item.slug)
      .map(({ slug, display_name }) => ({ slug, display_name }));
    if (!session.models.length) throw new Error("No eligible models on this ChatGPT plan.");
    signal.throwIfAborted();
    await this.save(session);
  }

  async disconnect(signal) {
    const session = await this.load();
    if (!session) return;
    const response = await fetch(`${issuer}/api/accounts/oauth/revoke`, {
      method: "POST",
      signal,
      redirect: "error",
      body: new URLSearchParams({
        client_id: session.client_id,
        token: session.refresh_token,
        token_type_hint: "refresh_token",
      }),
    });
    if (!response.ok)
      throw new Error("ChatGPT disconnect failed. Retry or revoke in ChatGPT Settings.");
    await rm(this.file);
  }

  async chat(slug, messages, signal) {
    let session = await this.load();
    if (!session?.models.some((item) => item.slug === slug))
      throw new Error("Reconnect ChatGPT in Add provider.");
    if (session.expires < Date.now() + 60000) {
      session = await exchange(
        {
          grant_type: "refresh_token",
          client_id: session.client_id,
          refresh_token: session.refresh_token,
        },
        signal,
        session
      );
      await this.save(session);
    }
    const input = messages.map(({ role, content }) => ({
      role: role === "system" ? "developer" : role,
      content:
        typeof content === "string"
          ? content
          : content.map((part) =>
              part.type === "image_url"
                ? { type: "input_image", image_url: part.image_url.url }
                : { type: "input_text", text: part.text }
            ),
    }));
    return read_answer(
      await request(session, "responses", signal, {
        model: slug,
        input,
        store: false,
        stream: true,
      })
    );
  }
}
