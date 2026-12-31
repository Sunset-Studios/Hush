// Run with node_modules/.bin/electron tools/tests/hushc_preview.mjs from the repo.
import { app, BrowserWindow, Menu, Tray } from "electron";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Gateway } from "../../desktop/gateway.js";
import { application_menu } from "../../desktop/tray.js";
import { open_preview } from "../../desktop/gateway_preview.js";

const root = mkdtempSync(path.join(tmpdir(), "hush-preview-"));
app.setPath("userData", root);
app.on("window-all-closed", () => {});
process.env.HUSHC_BIN ??= path.resolve("compiler/target/debug/hushc");
let gateway, tray;
async function select(label) {
  const completed = Promise.withResolvers();
  const notify = (_project, body, failed) => {
    if (failed) completed.reject(new Error(body));
    else completed.resolve(body);
  };
  const menu = Menu.buildFromTemplate(application_menu(gateway, root, notify));
  tray.setContextMenu(menu);
  const item = menu.items[0].submenu.items.find((entry) => entry.label === label);
  assert.ok(item, label);
  item.click();
  if (label === "Open preview") return;
  const status = await completed.promise;
  console.log(label, status);
  return status;
}
const model = process.env.HUSHC_PREVIEW_MODEL;
async function command(content) {
  return gateway.invoke(
    "agent",
    { project: root, model: model || "test", messages: [{ role: "user", content }] },
    () => {},
    root
  );
}
async function launch(compile = false) {
  gateway = new Gateway(root);
  gateway.state = "ready";
  gateway.open_preview = (project) => open_preview(gateway, project);
  if (compile) {
    gateway.url = "http://127.0.0.1:18085";
    gateway.router_key = "local";
    assert.ok(
      (await (await fetch(gateway.url + "/v1/models")).json()).data.some(
        (entry) => entry.id === model
      )
    );
    const request = gateway.request.bind(gateway);
    let calls = 0;
    gateway.request = async (...args) => {
      if (args[0] === "/v1/chat/completions") calls++;
      return request(...args);
    };
    await command("/hushc build");
    assert.ok(calls > 0);
    console.log("English build", model, calls, "requests, daemon", gateway.compiler_daemon.pid);
  }
  gateway.request = async () => assert.fail("unexpected model request");
  await select("Start or resume");
  await select("Open preview");
  for (let i = 0; i < 100 && !BrowserWindow.getAllWindows()[0]?.isVisible(); i++) await delay(50);
  await command("/hushc preview");
  assert.equal(BrowserWindow.getAllWindows().length, 1);
  const [panel] = BrowserWindow.getAllWindows();
  assert.ok(panel.isVisible());
  return (code) => panel.webContents.executeJavaScript(code);
}
async function until(run, condition) {
  for (let i = 0; i < 100; i++) {
    if (await run(condition)) return;
    await delay(80);
  }
  assert.fail(await run("document.body.innerText"));
}
async function test() {
  tray = new Tray(path.resolve("desktop/icons/robotTemplate.png"));
  const fixture = process.env.HUSHC_PREVIEW_FIXTURE || "compiler/examples/migration/initial";
  for (const file of model ? ["Canvas.md"] : ["Canvas.md", "hushc.lock"])
    copyFileSync(path.join(fixture, file), path.join(root, file));
  if (!model) execFileSync(process.env.HUSHC_BIN, ["build", root]);
  let run = await launch(Boolean(model));
  await until(run, 'document.querySelector("#state").textContent==="Running"');
  await assert.rejects(run('window.preview.request("build")'), /Unsupported/);
  if (process.env.HUSHC_PREVIEW_FIXTURE) {
    await run(
      'document.querySelector("input").value="drop 310";document.querySelector("form").requestSubmit()'
    );
    await until(
      run,
      'document.querySelector("output").textContent.includes("Applied drop") && !document.querySelector("#pause").disabled'
    );
  }
  if (model) {
    const pid = gateway.compiler_daemon.pid;
    await Promise.all([command("/hushc test"), select("Pause")]);
    assert.equal(gateway.compiler_daemon.pid, pid);
    console.log("Offline test while pausing, daemon", pid);
  } else await select("Pause");
  assert.match(await select("Save checkpoint"), /paused true/);
  await until(run, 'document.querySelector("#state").textContent==="Paused"');
  const image = 'document.querySelector("canvas").toDataURL()';
  let frame = await run(image);
  const tick = await run('document.querySelector("#tick").textContent');
  assert.ok(
    await run(
      '(()=>{const c=document.querySelector("canvas");return new Set(new Uint32Array(c.getContext("2d").getImageData(0,0,c.width,c.height).data.buffer)).size>1})()'
    )
  );
  if (process.env.HUSHC_OPTIMIZE) {
    if (model) await select("Reload published build");
    const before = gateway.compiler_sessions.get(root);
    const baseline = before.pid;
    const pid = gateway.compiler_daemon.pid;
    await select("Optimize in background");
    assert.ok(gateway.compiler_daemon.optimizing);
    assert.match(await select("Save checkpoint"), /paused true/);
    const pending = gateway.compiler_daemon.optimizing;
    if (process.env.HUSHC_PREVIEW_FIXTURE) {
      await delay(350);
      await command("/hushc input drop 400");
      await until(run, image + "!==" + JSON.stringify(frame));
      frame = await run(image);
      assert.equal(before.pid, baseline);
      console.log("Applied new input to original worker during benchmark", baseline);
    }
    await pending;
    const result = await select("Optimization status");
    assert.match(result, /^(Promoted|Retained)/);
    if (model) assert.equal(gateway.compiler_daemon.pid, pid);
    const report = JSON.parse(readFileSync(path.join(root, ".hush", "optimization.json"), "utf8"));
    console.log("Measurements", JSON.stringify(report));
    assert.equal(report.measurements.length, 3);
    assert.equal(before.pid !== baseline, Boolean(report.winner));
    if (report.winner)
      await until(
        run,
        'document.querySelector("#id").textContent==="' + report.candidate.slice(0, 16) + '"'
      );
    assert.equal(await run(image), frame);
    assert.equal(await run('document.querySelector("#tick").textContent'), tick);
    await command("/hushc verify");
    const info = await command("/hushc optimization");
    assert.equal(info.choices[0].message.content, result);
  }
  await gateway.stop();
  run = await launch();
  await until(run, 'document.querySelector("#state").textContent==="Paused"');
  assert.equal(await run(image), frame);
  assert.equal(await run('document.querySelector("#tick").textContent'), tick);
  assert.match(await select("Reload published build"), /Reload committed/);
  await run('document.querySelector("#reload").click()');
  await until(
    run,
    'document.querySelector("output").textContent.includes("Reload committed") && !document.querySelector("#pause").disabled'
  );
  await select("Resume");
  await until(run, 'document.querySelector("#state").textContent==="Running"');
  await select("Save and stop");
  assert.equal(gateway.compiler_sessions.size, 0);
  console.log(
    "PASS",
    process.arch,
    tick,
    "identical paused pixels after restart, reload and resume"
  );
}
app
  .whenReady()
  .then(test)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    tray?.destroy();
    await gateway?.stop();
    rmSync(root, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  });
