import { app, BrowserWindow } from "electron";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync } from "node:fs";
import { Gateway } from "../../desktop/gateway.js";
import { preview_gpu } from "../../desktop/gateway_gpu.js";
import { lower } from "../../compiler/portable/lower.mjs";
import { measureDisplay } from "./hushc_display.mjs";
import { frameBudget, checkBudget } from "./hushc_pacing.mjs";
import assert from "node:assert/strict";
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
const scratch = mkdtempSync(path.join(tmpdir(), "hushc-backends-"));
app.setPath("userData", scratch);
app.on("window-all-closed", () => {});
const dir = process.env.HUSHC_SCREEN;
const continuous = !!process.env.HUSHC_CONTINUOUS;
const phase = process.env.HUSHC_PLAN_PHASE;
const project = path.join(dir, "restart-project");
const root = phase && phase !== "fallback" ? project : scratch;
if (phase) {
  assert.ok(["promote", "restart", "fallback", "retune"].includes(phase));
  if (phase === "promote") mkdirSync(root);
  assert.equal(Boolean(process.env.HUSHC_OPTIMIZE), phase === "promote");
}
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
  const { initial, plan } = lower(graphics);
  const programs = graphics.draws[0]?.Particles?.traversals;
  const { planCount } = await import("../../compiler/portable/tuning.mjs");
  const competitors = planCount(plan);
  if (process.env.HUSHC_TRACE_STATES)
    writeFileSync(path.join(dir, backend + "-0.bin"), Buffer.from(initial.buffer));
  const checks = [check(Buffer.from(initial.buffer), 0)];
  if (phase === "fallback") {
    const file = path.join(".hush", "gpu-plan-" + backend + ".json");
    const saved = JSON.parse(readFileSync(path.join(project, file)));
    saved.report.adapter = "different adapter";
    writeFileSync(path.join(scratch, file), JSON.stringify(saved));
  }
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
    const startup = await execute("({group:verify.group,tick:verify.tick})");
    if (phase === "restart") {
      const previous = JSON.parse(readFileSync(path.join(dir, backend + "-plans.json")));
      assert.notEqual(previous.live.pid, process.pid);
      assert.ok(previous.persisted && previous.winner);
      assert.deepEqual(startup, { group: previous.winner, tick: 0 });
      console.log("Restored", backend, startup);
    }
    for (const tick of [1, 10]) {
      const bytes = await execute(
        `(async()=>{for(let i=1;i<${tick === 1 ? 1 : 9};i++)await verify.step();return await verify.step(true)})()`
      );
      const state = Buffer.from(bytes).subarray(16);
      if (process.env.HUSHC_TRACE_STATES)
        writeFileSync(path.join(dir, backend + "-" + tick + ".bin"), state);
      checks.push(check(state, tick));
    }
    console.log(backend, checks, await execute("verify.adapter"));
    if (process.env.HUSHC_OPTIMIZE) {
      const snapshot = async () => {
        await execute("verify.change('save')");
        return readFileSync(path.join(root, ".hush", "particles.snapshot"));
      };
      const prior = await snapshot();
      const before = await execute("verify.tick");
      const report = await execute("verify.change('tune')");
      assert.equal(await execute("verify.tick"), before);
      if (phase === "promote") {
        console.log("Plan comparison", JSON.stringify(report));
        assert.ok(report.winner, "No candidate cleared the promotion gates");
        assert.ok(report.persisted);
        assert.equal(report.results.length, competitors);
        assert.equal(report.results[6].group, report.specialized);
        assert.equal(report.workload.count, 100000);
        assert.equal(report.results[5].group, report.synthesized);
      }
      assert.equal(await execute("verify.group"), report.winner ?? 128);
      assert.ok(prior.equals(await snapshot()), "Tuning changed the live checkpoint");
      for (const candidate of report.results) {
        assert.notEqual(
          candidate.rejected,
          "checkpoint",
          candidate.group + " changed the probe checkpoint"
        );
      }
      if (process.env.HUSHC_REQUIRE_PROMOTION)
        assert.ok(report.winner, "Expected an actual plan promotion");
      report.live = {
        pid: process.pid,
        tick: before,
        active: await execute("verify.group"),
        matchedBytes: prior.length,
      };
      writeFileSync(path.join(dir, backend + "-plans.json"), JSON.stringify(report, null, 2));
      console.log("GPU plan", report.adapter, report.winner);
    }
    if (phase === "retune") {
      assert.deepEqual(startup, { group: 128, tick: 0 });
      assert.match(await execute("verify.startupNote"), /Restored GPU plan/);
      const report = await execute(`(async()=>{
        for(let i=0;i<60;i++)await verify.observe(.25,.01);
        for(let i=0;i<180;i++){const r=await verify.observe(.25,.1);if(r)return r;}
      })()`);
      assert.equal(report.results.length, competitors);
      assert.equal(report.results[6].group, report.specialized);
      assert.equal(report.workload.count, 100000);
      assert.equal(await execute("verify.tick"), 10);
      console.log(
        "PASS injected drift ran live comparison",
        backend,
        report.synthesized,
        report.winner
      );
      writeFileSync(path.join(dir, backend + "-retune.json"), JSON.stringify(report, null, 2));
      return;
    }
    if (phase === "fallback") {
      assert.deepEqual(startup, { group: 128, tick: 0 });
      assert.match(await execute("verify.startupNote"), /Saved GPU adapter changed/);
      assert.ok(checks[1].max < 0.0002 && checks[2].rmse < 0.0002);
      console.log("PASS adapter mismatch fallback", backend);
      return;
    }
    if (phase === "promote") return;
    if (phase === "restart") {
      for (const action of ["save", "restore", "reload"]) {
        await execute(`verify.change('${action}')`);
        assert.equal(await execute("verify.tick"), 10);
        assert.equal(await execute("verify.group"), startup.group);
      }
    }
    const frames = Number(process.env.HUSHC_FRAMES || 1800);
    const rollback = backend === "webgpu" && !!process.env.HUSHC_LIVE_ROLLBACK;
    if (continuous) await execute("verify.enable()");
    const stats = await execute(`(async()=>{
 const contacts=[],changes=[],displayWindows=[];let group=verify.group;
 for(let i=0;i<20;i++)await verify.step();
 const times=[],intervals=[],compute=[],render=[],reserve=[];
 let impulses=0,late=0,synced=0;
 const start=performance.now(),firstTick=verify.tick;verify.pacer.reset(start);let last=start;
 for(let i=0;i<${frames};i++){
 if(document.hidden)throw Error("preview hidden");
 const bytes=await verify.paced(i+1<${frames}, ${rollback} && i<180 ? 100 : undefined);
 impulses+=new Uint32Array(bytes)[1];
 const window=Math.floor(i/60);
 contacts[window]=(contacts[window]??0)+new Uint32Array(bytes)[1]/6000000;
 if(changes.at(-1)?.tick===verify.tick-1)changes.at(-1).following=performance.now()-last;
 if(verify.group!==group){
  group=verify.group;
  changes.push({tick:verify.tick,group,gap:performance.now()-last});
 }
 const done=performance.now();
 const cost=verify.workMs;
 const sample=verify.profile;
 if(sample){
 if(sample.displaySample)displayWindows.push(sample.displaySample);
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
 const trace=intervals.slice();times.sort((a,b)=>a-b);intervals.sort((a,b)=>a-b);
 const summary=values=>{
 if(!values.length)return null;
 values.sort((a,b)=>a-b);
 return {median:values[Math.floor(values.length/2)],p95:values[Math.floor(values.length*.95)]};
 };
 return {trace, firstTick, contacts,changes,displayWindows,reviews:verify.reviews,history:verify.history,transport:verify.transport,synced,computeMs:summary(compute),renderMs:summary(render),reserveMs:summary(reserve),adapter:verify.adapter,count:verify.count,frames:times.length,elapsed,fps:1000*times.length/elapsed,medianMs:times[Math.floor(times.length*.5)],p95Ms:times[Math.floor(times.length*.95)],late,impulses,intervalP95Ms:intervals[Math.floor(times.length*.95)],intervalP99Ms:intervals[Math.floor(times.length*.99)],maxIntervalMs:intervals.at(-1),longIntervals:intervals.filter(t=>t>25).length};
 })()`);
    const nativeShot = await measureDisplay(panel, stats, frames, null, backend);
    const shot = nativeShot ?? (await panel.webContents.capturePage());
    const bitmap = shot.toBitmap();
    let lit = 0;
    for (let i = 0; i < bitmap.length; i += 4) if (bitmap[i] > 140 || bitmap[i + 2] > 140) lit++;
    stats.pacing = frameBudget(stats.trace, stats.firstTick + 1);
    delete stats.trace;
    checkBudget(backend + " producer", stats.pacing);
    console.log(backend, { ...stats, pacing: undefined, native: undefined }, lit);
    writeFileSync(path.join(dir, backend + ".png"), shot.toPNG());
    writeFileSync(
      path.join(dir, backend + ".json"),
      JSON.stringify({ ...stats, checks, lit, startup, pid: process.pid }, null, 2)
    );
    assert.ok(lit > 10000 && stats.impulses > 0 && stats.count === 100000);
    assert.ok(checks[1].max < 0.0002 && checks[2].rmse < 0.0002);
    if (process.platform === "darwin" && backend === "vulkan")
      assert.equal(
        stats.transport,
        process.env.HUSHC_VULKAN_READBACK === "1" ? "rgba" : "iosurface"
      );
    if (rollback) {
      const entry = stats.history.find((item) => item.report?.reverted);
      assert.ok(entry?.report.persisted && entry.commit > entry.sample, "Expected live rollback");
      const change = stats.changes.find((item) => item.tick === entry.commit);
      assert.equal(change.group, entry.report.winner);
      // Check every refresh from the regression decision through the first
      // two frames of the new plan, including shader preparation.
      const intervals = stats.native.pacing.intervals;
      const start = entry.sample - stats.firstTick - 1;
      const end = entry.commit - stats.firstTick + 1;
      assert.ok(start >= 0 && end <= intervals.length);
      const gap = Math.max(...intervals.slice(start, end));
      assert.ok(gap < 25, "Missed refresh at rollback: " + gap);
      console.log("PASS live WebGPU rollback", entry.sample, entry.commit, gap);
    }
    assert.ok(stats.fps >= 59);
    if (continuous) {
      const decision = stats.history.find((r) => r.report?.winner);
      assert.ok(decision?.report.persisted);
      assert.equal(decision.report.results.length, competitors);
      if (programs) {
        assert.deepEqual(decision.report.traversals, programs);
        if (programs.spatial)
          assert.deepEqual(
            decision.report.results.slice(9).map((row) => row.group),
            ["tiled", "split", "cpu-index", ...(plan.cpuDisks ? ["cpu-simulation"] : [])]
          );
        assert.deepEqual(
          decision.report.results.slice(7, 9).map((row) => row.group),
          ["compact", "wide"]
        );
      }
      assert.ok(decision.commit > decision.sample);
      assert.equal(stats.history[0].trigger.reason, "contacts");
      assert.equal(stats.changes[0].tick, decision.commit);
      if (process.env.HUSHC_SWITCH_BUDGET)
        for (const { gap, following } of stats.changes)
          assert.ok(
            gap <= 16.67 && following <= 16.67,
            `Switch ${gap} ms, following ${following} ms`
          );
      assert.ok(stats.contacts.at(-1) < stats.contacts[0] * 0.5);
    }
    if (process.env.HUSHC_TEST_REGRESSION) {
      const snapshot = async () => {
        await execute("verify.change('save')");
        return readFileSync(path.join(root, ".hush", "particles.snapshot"));
      };
      const before = await snapshot();
      const rollback = await execute(`(async()=>{
        for(let i=0;i<240;i++){const r=await verify.observe(100);if(r)return r;}
      })()`);
      assert.ok(rollback.reverted && rollback.persisted);
      assert.equal(await execute("verify.group"), 128);
      assert.ok(before.equals(await snapshot()));
      console.log(
        "PASS injected regression restored previous plan and checkpoint",
        backend,
        before.length
      );
    }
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
    if (!["restart", "retune"].includes(phase))
      for (const file of ["Canvas.md", "hushc.lock"])
        copyFileSync(path.join(dir, file), path.join(root, file));
    const bin = process.env.HUSHC_BIN;
    if (!["restart", "retune"].includes(phase))
      execFileSync(bin, ["build", root], { stdio: "pipe" });
    const pass = JSON.parse(execFileSync(bin, ["inspect", root, "--graphics"]));
    assert.deepEqual(pass, JSON.parse(readFileSync(path.join(dir, "graph.json"))).graphics);
    if (!phase && !continuous && !process.env.HUSHC_PASS_TRIAL) {
      const budget = execFileSync(path.join(root, "build/program"), ["--budget", "1800", "60"], {
        encoding: "utf8",
      });
      writeFileSync(path.join(dir, "budget.txt"), budget);
      console.log("Metal native", budget);
    }
    for (const backend of (process.env.HUSHC_APIS || "vulkan webgpu").split(" "))
      await run(gateway, backend);
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    await gateway.stop();
    rmSync(scratch, { recursive: true, force: true });
    app.exit(process.exitCode ?? 0);
  }
});
