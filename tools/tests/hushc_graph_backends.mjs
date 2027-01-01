import { app } from "electron";
import { open_gpu } from "../../desktop/gateway_gpu.js";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
const root = mkdtempSync(path.join(tmpdir(), "hushc-graphs-"));
app.setPath("userData", root);
app.on("window-all-closed", () => {});
async function test(file) {
  const graphics = JSON.parse(readFileSync(file)).graphics;
  let expected;
  for (const backend of ["vulkan", "webgpu"]) {
    const commands = async () => ({
      ...graphics.target,
      compute: false,
      draws: Buffer.from(
        new Int32Array([
          0, 0, 0, 0, 0, 0, 1, 10, 10, 120, 100, 0xff3030, 2, 130, 120, 18, 0, 0x00ff00,
        ]).buffer
      ),
    });
    const panel = await open_gpu(path.dirname(file), backend, graphics, true, commands);
    try {
      const run = (code) => panel.webContents.executeJavaScript(code);
      for (let i = 0; i < 400; i++) {
        const ready = await run("window.gpuError||!!window.verify");
        if (typeof ready === "string") throw Error(ready);
        if (ready) break;
        await delay(50);
      }
      const frames = Number(process.env.HUSHC_STEPS || 3);
      const bytes = await run(
        `(async()=>{for(let k=1;k<${frames};k++)await verify.step();return verify.step(true)})()`
      );
      const state = new Float32Array(bytes, 16);
      assert.ok(state.every(Number.isFinite) && state.some((v) => v !== 0));
      if (!graphics.draws[0].Particles && !graphics.draws[0].Dispatch) {
        assert.deepEqual(
          Array.from(state.subarray(0, 16)),
          [10, 10, 120, 100, 255, 48, 48, 1, 130, 120, 18, 0, 0, 255, 0, 2]
        );
      }
      let max = 0;
      if (expected)
        for (let i = 0; i < state.length; i++)
          max = Math.max(max, Math.abs(state[i] - expected[i]));
      console.log(
        "RESULT",
        backend,
        file,
        state.length / 4,
        "instances",
        frames,
        "ticks",
        max,
        "max difference"
      );
      assert.ok(max < 0.001);
      expected = state;
    } finally {
      panel.destroy();
    }
  }
}
app.whenReady().then(async () => {
  let failed = false;
  try {
    for (const file of process.argv.slice(2)) {
      try {
        await test(file);
      } catch (error) {
        failed = true;
        console.error(file, error);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    app.exit(failed ? 1 : 0);
  }
});
