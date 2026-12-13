import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Gateway } from "../../desktop/gateway.js";
import { createHash } from "node:crypto";
import { generateKeyPair, SignJWT } from "jose";
import { prepare_antigravity } from "../../desktop/gateway_runtime.js";

const fixture = `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const session = process.env.HOME + "/google.session";
if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY) process.exit(9);
if (args[0]==="acp" && args.includes("--sandbox")) {
  const configOptions = [{type:"select",id:"model",name:"Model",currentValue:"test",options:[{value:"test",name:"Gemini Test"}]}];
  const send = msg => console.log(JSON.stringify({jsonrpc:"2.0",...msg}));
  require("node:readline").createInterface({input:process.stdin}).on("line", line => {
    const {id,method,params} = JSON.parse(line);
    let result = {};
    switch(method){
      case "initialize": result={protocolVersion:1,agentCapabilities:{},authMethods:[]};break;
      case "authenticate": if(params.methodId!=="oauth-personal")process.exit(1);fs.writeFileSync(session,"ok");break;
      case "session/new": if(!fs.existsSync(session))process.exit(1);result={sessionId:"s",configOptions};break;
      case "session/set_config_option": result={configOptions};break;
      case "session/prompt":
        send({method:"session/update",params:{sessionId:"s",update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:params.prompt[0].text}}}});
        result={stopReason:"end_turn"};break;
    }
    send({id,result});
  });
} else process.exit(1);`;

test(
  "Gemini uses managed ACP, ignores inherited keys and preserves follow-ups",
  { skip: process.platform === "win32" },
  async (t) => {
    const root = await mkdtemp(path.join(tmpdir(), "hush-accounts-"));
    const original = process.env;
    t.after(async () => {
      process.env = original;
      await rm(root, { recursive: true, force: true });
    });
    process.env = {
      ...original,
      HOME: root,
      OPENAI_API_KEY: "ignore",
      ANTHROPIC_API_KEY: "ignore",
      GEMINI_API_KEY: "ignore",
    };
    const gateway = new Gateway(root);
    gateway.state = "ready";
    gateway.request = async () => {
      throw new Error("Unexpected API request");
    };
    const provider = "gemini";
    const binary = path.join(root, "managed");
    await writeFile(binary, fixture, { mode: 0o700 });
    gateway.accounts.runtime = async () => binary;
    await writeFile(path.join(root, "accounts.json"), '["openai","anthropic"]');
    assert.deepEqual(await gateway.accounts.models(), []);
    await assert.rejects(gateway.invoke("connectAccount", "anthropic"), /unavailable/);
    await gateway.invoke("connectAccount", provider);
    const model = `account/${provider}`;
    assert.deepEqual(await new Gateway(root).accounts.models(), [{ id: model, object: "model" }]);
    const input = {
      model,
      messages: [
        { role: "assistant", content: "first" },
        { role: "user", content: "next" },
      ],
    };
    const response = await gateway.invoke("chat", input);
    assert.equal(response.choices[0].message.content, "assistant: first\n\nuser: next");
    assert.deepEqual(JSON.parse(await readFile(path.join(root, "accounts.json"))), [provider]);
    await gateway.invoke("disconnectAccount", provider);
    await assert.rejects(gateway.invoke("chat", input), /Reconnect/);
  }
);

test("Gemini rejects a corrupt runtime before extraction", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hush-runtime-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  t.mock.method(globalThis, "fetch", async () => new Response("invalid archive"));
  await assert.rejects(
    prepare_antigravity(root, new AbortController().signal),
    /checksum mismatch/
  );
});

test("ChatGPT verifies browser consent, rotates credentials, streams and revokes without an API key", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hush-oauth-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { publicKey, privateKey } = await generateKeyPair("RS256");
  const loopback = globalThis.fetch;
  let params,
    host,
    mode = "denied",
    revoked = false;
  const desktop = {
    safeStorage: {
      isEncryptionAvailable: () => true,
      getSelectedStorageBackend: () => "gnome_libsecret",
      encryptString: (text) => Buffer.from(text).reverse(),
      decryptString: (bytes) => bytes.reverse().toString(),
    },
    keys: publicKey,
    async open_browser(href) {
      const url = new URL(href);
      assert.equal(url.origin, "https://auth.openai.com");
      params = url.searchParams;
      host ??= params.get("ext_agent_host_id");
      assert.match(host, /^urn:uuid:/);
      assert.equal(params.get("ext_agent_host_id"), host);
      assert.equal(
        params.get("client_id"),
        mode === "returning" ? "issued" : "dynamic_agent_client"
      );
      const callback = new URL(params.get("redirect_uri"));
      assert.equal(callback.hostname, "127.0.0.1");
      assert.equal((await loopback(callback)).status, 400);
      callback.searchParams.set("state", params.get("state"));
      callback.searchParams.set("code", "test");
      if (mode !== "returning") callback.searchParams.set("client_id", "issued");
      assert.equal((await loopback(callback)).status, 200);
    },
  };
  t.mock.method(globalThis, "fetch", async (url, { body, headers }) => {
    if (url === "https://auth.openai.com/api/accounts/oauth/token") {
      assert.equal(body.get("client_id"), "issued");
      const common = { token_type: "Bearer", expires_in: 3600 };
      if (body.get("grant_type") === "refresh_token") {
        assert.equal(body.get("refresh_token"), "refresh-1");
        return Response.json({ ...common, access_token: "new", refresh_token: "refresh-2" });
      }
      assert.equal(
        createHash("sha256").update(body.get("code_verifier")).digest("base64url"),
        params.get("code_challenge")
      );
      const id_token = await new SignJWT({
        nonce: mode === "invalid" ? "wrong" : params.get("nonce"),
      })
        .setProtectedHeader({ alg: "RS256" })
        .setSubject("user")
        .setIssuer("https://auth.openai.com")
        .setAudience("issued")
        .setExpirationTime("1h")
        .sign(privateKey);
      return Response.json({
        ...common,
        expires_in: 30,
        id_token,
        scope: mode === "denied" ? "openid" : params.get("scope"),
        access_token: "access",
        refresh_token: "refresh-1",
      });
    }
    if (url === "https://api.openai.com/v1/models") {
      assert.equal(headers.Authorization, "Bearer access");
      return Response.json({
        models: [
          { slug: "plan", display_name: "Plan model", visibility: "list" },
          { slug: "hidden" },
        ],
      });
    }
    if (url === "https://auth.openai.com/api/accounts/oauth/revoke") {
      assert.equal(body.get("token"), "refresh-2");
      revoked = true;
      return new Response();
    }
    assert.equal(url, "https://api.openai.com/v1/responses");
    assert.equal(headers.Authorization, "Bearer new");
    assert.deepEqual(JSON.parse(body), {
      model: "plan",
      stream: true,
      store: false,
      input: [
        { role: "developer", content: "context" },
        { role: "user", content: "hello" },
      ],
    });
    return new Response(
      'data: {"type":"response.output_text.delta","delta":"hey"}\n\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n'
    );
  });
  const gateway = new Gateway(root, desktop);
  gateway.state = "ready";
  const connect = () => gateway.invoke("connectAccount", "openai");
  await assert.rejects(connect(), /plan usage/);
  mode = "invalid";
  await assert.rejects(connect(), /identity mismatch/);
  assert.deepEqual(await gateway.accounts.models(), []);
  mode = "valid";
  await connect();
  mode = "returning";
  await connect();
  assert.ok(!(await readFile(path.join(root, "chatgpt.enc"))).includes("refresh-1"));
  const restarted = new Gateway(root, desktop);
  restarted.state = "ready";
  restarted.deployments = async () => [];
  const model = "account/openai/plan";
  assert.deepEqual((await restarted.invoke("models")).data, [
    { id: model, display_name: "Plan model", object: "model" },
  ]);
  const reply = await restarted.invoke("chat", {
    model,
    messages: [
      { role: "system", content: "context" },
      { role: "user", content: "hello" },
    ],
  });
  assert.equal(reply.choices[0].message.content, "hey");
  await restarted.invoke("disconnectAccount", "openai");
  assert.ok(revoked);
  assert.deepEqual(await restarted.accounts.models(), []);
});
