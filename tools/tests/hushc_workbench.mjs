// From the checkout, run node_modules/.bin/electron tools/tests/hushc_workbench.mjs
import { app, dialog, BrowserWindow } from "electron";
import assert from "node:assert/strict";
import { cp, mkdtemp, rm, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Gateway } from "../../desktop/gateway.js";
import { open_preview } from "../../desktop/gateway_preview.js";
import {
  create_workbench,
  create_project,
  save_document,
} from "../../desktop/gateway_workbench.js";

const root = await mkdtemp(path.join(tmpdir(), "hush-workbench-"));
app.setPath("userData", root);
process.env.HUSHC_BIN ??= path.resolve("compiler/target/debug/hushc");
const gateway = new Gateway(root);
gateway.state = "ready";
const model = process.env.HUSHC_WORKBENCH_MODEL;
let calls = 0;
if (model) {
  gateway.url = "http://127.0.0.1:18085";
  gateway.router_key = "local";
  gateway.list_models = async () => (await fetch(gateway.url + "/v1/models")).json();
  const request = gateway.request.bind(gateway);
  gateway.request = async (...args) => {
    if (args[0] === "/v1/chat/completions") calls++;
    return request(...args);
  };
} else {
  gateway.list_models = async () => ({ data: [] });
  gateway.request = async () => assert.fail("Unexpected model call");
}
gateway.open_preview = (folder) => open_preview(gateway, folder);
let window;
async function test() {
  const folders = [];
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
  window = create_workbench({
    gateway: () => gateway,
    folders: async () => folders,
    register: async (folder) => folders.push(folder),
  });
  const run = (code) => window.webContents.executeJavaScript(code);
  const wait = async (condition) => {
    for (let i = 0; i < 600; i++) {
      if (await run(condition)) return;
      await delay(80);
    }
    assert.fail(await run("document.body.innerText"));
  };
  const click = (selector) =>
    run("document.querySelector(" + JSON.stringify(selector) + ").click()");
  const shot = async (name, panel = window) => {
    if (!process.env.HUSHC_SCREEN) return;
    await delay(200);
    const image = await panel.webContents.capturePage();
    await writeFile(
      path.join(process.env.HUSHC_SCREEN, name + ".png"),
      image.resize({ width: 1020 }).toPNG()
    );
  };
  for (let i = 0; i < 120 && !window.isVisible(); i++) await delay(50);
  assert.ok(window.isVisible());
  await wait('document.querySelector("#engine").textContent==="Compiler ready"');
  await shot("home");
  const check_window = async (condition) => {
    for (let i = 0; i < 100 && !condition(); i++) await delay(50);
    assert.ok(condition(), String(condition));
  };
  await click("#maximize");
  await check_window(() => window.isMaximized());
  await click("#maximize");
  await check_window(() => !window.isMaximized());
  await click("#minimize");
  await check_window(() => window.isMinimized());
  window.restore();
  await check_window(() => !window.isMinimized());
  assert.deepEqual(
    await run('Array.from(document.querySelectorAll("[data-template]"), b=>b.dataset.template)'),
    ["tidepool", "blank"]
  );
  assert.ok(await run('document.querySelector("#templates img").naturalWidth > 0'));
  await click("#create");
  await wait('document.querySelector("#text").value.includes("Tidepool")');
  await click("#launch");
  await wait('document.querySelector("#result").textContent==="Complete"');
  assert.match(await run('document.querySelector("#log").textContent'), /\[230400\]/);
  await shot("tidepool");
  await click("#commands");
  await shot("commands");
  await click('[data-go="inspect --assembly"]');
  await wait('document.querySelector("#log").textContent.includes("// run.s")');
  await writeFile(
    path.join(folders[0], "Checks.md"),
    "# Verification\n## run\n- [2] -> [230400]\n"
  );
  await click("#build");
  await wait(
    'document.querySelector("#result").textContent==="Complete" && document.querySelector("#log").textContent.includes("Verified")'
  );
  await click("#history");
  await wait('!!document.querySelector(".version button")');
  await click(".version button");
  await click("#confirm");
  await wait('document.querySelector("#log").textContent.includes("Restored verified artifact")');
  await click("#new");
  const fixture = path.join(root, "Pendulum");
  for (const file of ["Physics.md", "hushc.lock"])
    await cp(path.join("compiler/examples/pendulum", file), path.join(fixture, file));
  await cp(path.join(fixture, "hushc.lock"), path.join(fixture, ".hush/hushc.lock"));
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [fixture] });
  await click("#open");
  await wait('document.querySelector("#text").value.includes("pendulum")');
  await click("#build");
  await wait('document.querySelector("#result").textContent==="Complete"');
  await click("#launch");
  await wait(
    '!!document.querySelector("#live [data-go=pause]") && document.querySelector("#result").textContent==="Complete"'
  );
  assert.equal(BrowserWindow.getAllWindows().length, 2);
  await shot(
    "pendulum-preview",
    BrowserWindow.getAllWindows().find((item) => item !== window)
  );
  window.focus();
  await click('#live [data-go="pause"]');
  await wait('document.querySelector("#state").textContent.includes("Paused")');
  await shot("application");
  if (process.env.HUSHC_TEST_GPU_APIS) {
    for (const backend of ["webgpu", "vulkan"]) {
      await click("#commands");
      await click('[data-go="preview ' + backend + '"]');
      await wait(
        'document.querySelector("#log").textContent.includes("Opened ' +
          backend +
          '")||document.querySelector("#result").textContent==="Failed"'
      );
      const gpu = BrowserWindow.getAllWindows().find((panel) =>
        panel.webContents.getURL().includes("gateway_gpu.html")
      );
      assert.ok(gpu, await run('document.querySelector("#log").textContent'));
      for (let i = 0; i < 200; i++) {
        const ready = await gpu.webContents.executeJavaScript(
          "window.gpuError||document.querySelector('footer').textContent.includes('Live draw stream')"
        );
        if (ready) {
          assert.equal(ready, true);
          break;
        }
        await delay(50);
      }
      assert.match(
        await gpu.webContents.executeJavaScript("document.querySelector('footer').textContent"),
        /Live draw stream/
      );
      await shot(backend + "-shapes", gpu);
      gpu.close();
      window.focus();
    }
  }
  await click('#live [data-go="stop"]');
  await wait('document.querySelector("#state").textContent==="Stopped"');
  await click("#new");
  dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [root] });
  await click('[data-template="blank"]');
  await run('document.querySelector("#brief").value="Make a 128 by 128 canvas."');
  await click("#create");
  await wait('document.querySelector("#text").value.startsWith("Make a 128")');
  await run('document.querySelector("#text").value+=" Paint it green."');
  await run('document.querySelector("#text").dispatchEvent(new Event("input"))');
  let prompted = false;
  dialog.showMessageBoxSync = () => {
    prompted = true;
    return 0;
  };
  assert.equal(await run('document.querySelector("#dirty").textContent'), "Unsaved");
  await click("#close");
  await check_window(() => prompted);
  assert.ok(!window.isDestroyed());
  await click("#save");
  await wait('document.querySelector("#dirty").textContent==="Saved"');
  assert.equal(folders.length, 3);
  assert.equal(calls, 0);
  const file = "Canvas.md";
  assert.match(await readFile(path.join(folders[2], file), "utf8"), /green/);
  await assert.rejects(
    save_document(folders[2], { file, original: "stale", text: "oops" }),
    /changed on disk/
  );
  await assert.rejects(create_project(root, { name: "../unsafe", template: "tidepool" }));
  await assert.rejects(
    create_project(root, { name: "Tidepool", template: "tidepool" }),
    /already exists/
  );
  await assert.rejects(
    run(
      'window.workbench.request("command",{folder:' +
        JSON.stringify(folders[2]) +
        ',command:"not a compiler command"})'
    ),
    /Use \/hushc/
  );
  if (model) {
    const brief = await readFile("compiler/examples/markers/Canvas.md", "utf8");
    await run(
      'document.querySelector("#text").value=' +
        JSON.stringify(brief) +
        ';document.querySelector("#text").dispatchEvent(new Event("input"));document.querySelector("#model").value=' +
        JSON.stringify(model)
    );
    await click("#build");
    await wait('document.querySelector("#result").textContent==="Complete"');
    assert.ok(calls > 0);
    await click("#launch");
    await wait(
      'document.querySelector("#live [data-go=pause]") && document.querySelector("#result").textContent==="Complete"'
    );
    console.log("PASS custom English build and preview", model, calls, "requests");
  }
  await run('setTimeout(() => document.querySelector("#close").click(), 0); void 0');
  await check_window(() => window.isDestroyed());
  console.log(
    "PASS workbench",
    process.arch,
    "starter builds, preview, history, assembly, edit and safeguards"
  );
}
app.on("window-all-closed", () => {});
app
  .whenReady()
  .then(test)
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    if (window && !window.isDestroyed()) window.destroy();
    await gateway.stop();
    await rm(root, { recursive: true, force: true });
    app.exit(process.exitCode || 0);
  });
