// Run against the Qwen forces or managed fixture. Only modify a temporary copy.
import { app, BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import { copyFileSync, readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { Gateway } from "../../desktop/gateway.js";
import { preview_gpu } from "../../desktop/gateway_gpu.js";
const root = mkdtempSync(path.join(tmpdir(), "hushc-transfer-"));
app.setPath("userData", root);
app.on("window-all-closed", () => {});
const file = path.join(root, ".hush/particles.snapshot");
const lock = path.join(root, "hushc.lock");
const bin = (process.env.HUSHC_BIN ??= path.resolve("compiler/target/debug/hushc"));
const command = (action, ...args) =>
  execFileSync(bin, [action, root, ...args], { stdio: "pipe", maxBuffer: 1 << 24 });
const read = () => readFileSync(file);
function same(a, b) {
  assert.equal(a.equals(b), true, "snapshot changed across transfer");
}
async function controls(gateway, backend) {
  await preview_gpu(gateway, root, backend);
  const [panel] = BrowserWindow.getAllWindows();
  const run = (script) => panel.webContents.executeJavaScript(script);
  async function waitFor(condition) {
    for (let i = 0; i < 400; i++) {
      const result = await run("window.gpuError||(" + condition + ")");
      if (typeof result === "string") throw Error(result);
      if (result) return;
      await delay(50);
    }
    throw Error(await run("document.querySelector('footer').textContent"));
  }
  try {
    await waitFor("!document.querySelector('button').disabled");
    await run(
      "document.querySelector('button').click();document.querySelector('#follow').click();document.querySelector('#restore').click()"
    );
    await waitFor("document.querySelector('footer').textContent.includes('Checkpoint restored')");
    const tick = await run("document.querySelector('#rate').textContent");
    const cmd = (action) =>
      gateway.invoke(
        "agent",
        {
          project: root,
          model: process.env.HUSHC_PREVIEW_MODEL || "qwen2.5-coder-3b",
          messages: [{ role: "user", content: "/hushc " + action }],
        },
        () => {},
        root
      );
    const spec = path.join(root, "Canvas.md");
    const drag = backend === "vulkan" ? 0.06 : 0.07;
    writeFileSync(
      spec,
      readFileSync(spec, "utf8").replaceAll(/negative 0\.0[56]/g, "negative " + drag)
    );
    await cmd("build");
    const pipeline = JSON.parse(command("inspect", "--graphics")).draws[0].Particles;
    assert.ok(JSON.stringify(pipeline.kernels).includes("-" + drag));
    await waitFor("document.querySelector('footer').textContent.includes('Build reloaded')");
    assert.equal(await run("document.querySelector('#rate').textContent"), tick);
    const saved = read();
    await run("document.querySelector('#save').click()");
    await waitFor("document.querySelector('footer').textContent.includes('Checkpoint saved')");
    same(saved, read());
    assert.match((await cmd("gpu-import")).choices[0].message.content, /Imported paused/);
    assert.match((await cmd("gpu-export")).choices[0].message.content, /Exported particle/);
    same(saved, read());
    console.log("PASS", backend, "paused controls and automatic Hush build reload", tick);
  } finally {
    panel.destroy();
  }
}
async function test(gateway, folder) {
  for (const name of ["Canvas.md", "hushc.lock"])
    copyFileSync(path.join(folder, name), path.join(root, name));
  command("build");
  const source = JSON.parse(readFileSync(lock));
  const managed = !!source.plan.particles.graph;
  const native = execFileSync(path.join(root, "build/program"), ["--snapshot", "1"], {
    maxBuffer: 1 << 25,
  });
  writeFileSync(file, native);
  command("gpu-import");
  command("gpu-export");
  same(native, read());
  let saved = native;
  for (const backend of ["vulkan", "webgpu"]) {
    await preview_gpu(gateway, root, backend, true);
    const [panel] = BrowserWindow.getAllWindows();
    const run = (code) => panel.webContents.executeJavaScript(code);
    const change = (op) => run(`verify.change('${op}')`);
    try {
      for (let i = 0; i < 300; i++) {
        const state = await run("window.gpuError||!!window.verify");
        if (typeof state === "string") throw Error(state);
        if (state) break;
        await delay(50);
      }
      if (managed) {
        const sizes = () => run("Object.fromEntries(verify.sizes)");
        assert.equal((await sizes()).drivers, 4096);
        assert.equal((await sizes()).ring, 1);
        await run("verify.step(true).then(()=>true)");
        assert.equal((await sizes()).drivers, 100000);
        assert.equal((await sizes()).ring, 2);
        assert.equal(await run("verify.tick"), 1);
      }
      // Queue a step, drain it and check the same tick is exportable.
      const before = await run("verify.tick");
      await run(
        "(async()=>{await verify.paced(true);await verify.paced(false);await verify.change('save');})()"
      );
      assert.equal(await run("verify.tick"), before + 2);
      assert.equal(Number(read().toString("utf8", 0, 40).split(" ")[1]), before + 2);
      writeFileSync(file, saved);
      await change("restore");
      await change("save");
      same(saved, read());
      const tick = await run("verify.tick");
      const broken = Buffer.from(saved);
      broken.writeFloatLE(NaN, broken.length - 16);
      writeFileSync(file, broken);
      await assert.rejects(change("restore"));
      // Valid serialized velocity, but the candidate's first compute step
      // violates the stricter integration limit. Keep the original device.
      const unsafe = Buffer.from(saved);
      unsafe.writeFloatLE(3500, unsafe.length - 8);
      writeFileSync(file, unsafe);
      await assert.rejects(change("restore"), /compute fault/);
      assert.equal(await run("verify.tick"), tick);
      await change("save");
      same(saved, read());
      // Recompile a changed coefficient from the locked typed plan.
      const edited = structuredClone(source);
      if (managed) edited.plan.particles.graph.functions[0].body[1] = 0.8;
      else edited.plan.particles.kernels[0].instructions[0][2].Constant = 1.75;
      writeFileSync(lock, JSON.stringify(edited));
      command("build");
      const updated = JSON.parse(command("inspect", "--graphics")).draws[0].Particles;
      assert.equal(
        managed
          ? updated.graph.functions[0].body[1]
          : updated.kernels[0].instructions[0][2].Constant,
        managed ? 0.8 : 1.75
      );
      await change("reload");
      await change("save");
      same(saved, read());
      const bad = structuredClone(source);
      if (managed)
        bad.plan.particles.graph.passes.find((p) => p.name === "drivers").initial_capacity = 8192;
      else bad.plan.particles.collections[0].name = "lighter";
      if (!managed)
        for (const k of bad.plan.particles.kernels)
          for (const field of ["on", "from"]) if (k[field] === "light") k[field] = "lighter";
      writeFileSync(lock, JSON.stringify(bad));
      command("build");
      await assert.rejects(change("reload"));
      await change("save");
      same(saved, read());
      writeFileSync(lock, JSON.stringify(source));
      command("build");
      const steps = managed && backend === "vulkan" ? 121 : 1;
      await run(`(async()=>{for(let i=0;i<${steps};i++)await verify.step();return true})()`);
      assert.equal(await run("verify.tick"), tick + steps);
      await change("save");
      saved = read();
      console.log(
        backend,
        tick,
        "to",
        tick + steps,
        "bytes",
        saved.length,
        "sizes",
        await run("verify.sizes")
      );
    } finally {
      panel.destroy();
    }
  }
  command("gpu-import");
  const corrupted = saved.subarray(0, saved.length - 4);
  writeFileSync(file, corrupted);
  assert.throws(() => command("gpu-import"));
  command("gpu-export");
  same(saved, read());
  if (!managed) for (const backend of ["vulkan", "webgpu"]) await controls(gateway, backend);
  console.log("PASS Metal round trip, compatible reload, failed import and reload retained state");
}
app.whenReady().then(async () => {
  const gateway = new Gateway(root);
  gateway.state = "ready";
  gateway.url = "http://127.0.0.1:18085";
  gateway.router_key = "local";
  let code = 0;
  try {
    await test(gateway, process.argv[2]);
  } catch (e) {
    console.error(e.stack);
    code = 1;
  } finally {
    await gateway.stop();
    rmSync(root, { recursive: true, force: true });
    app.exit(code);
  }
});
