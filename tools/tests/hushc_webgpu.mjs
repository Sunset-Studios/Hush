// Run under Electron from the checkout. Exercise the actual browser WebGPU API.
import { app, BrowserWindow } from "electron";
import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import assert from "node:assert/strict";
const root = mkdtempSync(path.join(tmpdir(), "hushc-webgpu-"));
app.setPath("userData", root);
app.whenReady().then(async () => {
  const win = new BrowserWindow({
    show: false,
    webPreferences: { sandbox: true, contextIsolation: true },
  });
  try {
    await win.loadFile(path.resolve("compiler/portable/test.html"));
    const shader = readFileSync("compiler/portable/src/relocate.wgsl", "utf8");
    const result = await win.webContents.executeJavaScript(`(async()=>{
 const {relocate}=await import("./webgpu.mjs");
 const adapter=await navigator.gpu.requestAdapter();
 const device=await adapter.requestDevice();
 device.pushErrorScope("validation");
 const words=new Uint32Array([0,0,1,100,2,200,3,300,3,1,2,0,0]);
 const source=device.createBuffer({size:words.byteLength,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_DST});
 device.queue.writeBuffer(source,0,words);
 const enc=device.createCommandEncoder();
 const dest=relocate(device,enc,${JSON.stringify(shader)},source,2,3,5,[3,0,2,0,0]);
 const read=device.createBuffer({size:dest.size,usage:GPUBufferUsage.MAP_READ|GPUBufferUsage.COPY_DST});
 enc.copyBufferToBuffer(dest,0,read,0,dest.size);
 device.queue.submit([enc.finish()]);
 const error=await device.popErrorScope();
 if(error)throw Error(error.message);
 await read.mapAsync(GPUMapMode.READ);
 return {vendor:adapter.info.vendor,words:Array.from(new Uint32Array(read.getMappedRange()))};
 })()`);
    const expected = Array(25).fill(0);
    expected.splice(2, 4, 3, 300, 2, 200);
    expected[12] = 1;
    expected[14] = 2;
    assert.deepEqual(result.words, expected);
    console.log("PASS WebGPU growth, sweep and compaction", result.vendor);
  } catch (e) {
    console.error(e);
    process.exitCode = 1;
  } finally {
    win.destroy();
    rmSync(root, { recursive: true, force: true });
    app.exit(process.exitCode ?? 0);
  }
});
