import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { tmpdir } from "node:os";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { Gateway } from "../../desktop/gateway.js";

const fixture = `#!/usr/bin/env node
const fs = require("node:fs");
const name = require("node:path").basename(process.argv[1]);
const args = process.argv.slice(2);
const session = process.env.HOME + "/" + name + ".session";
if (process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY) process.exit(9);
if (name === "agy") {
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
} else if(args.includes("status")){
  if(!fs.existsSync(session))process.exit(1);
  const account=fs.readFileSync(session,"utf8")==="ok";
  if(name==="codex")console.error(account?"Logged in using ChatGPT":"Logged in using API key");
  else console.log(JSON.stringify({authMethod:account?"claude.ai":"api_key"}));
} else if(args.includes("login")){
  fs.writeFileSync(session,"ok");
} else {
  console.log(fs.readFileSync(0,"utf8"));
}`;

test(
  "Local clients own sign-in, route follow-ups and reject API-key sessions",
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
      PATH: root + path.delimiter + original.PATH,
      OPENAI_API_KEY: "ignore",
      ANTHROPIC_API_KEY: "ignore",
      GEMINI_API_KEY: "ignore",
    };
    const gateway = new Gateway(root);
    gateway.state = "ready";
    gateway.request = async () => {
      throw new Error("Unexpected API request");
    };
    for (const [name, provider] of [
      ["codex", "openai"],
      ["claude", "anthropic"],
      ["agy", "gemini"],
    ]) {
      await writeFile(path.join(root, name), fixture, { mode: 0o700 });
      await gateway.invoke("connectAccount", provider);
      const model = `account/${provider}`;
      assert.deepEqual(await new Gateway(root).accounts.models(), [model]);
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
      if (name !== "agy") {
        await writeFile(path.join(root, `${name}.session`), "api_key");
        await assert.rejects(gateway.invoke("chat", input), /account login/);
      }
      await gateway.invoke("disconnectAccount", provider);
      await assert.rejects(gateway.invoke("chat", input), /Reconnect/);
    }
  }
);
