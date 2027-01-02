// Reusable per-device workers. Each call transfers a private copy of the
// completed GPU segment. Only dirty pass buffers return to the device.
import { mixedPasses } from "./mixed.mjs";
let plan;
self.onmessage = ({ data }) => {
  if (data.plan) {
    plan = data.plan;
    if (data.wasm && WebAssembly.validate(data.wasm)) {
      plan.gravity = new WebAssembly.Instance(new WebAssembly.Module(data.wasm)).exports;
    }
    return;
  }
  try {
    plan.simdTargets = 0;
    const outputs = mixedPasses(plan, data.raw, data.tick, data.mask, data.layout, data.range);
    const buffers = [];
    outputs.forEach((v) => buffers.push(v.buffer));
    self.postMessage({ outputs, simdTargets: plan.simdTargets }, buffers);
  } catch (error) {
    self.postMessage({ error: String(error) });
  }
};
