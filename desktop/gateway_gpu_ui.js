import { DisplayClock, FramePacer } from "../compiler/portable/pacing.mjs";
import { webgpu } from "../compiler/portable/device.mjs";
let canvas = document.querySelector("canvas"),
  status = document.querySelector("footer"),
  button = document.querySelector("button");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const request = window.gpuBridge.request;
async function start() {
  let { backend, plan, initial } = await request("init");
  const { width, height, count } = plan;
  canvas.width = width;
  canvas.height = height;
  document.querySelector("#backend").textContent = backend === "webgpu" ? "WebGPU" : "Vulkan";
  document.querySelector("#size").textContent =
    width +
    " × " +
    height +
    (plan.shapes ? " · Live shapes" : " · " + count.toLocaleString() + " instances");
  let gpu = backend === "webgpu" ? await webgpu(canvas, { plan, initial }) : null;
  const ctx = gpu ? null : canvas.getContext("2d", { alpha: false });
  let profile,
    surface = false;
  let adapter = gpu?.adapter,
    tick = 0;
  async function change(op, requests) {
    let candidate;
    try {
      const bytes = gpu && op !== "restore" ? new Uint8Array(await gpu.checkpoint()) : null;
      let next = await request(op, { bytes, tick, requests });
      if (op === "save") return;
      for (;;) {
        let surface, pixels;
        if (gpu) {
          surface = canvas.cloneNode(false);
          candidate = await webgpu(surface, next);
          const trial = await candidate.frame(false, null, true);
          requests = Array.from(new Uint32Array(trial, 8, 2));
        } else ({ requests, pixels } = await request("trial"));
        if (!requests.some(Boolean)) {
          await request("commit");
          if (gpu) {
            canvas.replaceWith(surface);
            canvas = surface;
            gpu.close();
            gpu = candidate;
            adapter = gpu.adapter;
          }
          if (pixels)
            ctx.putImageData(
              new ImageData(
                new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength),
                width,
                height
              ),
              0,
              0
            );
          plan = next.plan;
          tick = plan.tick;
          return;
        }
        candidate?.close();
        candidate = null;
        next = await request("retry", { requests });
      }
    } catch (e) {
      candidate?.close();
      await request("abort");
      throw e;
    }
  }
  const pacer = new FramePacer();
  const display = new DisplayClock();
  requestAnimationFrame(function refresh(time) {
    display.update(time);
    requestAnimationFrame(refresh);
  });
  let queued = null,
    workMs = 0;
  async function submit(snapshot, defer) {
    const start = performance.now();
    try {
      let data,
        stats,
        direct = false;
      if (gpu) {
        data = await gpu.frame(snapshot, plan.shapes ? await request("draws") : null, false, defer);
        stats = gpu.profile ? { ...gpu.profile } : null;
      } else {
        const reply = await request(snapshot ? "snapshot" : "frame");
        adapter = reply.adapter;
        direct = reply.surface;
        stats = reply.profile;
        const bytes = reply.bytes;
        data =
          bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
            ? bytes.buffer
            : bytes.slice().buffer;
      }
      return { data, stats, direct, cost: performance.now() - start };
    } catch (error) {
      return { error };
    }
  }
  async function step(snapshot = false, pace = null, more = false) {
    const result = await (queued ?? submit(snapshot, !!pace));
    queued = null;
    if (result.error) throw result.error;
    const { data, stats, direct, cost } = result;
    profile = stats;
    surface = direct;
    const requests = new Uint32Array(data, 8, 2);
    if (requests[0] || requests[1]) {
      await change("grow", Array.from(requests));
      pace?.reset();
      return step(snapshot, pace, more);
    }
    // A second simulation may start once its predecessor validates.
    // The Vulkan worker owns a different target while Chromium consumes
    // this one. WebGPU must enqueue the copy before reusing its texture.
    const ahead = pace && more && plan.radius && !plan.expandable && !document.hidden;
    if (ahead && surface) queued = submit(false, true);
    if (pace) await pace.wait(profile, display.sample());
    const paint = performance.now();
    if (gpu && pace) {
      await gpu.present(!ahead);
      if (ahead) queued = submit(false, true);
    } else if (!gpu && !snapshot) {
      if (surface) await request("present");
      else
        ctx.putImageData(
          new ImageData(new Uint8ClampedArray(data, 16, width * height * 4), width, height),
          0,
          0
        );
    }
    workMs = cost + performance.now() - paint;
    tick++;
    pace?.finish();
    return data;
  }
  if (location.search.includes("verify=1")) {
    status.textContent = "Measuring GPU compute and rendering";
    button.hidden = true;
    window.verify = {
      step,
      paced: (more = false) => step(false, pacer, more),
      get workMs() {
        return workMs;
      },
      pacer,
      change,
      get tick() {
        return tick;
      },
      get transport() {
        return gpu ? "webgpu" : surface ? "iosurface" : "rgba";
      },
      get profile() {
        return profile;
      },
      get sizes() {
        return plan.layout?.map((r) => [r.name, r.capacity]);
      },
      get adapter() {
        return adapter;
      },
      count,
    };
    return;
  }
  let paused = false,
    last = performance.now(),
    frames = 0;
  button.disabled = false;
  button.onclick = () => {
    paused = !paused;
    button.textContent = paused ? "Resume" : "Pause";
    last = performance.now();
    pacer.reset();
    frames = 0;
  };
  let action,
    updated = false;
  if (plan.radius) {
    const follow = document.getElementById("follow");
    follow.parentElement.hidden = false;
    window.gpuBridge.follow(() => {
      if (follow.checked) updated = true;
    });
  }
  if (plan.radius)
    for (const op of ["save", "restore", "reload"]) {
      const control = document.getElementById(op);
      control.hidden = false;
      control.onclick = () => {
        action ??= op;
      };
    }
  let note = "";
  const rate = document.querySelector("#rate");
  const intervals = new Float32Array(120);
  let previous = 0,
    compute = 0,
    render = 0,
    reserve = 0,
    samples = 0;
  for (;;) {
    if (!action && updated) {
      action = "reload";
      updated = false;
    }
    if (action && !queued) {
      const op = action;
      status.textContent = "Checking GPU state…";
      try {
        await change(op);
        document.querySelector("#rate").textContent = "Tick " + tick;
        note =
          { save: "Checkpoint saved", restore: "Checkpoint restored", reload: "Build reloaded" }[
            op
          ] +
          " at tick " +
          tick;
      } catch (error) {
        note = "Kept current preview · " + error.message;
      }
      status.textContent = note;
      action = null;
      last = performance.now();
      pacer.reset();
      frames = 0;
    }
    if (!queued && (paused || document.hidden)) {
      await delay(50);
      pacer.reset();
      last = performance.now();
      frames = 0;
      continue;
    }
    await step(false, pacer, !action && !paused && !updated && !document.hidden);
    const now = performance.now();
    if (!frames) {
      previous = last;
      compute = render = reserve = samples = 0;
    }
    intervals[frames % intervals.length] = now - previous;
    previous = now;
    if (profile && profile.compute > 0) {
      compute += profile.compute;
      render += profile.render;
      samples++;
    }
    reserve += pacer.reserve;
    frames++;
    if (frames === 1 && !note)
      status.textContent =
        adapter +
        (plan.shapes
          ? " · Live draw stream"
          : surface
            ? " · IOSurface"
            : gpu
              ? " · GPU canvas"
              : " · RGBA readback");
    if (now - last >= 1000) {
      const gaps = intervals.slice(0, frames).sort();
      rate.title = [
        "Frame interval p95 " + gaps[Math.floor(gaps.length * 0.95)].toFixed(1) + " ms",
        "Scheduling reserve " + (reserve / frames).toFixed(2) + " ms",
        samples
          ? "Mean compute " + (compute / samples).toFixed(2) + " ms"
          : "GPU timestamps unavailable",
        samples && render > 0
          ? "Mean render " + (render / samples).toFixed(2) + " ms"
          : "Render timing unavailable",
      ].join("\n");
      rate.textContent =
        ((1000 * frames) / (now - last)).toFixed(1) +
        " FPS · Tick " +
        tick +
        (pacer.gpuMs ? " · GPU " + pacer.gpuMs.toFixed(1) + " ms" : "");
      last = now;
      frames = 0;
    }
  }
}
start().catch((e) => {
  window.gpuError = e.stack + " " + e.message;
  status.textContent = e.message;
  button.disabled = true;
  console.error(e);
});
