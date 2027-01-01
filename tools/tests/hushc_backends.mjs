import { app, BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import { copyFileSync } from "node:fs";
import { Gateway } from "../../desktop/gateway.js";
import { preview_gpu } from "../../desktop/gateway_gpu.js";
import { lower } from "../../compiler/portable/lower.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
const root = mkdtempSync(path.join(tmpdir(), "hushc-backends-"));
app.setPath("userData", root);
app.on("window-all-closed", () => {});
const dir = process.env.HUSHC_SCREEN;
function check(bytes, tick) {
  const native = readFileSync(path.join(dir, "particles-" + tick + ".bin"));
  assert.equal(bytes.length, native.length);
  let max = 0,
    errors = 0,
    squared = 0;
  for (let off = 0; off < bytes.length; off += 4) {
    const diff = Math.abs(native.readFloatLE(off) - bytes.readFloatLE(off));
    assert.ok(Number.isFinite(diff));
    if (diff > 0.0002) errors++;
    max = Math.max(diff, max);
    squared += diff * diff;
  }
  return { tick, max, errors, rmse: Math.sqrt(squared / (bytes.length / 4)) };
}
async function run(gateway, backend) {
  const graphics = JSON.parse(readFileSync(path.join(dir, "graph.json"))).graphics;
  const { initial } = lower(graphics);
  const checks = [check(Buffer.from(initial.buffer), 0)];
  const result = await gateway.invoke(
    "agent",
    {
      project: root,
      model: "local",
      messages: [{ role: "user", content: "/hushc preview " + backend }],
    },
    () => {},
    root
  );
  assert.match(result.choices[0].message.content, /Opened/);
  const [panel] = BrowserWindow.getAllWindows();
  try {
    panel.setAlwaysOnTop(true);
    panel.focus();
    const execute = (code) => panel.webContents.executeJavaScript(code);
    for (let i = 0; i < 200; i++) {
      const state = await execute("window.gpuError||!!window.verify");
      if (typeof state === "string") throw Error(state);
      if (state) break;
      await delay(50);
    }
    for (const tick of [1, 10]) {
      const bytes = await execute(
        `(async()=>{for(let i=1;i<${tick === 1 ? 1 : 9};i++)await verify.step();return await verify.step(true)})()`
      );
      checks.push(check(Buffer.from(bytes).subarray(16), tick));
    }
    console.log(backend, checks, await execute("verify.adapter"));
    const frames = Number(process.env.HUSHC_FRAMES || 1800);
    const stats = await execute(`(async()=>{
 for(let i=0;i<20;i++)await verify.step();
 const times=[],intervals=[],compute=[],render=[],reserve=[];
 let impulses=0,late=0,synced=0;
 const start=performance.now(),firstTick=verify.tick;verify.pacer.reset(start);let last=start;
 for(let i=0;i<${frames};i++){
 if(document.hidden)throw Error("preview hidden");
 const bytes=await verify.paced(i+1<${frames});
 impulses+=new Uint32Array(bytes)[1];
 const done=performance.now();
 const cost=verify.workMs;
 const sample=verify.profile;
 if(sample){
 compute.push(sample.compute);render.push(sample.render);
 }
 if(verify.pacer.synced)synced++;
 reserve.push(verify.pacer.reserve);
 times.push(cost);
 if(cost>1000/60)late++;
 intervals.push(done-last);
 last=done;
 }
 if(verify.tick-firstTick!==${frames})throw Error("Lost simulation tick");
 const elapsed=performance.now()-start;
 times.sort((a,b)=>a-b);intervals.sort((a,b)=>a-b);
 const summary=values=>{
 if(!values.length)return null;
 values.sort((a,b)=>a-b);
 return {median:values[Math.floor(values.length/2)],p95:values[Math.floor(values.length*.95)]};
 };
 return {transport:verify.transport,synced,computeMs:summary(compute),renderMs:summary(render),reserveMs:summary(reserve),adapter:verify.adapter,count:verify.count,frames:times.length,elapsed,fps:1000*times.length/elapsed,medianMs:times[Math.floor(times.length*.5)],p95Ms:times[Math.floor(times.length*.95)],late,impulses,intervalP95Ms:intervals[Math.floor(times.length*.95)],intervalP99Ms:intervals[Math.floor(times.length*.99)],maxIntervalMs:intervals.at(-1),longIntervals:intervals.filter(t=>t>25).length};
 })()`);
    const shot = await panel.webContents.capturePage();
    const bitmap = shot.toBitmap();
    let lit = 0;
    for (let i = 0; i < bitmap.length; i += 4) if (bitmap[i] > 140 || bitmap[i + 2] > 140) lit++;
    console.log(backend, stats, lit);
    writeFileSync(path.join(dir, backend + ".png"), shot.toPNG());
    writeFileSync(
      path.join(dir, backend + ".json"),
      JSON.stringify({ ...stats, checks, lit }, null, 2)
    );
    assert.ok(lit > 10000 && stats.impulses > 0 && stats.count === 100000);
    assert.ok(checks[1].max < 0.0002 && checks[2].rmse < 0.0002);
    if (process.platform === "darwin" && backend === "vulkan")
      assert.equal(
        stats.transport,
        process.env.HUSHC_VULKAN_READBACK === "1" ? "rgba" : "iosurface"
      );
    assert.ok(stats.fps >= 59);
  } finally {
    panel.destroy();
  }
}
app.whenReady().then(async () => {
  process.env.HUSHC_BIN ??= path.resolve("compiler/target/debug/hushc");
  const gateway = new Gateway(root);
  gateway.state = "ready";
  gateway.open_gpu = (project, backend) => preview_gpu(gateway, project, backend, true);
  gateway.request = async () => assert.fail("Unexpected model request during IR replay");
  try {
    for (const file of ["Canvas.md", "hushc.lock"])
      copyFileSync(path.join(dir, file), path.join(root, file));
    const bin = process.env.HUSHC_BIN;
    execFileSync(bin, ["build", root], { stdio: "pipe" });
    const pass = JSON.parse(execFileSync(bin, ["inspect", root, "--graphics"]));
    assert.deepEqual(pass, JSON.parse(readFileSync(path.join(dir, "graph.json"))).graphics);
    const budget = execFileSync(path.join(root, "build/program"), ["--budget", "1800", "60"], {
      encoding: "utf8",
    });
    writeFileSync(path.join(dir, "budget.txt"), budget);
    console.log("Metal native", budget);
    for (const backend of (process.env.HUSHC_APIS || "vulkan webgpu").split(" "))
      await run(gateway, backend);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await gateway.stop();
    rmSync(root, { recursive: true, force: true });
    app.exit(process.exitCode ?? 0);
  }
});
