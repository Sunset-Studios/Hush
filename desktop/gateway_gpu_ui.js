import {
  DisplayClock,
  FramePacer,
  UploadPacer,
  waitForUpload,
} from "../compiler/portable/pacing.mjs";
import { AdaptivePlans } from "../compiler/portable/adaptive.mjs";
import { benchmark, checkDevice } from "../compiler/portable/tuning.mjs";
import { webgpu } from "../compiler/portable/device.mjs";
let canvas = document.querySelector("canvas"),
  status = document.querySelector("footer"),
  button = document.querySelector("button");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const request = window.gpuBridge.request;
async function start() {
  let lastLive;
  let {
    backend,
    plan,
    initial,
    nativeTimer,
    nativeDisplay,
    pacedUploads,
    savedAdapter,
    savedProfile,
    previousGroup,
    previousMs,
  } = await request("init");
  const { width, height, count } = plan;
  canvas.width = width;
  canvas.height = height;
  document.querySelector("#backend").textContent = backend === "webgpu" ? "WebGPU" : "Vulkan";
  document.querySelector("#size").textContent =
    width +
    " × " +
    height +
    (plan.shapes ? " · Live shapes" : " · " + count.toLocaleString() + " instances");
  let gpu = backend === "webgpu" ? await webgpu(canvas, { plan, initial }, nativeDisplay) : null;
  const ctx = gpu ? null : canvas.getContext("2d", { alpha: false });
  let profile,
    surface = false;
  let adapter = gpu?.adapter,
    tick = 0;
  let monitor = null,
    lastDisplay;
  let preparedAt, standby, delivery;
  let job,
    pendingAction,
    action,
    updated = false;
  const history = [];
  const auto = document.querySelector("#auto");
  function record(item) {
    history.push(item);
    if (history.length > 12) history.shift();
  }
  async function drainDelivery() {
    const pending = delivery;
    delivery = null;
    const result = await pending;
    if (result?.error) throw result.error;
  }
  async function cancelComparison() {
    await drainDelivery();
    if (!job) return;
    const current = job;
    current.cancelled = true;
    current.fence.resolve();
    if (current.op !== "revertPlan") await request("cancel");
    await current.done;
  }
  async function beginComparison(trigger, op = "tune") {
    if (job || queued) throw Error("GPU queue must drain before profiling");
    if (delivery) await drainDelivery();
    const task = {
      op,
      lead: nativeDisplay && op === "revertPlan" && !plan.expandable ? 5 : 0,
      sample: tick,
      trigger,
      start: Promise.withResolvers(),
      fence: Promise.withResolvers(),
    };
    job = task;
    status.textContent =
      op === "revertPlan"
        ? "Preparing previous GPU plan…"
        : "Comparing GPU plans in the background…";
    task.done = change(op, null, task)
      .then(
        (report) => {
          record({ sample: task.sample, trigger, commit: tick, report });
          return report;
        },
        (error) => {
          record({ sample: task.sample, error: error.message, commit: tick });
          status.textContent = "Kept current preview · " + error.message;
        }
      )
      .finally(() => {
        task.start.resolve();
        job = null;
      });
    // A WebGPU rollback can prepare while the active device steps.
    // It always takes a fresh checkpoint at the handoff fence.
    if (op !== "revertPlan") await task.start.promise;
  }
  async function handoff(defer = false) {
    const task = job;
    if (!task?.ready || queued) return;
    task.defer = defer;
    task.fence.resolve();
    return task.done;
  }
  async function change(op, requests, task) {
    if (job && !task) await cancelComparison();
    if (delivery && !task) await drainDelivery();
    let candidate, report;
    try {
      const compact = !!task && op === "revertPlan";
      const reuse = compact && !!standby;
      const sampledTick = tick;
      const bytes =
        gpu && !reuse && op !== "restore" ? new Uint8Array(await gpu.checkpoint(compact)) : null;
      if (task?.cancelled) throw Error("GPU comparison cancelled");
      let next = await request(op, {
        bytes,
        tick: sampledTick,
        reuse,
        requests,
        adapter,
        background: !!task,
      });
      if (reuse) {
        next = { plan: standby.plan };
        candidate = standby.gpu;
        standby = null;
      }
      task?.start.resolve();
      if (op === "revertPlan")
        report = { adapter, winner: next.plan.group, reverted: true, reused: reuse };
      if (op === "resumePlan")
        report = { adapter: savedAdapter, winner: next.plan.group, workload: savedProfile };
      if (op === "save") return;
      if (op === "tune") {
        report = gpu
          ? await benchmark(
              next,
              plan.group ?? 128,
              (program) => webgpu(canvas.cloneNode(false), program, nativeDisplay),
              (bytes, tick, probe) => request("digest", { bytes, tick, probe }),
              () => task?.cancelled,
              task ? () => lastLive : null,
              nativeDisplay,
              lastDisplay
            )
          : await request("race");
        if (task?.cancelled) throw Error("GPU comparison cancelled");
        if (report.adapter !== adapter) throw Error("Adapter changed");
        if (!report.winner) {
          await request("abort");
          if (!task || auto.checked) {
            monitor ??= new AdaptivePlans();
            monitor.reviewed();
          }
          if (task) status.textContent = "Retained current plan · " + adapter;
          return report;
        }
        next = await request("select", report);
      }
      for (;;) {
        let surface, pixels, probe;
        if (gpu) {
          surface = reuse ? candidate.canvas : canvas.cloneNode(false);
          if (!reuse) candidate = await webgpu(surface, next, nativeDisplay);
          if (report) {
            checkDevice(report.workload, candidate.capabilities);
            checkDevice(gpu.capabilities, candidate.capabilities);
          }
          if (report && candidate.adapter !== report.adapter) throw Error("WebGPU device changed");
        }
        if (task) {
          if (candidate && !reuse) {
            const warm = await candidate.frame(false, null, true, true);
            if (new Uint32Array(warm, 8, 2).some(Boolean))
              throw Error("Plan needs capacity growth");
          }
          task.ready = true;
          await task.fence.promise;
          if (task.cancelled) throw Error("GPU comparison cancelled");
          const raw = gpu ? new Uint8Array(await gpu.checkpoint(compact)) : null;
          if (candidate) candidate.rebase(tick, raw, compact);
          // The trial is isolated until both the main process and the
          // device finish. Overlap the replay with canonical serialization.
          const stampRequest = request("rebase", { bytes: raw, tick });
          if (compact && nativeDisplay && task.defer)
            task.probeStart = performance.timeOrigin + performance.now();
          const [stamp, tested] = await Promise.allSettled([
            stampRequest,
            compact && nativeDisplay && task.defer
              ? candidate.frame(false, null, true, true, true)
              : null,
          ]);
          // Drain both sides before aborting so a late rebase cannot
          // race cleanup of the pending plan.
          if (stamp.status === "rejected") throw stamp.reason;
          if (tested.status === "rejected") throw tested.reason;
          probe = tested.value;
          Object.assign(next.plan, stamp.value);
        }
        if (gpu) {
          // Copy to the detached canvas before commit. A failed GPU
          // copy can still fall back to the completed original frame.
          const trial = probe ?? (await candidate.frame(false, null, true));
          requests = Array.from(new Uint32Array(trial, 8, 2));
        } else ({ requests, pixels } = await request("trial"));
        if (!requests.some(Boolean)) {
          const commit = await request(
            "commit",
            report && gpu
              ? { bytes: new Uint8Array(await candidate.checkpoint(compact)) }
              : task?.defer
                ? { defer: true }
                : null
          );
          if (gpu) {
            // Retain at most one verified predecessor. Any other
            // committed migration invalidates this pairing.
            standby?.gpu.close();
            standby =
              op === "tune" ||
              (op === "resumePlan" && previousMs && (plan.group ?? 128) === previousGroup)
                ? { gpu, plan: { ...plan, group: plan.group ?? 128 } }
                : null;
            if (task?.defer) {
              // Keep the old canvas visible until the validated texture is ready.
              task.swap = { surface, old: standby ? null : gpu };
            } else {
              canvas.replaceWith(surface);
              canvas = surface;
              if (!standby) gpu.close();
            }
            preparedAt = undefined;
            gpu = candidate;
            adapter = gpu.adapter;
          }
          if (pixels && !task?.defer)
            ctx.putImageData(
              new ImageData(
                new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, pixels.byteLength),
                width,
                height
              ),
              0,
              0
            );
          if (op === "tune" || op === "revertPlan") report.persisted = commit.persisted;
          if (op === "tune") monitor = new AdaptivePlans(report.results[0].meanMs, report.display);
          if (op === "resumePlan") monitor = new AdaptivePlans(previousMs);
          if (op === "revertPlan") {
            monitor = new AdaptivePlans();
            monitor.cooldown = 1800;
            monitor.reviewed();
          }
          if (op === "reload" && !next.plan.group) monitor = null;
          plan = next.plan;
          tick = plan.tick;
          if (nativeDisplay && gpu && !task?.defer) await request("pixels", await gpu.pixels());
          return report;
        }
        if (report) throw Error("Plan trial needs capacity growth");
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
  let note = "";
  if (savedAdapter) {
    try {
      await change("resumePlan");
      note = "Restored GPU plan · " + plan.group + " · " + savedAdapter;
    } catch (error) {
      note = "Using default GPU plan · " + error.message;
    }
    status.textContent = note;
  }
  const pacer = new FramePacer(
    nativeTimer
      ? (delay) => request("wait", performance.timeOrigin + performance.now() + delay)
      : undefined
  );
  const display = new DisplayClock();
  const uploads = new UploadPacer();
  requestAnimationFrame(function refresh(time) {
    display.update(time);
    requestAnimationFrame(refresh);
  });
  let queued = null,
    workMs = 0;
  async function submit(snapshot, defer) {
    const start = performance.now();
    const started = !snapshot && defer ? preparedAt : undefined;
    preparedAt = undefined;
    try {
      let data,
        stats,
        direct = false;
      if (gpu) {
        data = await gpu.frame(
          snapshot,
          plan.shapes ? await request("draws") : null,
          false,
          defer,
          nativeDisplay && !snapshot,
          nativeDisplay && defer && job?.op === "revertPlan" && !job.lead
        );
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
      return {
        data,
        stats,
        direct,
        started: started ?? performance.timeOrigin + start,
        cost: performance.now() - start,
      };
    } catch (error) {
      return { error };
    }
  }
  async function step(snapshot = false, pace = null, more = false) {
    const result = await (queued ?? submit(snapshot, !!pace));
    queued = null;
    if (result.error) throw result.error;
    if (pace && !snapshot) lastLive = performance.now();
    const { data, stats, direct, cost } = result;
    profile = stats;
    if (profile && gpu && nativeDisplay) profile.readyMs = cost;
    if (profile && plan.radius) profile.contactRate = new Uint32Array(data, 4, 1)[0] / count;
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
    // Native handoff normally provides enough overlap on its own.
    const ahead =
      !nativeDisplay && pace && more && plan.radius && !plan.expandable && !document.hidden;
    if (ahead && surface) queued = submit(false, true);
    // The trial draws the current bank while probing the next tick.
    // Use that draw as this frame, with the old result as fallback.
    // Never rebase while a lookahead submission owns the next bank.
    tick++;
    const buffering = pace && job?.ready && job.lead > 0 && !action && !updated && !document.hidden;
    const switching =
      pace && !ahead && !buffering && job?.ready && !action && !updated ? job : null;
    let transfer = 0;
    // Capture the drained tick in the available pre-presentation time.
    // Waiting until after the paint adds checkpoint latency to that frame.
    if (pace && !ahead && !job && !updated && (pendingAction === "tune" || action === "tune")) {
      const start = performance.now();
      pendingAction = action = null;
      auto.checked = true;
      monitor ??= new AdaptivePlans();
      await beginComparison(monitor.trigger);
      transfer = performance.now() - start;
    }
    const overlap = nativeDisplay && switching?.op === "revertPlan";
    if (switching && !overlap) {
      const start = performance.now();
      const report = await handoff(true);
      transfer = performance.now() - start;
      if (report) {
        pace.switching();
        announce(report);
      }
    }
    if (pace && !nativeDisplay) await pace.wait(profile, display.sample());
    const paint = performance.now();
    if (gpu && (pace || (nativeDisplay && !snapshot))) {
      if (switching?.swap) {
        canvas.replaceWith(switching.swap.surface);
        canvas = switching.swap.surface;
        switching.swap.old?.close();
      } else if (!nativeDisplay) await gpu.present(!ahead);
      if (nativeDisplay) {
        const bytes = await gpu.pixels();
        // One upload may overlap simulation. Wait for its credit before
        // sending new pixels, and drain at every transaction boundary.
        const previous = delivery;
        delivery = null;
        const rollbackJob = overlap ? handoff(true) : null;
        const prior = await previous;
        if (prior?.error) throw prior.error;
        const submitted = request("pixels", { bytes, started: result.started });
        const stream =
          pacedUploads &&
          pace &&
          more &&
          plan.radius &&
          !plan.expandable &&
          !document.hidden &&
          !job &&
          !pendingAction;
        if (((buffering && job) || stream) && !action && !updated) {
          if (buffering && job) job.lead--;
          delivery = submitted.catch((error) => ({ error }));
        }
        const [reply, rollback] = await Promise.all([delivery ? prior : submitted, rollbackJob]);
        if (delivery && stream) await waitForUpload(uploads.deadline(prior?.deadline, cost));
        if (rollback) {
          canvas.replaceWith(switching.swap.surface);
          canvas = switching.swap.surface;
          switching.swap.old.close();
          preparedAt = switching.probeStart;
          announce(rollback);
        }
        if (profile) profile.displaySample = reply?.displaySample;
      } else if (ahead) queued = submit(false, true);
    } else if (!gpu && !snapshot) {
      if (surface) {
        const reply = await request("present", result.started);
        if (profile) profile.displaySample = reply?.displaySample;
      } else
        ctx.putImageData(
          new ImageData(new Uint8ClampedArray(data, 16, width * height * 4), width, height),
          0,
          0
        );
    }
    if (profile?.displaySample) lastDisplay = profile.displaySample;
    workMs = cost + transfer + performance.now() - paint;
    if (!nativeDisplay) pace?.finish();
    return data;
  }
  if (location.search.includes("verify=1")) {
    status.textContent = "Measuring GPU compute and rendering";
    button.hidden = true;
    window.verify = {
      startupNote: note,
      async observe(ms, rate) {
        const action = monitor?.observe(ms, rate);
        if (action) return change(action);
      },
      step,
      history,
      enable() {
        monitor = new AdaptivePlans();
      },
      async paced(more = false, injectedCompute) {
        const bytes = await step(false, pacer, more && !pendingAction && !job?.ready);
        if (!job)
          pendingAction ??= monitor?.observe(
            injectedCompute ?? profile?.compute,
            profile?.contactRate,
            profile?.displaySample,
            profile?.readyMs
          );
        if (pendingAction && !queued) {
          const op = pendingAction;
          pendingAction = null;
          if (op === "tune" || (gpu && op === "revertPlan"))
            await beginComparison(monitor.trigger, op);
          else await change(op);
        }
        return bytes;
      },
      get reviews() {
        return (
          monitor && {
            deferred: monitor.deferredReviews,
            readyP95: monitor.readyP95,
            pending: monitor.pendingReview,
            active: job?.trigger,
          }
        );
      },
      get workMs() {
        return workMs;
      },
      pacer,
      change,
      get group() {
        return plan.group ?? 128;
      },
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

  if (plan.radius) {
    auto.parentElement.hidden = false;
    auto.checked = !!monitor;
    auto.onchange = () => {
      if (auto.checked) monitor ??= new AdaptivePlans();
      else {
        monitor = null;
        if (action === "tune") action = null;
        void cancelComparison().catch((error) => {
          status.textContent = error.message;
        });
      }
    };
    const follow = document.getElementById("follow");
    follow.parentElement.hidden = false;
    window.gpuBridge.follow(() => {
      if (follow.checked) updated = true;
    });
  }
  if (plan.radius)
    for (const op of ["save", "restore", "reload", "tune"]) {
      const control = document.getElementById(op);
      control.hidden = false;
      control.onclick = () => {
        action ??= op;
      };
    }

  function announce(report) {
    if (report.reverted) {
      note =
        "Rolled back GPU regression · " +
        report.winner +
        (report.persisted ? "" : " · session only");
      status.textContent = note;
      status.title = "";
      return;
    }
    note =
      "Promoted " +
      report.winner +
      " at tick " +
      tick +
      (report.persisted ? "" : " · session only");
    status.textContent = note;
    status.title = report.results
      .map(
        (r) =>
          r.group +
          " · " +
          (r.rejected ? "rejected (" + r.rejected + ")" : r.meanMs.toFixed(3) + " ms")
      )
      .join("\n");
  }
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
    if (delivery && (paused || document.hidden)) await drainDelivery();
    if (job?.ready && !queued && !action && (paused || document.hidden)) {
      const report = await handoff();
      if (report) announce(report);
    }
    if ((action === "tune" || (gpu && action === "revertPlan")) && !queued) {
      const op = action;
      action = null;
      if (!job) {
        auto.checked = true;
        monitor ??= new AdaptivePlans();
        await beginComparison(monitor.trigger, op);
      }
      continue;
    }
    if (action && !queued) {
      const op = action;
      status.textContent = "Checking GPU state…";
      try {
        const report = await change(op);
        document.querySelector("#rate").textContent = "Tick " + tick;
        status.title = "";
        note = report?.reverted
          ? "Rolled back GPU regression · " +
            report.winner +
            (report.persisted ? "" : " · session only")
          : { save: "Checkpoint saved", restore: "Checkpoint restored", reload: "Build reloaded" }[
              op
            ] +
            " at tick " +
            tick;
        if (op === "reload" && auto.checked && !monitor) monitor = new AdaptivePlans();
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
    await step(false, pacer, !action && !paused && !updated && !document.hidden && !job?.ready);
    const now = performance.now();
    if (!frames) {
      previous = last;
      compute = render = reserve = samples = 0;
    }
    intervals[frames % intervals.length] = now - previous;
    previous = now;
    if (profile && profile.compute > 0) {
      if (!job && !action && !paused && !updated && !document.hidden)
        action = monitor?.observe(
          profile.compute,
          profile.contactRate,
          profile.displaySample,
          profile.readyMs
        );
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
