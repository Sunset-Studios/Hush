import { mixedPasses, checkpointSpan, spanLayout, parallelWalk } from "./mixed.mjs";
import { hostDisks } from "./disks.mjs";
// WebGPU compute and render pipelines share a pair of GPU-resident state streams.
export async function webgpu(canvas, { plan, initial, heap }, nativeDisplay = false) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter || adapter.info.isFallbackAdapter) throw Error("Hardware WebGPU unavailable");
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has("timestamp-query") ? ["timestamp-query"] : [],
  });
  try {
    return await pipelines(canvas, adapter, device, { plan, initial, heap }, nativeDisplay);
  } catch (error) {
    device.destroy();
    throw error;
  }
}
export function buildIndex(plan, src, heads, links) {
  const { tile_width: w, tile_height: h, column_major, cell } = plan.cpu_index;
  const tiles = Math.ceil((Math.ceil(plan.width / cell) + 2) / w);
  heads.fill(0);
  for (let i = 0; i < plan.count; i++) {
    const px = src[4 * i],
      py = src[4 * i + 1];
    if (!(px >= 0 && px < plan.width && py >= 0 && py < plan.height))
      throw Error("Invalid index position");
    const x = Math.floor(px / cell) + 1,
      y = Math.floor(py / cell) + 1;
    const key =
      (Math.floor(y / h) * tiles + Math.floor(x / w)) * w * h +
      (column_major ? (x % w) * h + (y % h) : (y % h) * w + (x % w));
    if (key >= heads.length) throw Error("Invalid index extent");
    links[i] = heads[key];
    heads[key] = i + 1;
  }
}

async function pipelines(canvas, adapter, device, { plan, initial, heap }, nativeDisplay) {
  let failure;
  device.lost.then((info) => {
    failure = Error(info.message || "Device lost");
  });
  device.onuncapturederror = (e) => {
    failure = e.error;
  };
  const context = canvas.getContext("webgpu");
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({
    device,
    format,
    alphaMode: "opaque",
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC | GPUTextureUsage.COPY_DST,
  });
  const U = GPUBufferUsage;
  const { count: n, cells, extra, shader } = plan;
  device.pushErrorScope("validation");
  // Opaque velocity-colored particles have just two fragment colors.
  // Rasterize the same quads in the same order and reserve zero for clear.
  const indexed = nativeDisplay && plan.radius && !plan.additive;
  const indexFragment = `
  @fragment fn paletteIndex(v:Vertex)->@location(0) u32 {
    return select(1u, 2u, all(round(v.color*255.0)==round(RIGHT*255.0)));
  }`;
  const module = device.createShaderModule({ code: indexed ? shader + indexFragment : shader });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === "error");
  if (errors.length) throw Error(errors.map((m) => m.lineNum + " " + m.message).join("\n"));
  const scratch = Math.max(n, 4 * (plan.tree_nodes ?? 0));
  const buffers = [16, n * 16, n * 16, cells * 4, n * 4, scratch * 4, scratch * 8, 16, extra].map(
    (size, i) =>
      device.createBuffer({
        size,
        usage:
          U.COPY_DST |
          U.COPY_SRC |
          (i ? U.STORAGE : U.UNIFORM) |
          (i === 1 || i === 2 ? U.VERTEX : 0),
      })
  );
  let tick = plan.tick ?? 0;
  device.queue.writeBuffer(buffers[1 + (tick % 2)], 0, initial);
  if (heap) device.queue.writeBuffer(buffers[8], 0, heap);
  const layout = device.createBindGroupLayout({
    entries: buffers.map((_, binding) => ({
      binding,
      visibility: GPUShaderStage.COMPUTE,
      buffer: { type: ["uniform", "read-only-storage"][binding] ?? "storage" },
    })),
  });
  const groups = [false, true].map((flip) =>
    device.createBindGroup({
      layout,
      entries: buffers.map((_, binding) => ({
        binding,
        resource: {
          buffer: buffers[flip && (binding === 1 || binding === 2) ? 3 - binding : binding],
        },
      })),
    })
  );
  const pipeline_layout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const stages = await Promise.all(
    plan.stages.map(async ([entryPoint, n]) => [
      await device.createComputePipelineAsync({
        layout: pipeline_layout,
        compute: { module, entryPoint },
      }),
      n,
    ])
  );
  const add = { srcFactor: "one", dstFactor: "one", operation: "add" };
  const pipeline = await device.createRenderPipelineAsync({
    layout: "auto",
    vertex: {
      module,
      entryPoint: "vertex",
      buffers: [
        {
          arrayStride: plan.shapes ? 32 : 16,
          stepMode: "instance",
          attributes: Array.from({ length: plan.shapes ? 2 : 1 }, (_, i) => ({
            format: "float32x4",
            offset: i * 16,
            shaderLocation: i,
          })),
        },
      ],
    },
    fragment: {
      module,
      entryPoint: indexed ? "paletteIndex" : "fragment",
      targets: [
        {
          format: indexed ? "r8uint" : format,
          blend: plan.additive ? { color: add, alpha: add } : undefined,
        },
      ],
    },
    primitive: { topology: "triangle-strip" },
  });
  const error = await device.popErrorScope();
  if (error) throw error;
  // Encode dependent passes together. A rejected frame never reaches
  // the canvas, even if it was rendered before validation completed.
  const size = [plan.width, plan.height];
  const image = device.createTexture({
    size,
    format: indexed ? "r8uint" : format,
    usage: GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.COPY_SRC,
  });
  const view = image.createView();
  const timestamps = device.features.has("timestamp-query");
  const queries = timestamps ? device.createQuerySet({ type: "timestamp", count: 4 }) : null;
  const resolve = timestamps
    ? device.createBuffer({ size: 32, usage: U.QUERY_RESOLVE | U.COPY_SRC })
    : null;
  const writes = (index) =>
    queries
      ? { querySet: queries, beginningOfPassWriteIndex: index, endOfPassWriteIndex: index + 1 }
      : undefined;
  const computeTime = writes(0),
    drawTime = writes(2);
  const profile = timestamps ? { compute: 0, render: 0 } : null;
  const read = device.createBuffer({ size: n * 16 + 48, usage: U.MAP_READ | U.COPY_DST });
  let shadow, pendingStep;
  function stageCheckpoint(enc, bank, compact) {
    const span = checkpointSpan(plan, compact);
    const staging = device.createBuffer({
      size: n * 16 + span.size,
      usage: U.MAP_READ | U.COPY_DST,
    });
    enc.copyBufferToBuffer(bank, 0, staging, 0, n * 16);
    enc.copyBufferToBuffer(buffers[8], span.offset, staging, n * 16, span.size);
    return staging;
  }
  let staged;
  async function checkpoint(compact = false) {
    if (!compact) staged?.destroy();
    let copy = compact && staged;
    if (!copy) {
      const enc = device.createCommandEncoder();
      copy = stageCheckpoint(enc, buffers[1 + (tick % 2)], compact);
      device.queue.submit([enc.finish()]);
    }
    staged = null;
    return readCheckpoint(copy);
  }
  async function readCheckpoint(staging) {
    try {
      await staging.mapAsync(GPUMapMode.READ);
      if (failure) throw failure;
      return staging.getMappedRange().slice(0);
    } finally {
      staging.destroy();
    }
  }
  // A CPU tree walk can outlast a display period even across workers.
  // Keep the preview event loop free while private candidates are measured.
  const consumers = [];
  const layouts = new Map(plan.mixed?.cuts.map(([, mask]) => [mask, spanLayout(plan, mask)]));
  const staging =
    plan.mixed &&
    device.createBuffer({
      size: Math.max(...Array.from(layouts.values(), (l) => l.bytes)),
      usage: U.MAP_READ | U.COPY_DST,
    });
  async function hostSpan(mask, raw, layout) {
    if (!plan.mixed.code.slice(1).some((b, i) => mask & (1 << i) && [8, 9].includes(b[0]?.[0])))
      return mixedPasses(plan, raw, tick, mask, layout);
    const slot = 31 - Math.clz32(mask);
    const workers = Math.min(8, navigator.hardwareConcurrency || 1, Math.ceil(n / 4096));
    if (
      (workers > 1 || plan.gravityWasm) &&
      mask === 1 << slot &&
      plan.mixed.code[slot + 1][0][0] === 9
    )
      return parallelWalk(plan, raw, mask, layout, workers, (i, range) =>
        consume(i, mask, raw, layout, range)
      );
    return consume(0, mask, raw, layout);
  }
  function consume(i, mask, raw, layout, range) {
    let consumer = consumers[i];
    if (!consumer) {
      consumer = new Worker(new URL("./consumer.mjs", import.meta.url), { type: "module" });
      const { count, width, height, mixed } = plan;
      consumers[i] = consumer;
      consumer.postMessage({
        plan: { count, width, height, mixed },
        wasm: range ? plan.gravityWasm : undefined,
      });
    }
    return new Promise((resolve, reject) => {
      consumer.onerror = (e) => reject(Error(e.message || "Graph worker failed"));
      consumer.onmessage = ({ data }) => {
        if (data.error) return reject(Error(data.error));
        if (profile && data.simdTargets)
          profile.simdTargets = (profile.simdTargets ?? 0) + data.simdTargets;
        resolve(data.outputs);
      };
      consumer.postMessage({ raw, tick, mask, layout, range }, range ? [] : [raw]);
    });
  }
  const cpu = plan.cpu_simulation ? hostDisks(plan, initial) : null;
  const heads = plan.cpu_index ? new Uint32Array(cells) : null;
  const indexLinks = plan.cpu_index ? new Uint32Array(n) : null;
  const clock = new Uint32Array(1);
  async function frame(
    snapshot = false,
    draws,
    trial = false,
    defer = false,
    readPixels = false,
    prepareRollback = false
  ) {
    staged?.destroy();
    staged = null;
    // A native rollback trial already computed the next bank. Keep its
    // output private across checkpoint verification. Only a subsequent
    // live step may consume it, and only once.
    if (pendingStep) {
      const pending = pendingStep;
      pendingStep = null;
      if (!snapshot && !draws && !trial && defer && readPixels && !failure) {
        const adopt = device.createCommandEncoder();
        adopt.copyBufferToBuffer(pending.heap, 0, buffers[8], 0, extra);
        device.queue.submit([adopt.finish()]);
        pending.heap.destroy();
        // Pixels and status were fenced by the trial. All later state
        // consumers, including checkpoints, use this same ordered queue.
        cpu?.commit();
        tick++;
        return pending.data;
      }
      pending.heap.destroy();
    }
    readyPixels = null;
    if (draws) device.queue.writeBuffer(buffers[8], 0, draws);
    if (failure) throw failure;
    const next = buffers[2 - (tick % 2)];
    let hostMs = 0;
    if (profile) profile.simdTargets = 0;
    if (cpu) {
      const start = performance.now();
      const { impulses, state } = cpu.step(tick);
      device.queue.writeBuffer(next, 0, state);
      device.queue.writeBuffer(buffers[7], 4, Uint32Array.of(impulses));
      await device.queue.onSubmittedWorkDone();
      hostMs = performance.now() - start;
    }
    if (heads) {
      const start = performance.now();
      const copy = device.createCommandEncoder();
      copy.copyBufferToBuffer(buffers[1 + (tick % 2)], 0, read, 0, n * 16);
      device.queue.submit([copy.finish()]);
      await read.mapAsync(GPUMapMode.READ, 0, n * 16);
      try {
        buildIndex(plan, new Float32Array(read.getMappedRange(0, n * 16)), heads, indexLinks);
      } finally {
        read.unmap();
      }
      device.queue.writeBuffer(buffers[3], 0, heads);
      device.queue.writeBuffer(buffers[4], 0, indexLinks);
      await device.queue.onSubmittedWorkDone();
      hostMs = performance.now() - start;
    }
    clock[0] = tick;
    device.queue.writeBuffer(buffers[0], 0, clock);
    let enc = device.createCommandEncoder();
    if (plan.expandable || trial) {
      shadow ??= device.createBuffer({ size: extra, usage: U.COPY_SRC | U.COPY_DST });
      enc.copyBufferToBuffer(buffers[8], 0, shadow, 0, extra);
    }
    if (!heads && !cpu) enc.clearBuffer(buffers[3]);
    if (!cpu) enc.clearBuffer(buffers[7]);
    let cursor = 0;
    function dispatch(end, timestampWrites) {
      if (cursor === end && !timestampWrites) return;
      const compute = enc.beginComputePass({ timestampWrites });
      compute.setBindGroup(0, groups[tick % 2]);
      while (cursor < end) {
        const [stage, count] = stages[cursor++];
        compute.setPipeline(stage);
        compute.dispatchWorkgroups(count);
      }
      compute.end();
    }
    if (plan.mixed) {
      const start = performance.now();
      for (const [end, mask] of plan.mixed.cuts) {
        dispatch(end);
        const layout = layouts.get(mask);
        enc.copyBufferToBuffer(buffers[7], 0, staging, 0, 16);
        if (layout.particles)
          enc.copyBufferToBuffer(buffers[1 + (tick % 2)], 0, staging, 16, n * 16);
        for (const r of layout.ranges)
          enc.copyBufferToBuffer(buffers[8], 4 * r.at, staging, 4 * r.start, 4 * r.size);
        device.queue.submit([enc.finish()]);
        enc = device.createCommandEncoder();
        await staging.mapAsync(GPUMapMode.READ, 0, layout.bytes);
        const raw = staging.getMappedRange(0, layout.bytes).slice(0);
        staging.unmap();
        const status = new Uint32Array(raw, 0, 4);
        if (status[0] || status[2] || status[3]) {
          if (shadow) {
            enc.copyBufferToBuffer(shadow, 0, buffers[8], 0, extra);
            device.queue.submit([enc.finish()]);
          }
          if (status[0] && !status[2] && !status[3]) throw Error("GPU producer fault");
          return status.slice().buffer;
        }
        let outputs;
        try {
          outputs = await hostSpan(mask, raw, layout);
        } catch (error) {
          if (shadow) {
            enc.copyBufferToBuffer(shadow, 0, buffers[8], 0, extra);
            device.queue.submit([enc.finish()]);
          }
          throw error;
        }
        outputs.forEach((v, i) =>
          device.queue.writeBuffer(buffers[8], 4 * plan.mixed.offsets[i], v)
        );
      }
      await device.queue.onSubmittedWorkDone();
      hostMs = performance.now() - start;
    }
    dispatch(stages.length, computeTime);
    const render = enc.beginRenderPass({
      timestampWrites: drawTime,
      colorAttachments: [
        {
          view,
          clearValue: indexed ? [0, 0, 0, 0] : [...plan.clear, 1],
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    render.setPipeline(pipeline);
    render.setVertexBuffer(0, trial && !readPixels ? buffers[1 + (tick % 2)] : next);
    render.draw(4, plan.shapes ? 33 : n);
    render.end();
    const bytes = snapshot ? 16 + n * 16 : 16;
    if (queries) {
      enc.resolveQuerySet(queries, 0, 4, resolve, 0);
      enc.copyBufferToBuffer(resolve, 0, read, bytes, 32);
    }
    enc.copyBufferToBuffer(buffers[7], 0, read, 0, 16);
    if (snapshot) enc.copyBufferToBuffer(next, 0, read, 16, n * 16);
    if (readPixels) encodePixels(enc);
    // Save the incoming and restored checkpoints on the same command
    // buffers as their frames. No second GPU submission is needed.
    let privateHeap;
    if (trial && readPixels) {
      privateHeap = device.createBuffer({ size: extra, usage: U.COPY_SRC | U.COPY_DST });
      enc.copyBufferToBuffer(buffers[8], 0, privateHeap, 0, extra);
      enc.copyBufferToBuffer(shadow, 0, buffers[8], 0, extra);
      staged = stageCheckpoint(enc, buffers[1 + (tick % 2)], true);
    } else if (prepareRollback) {
      staged = stageCheckpoint(enc, next, true);
    }
    device.queue.submit([enc.finish()]);
    const length = bytes + (queries ? 32 : 0);
    const status = read.mapAsync(GPUMapMode.READ, 0, length);
    if (readPixels) {
      // Both maps fence the same submission. Only publish pixels once
      // the simulation status has passed the normal validation below.
      [, readyPixels] = await Promise.all([status, mapPixels()]);
    } else await status;
    const mapped = read.getMappedRange(0, length);
    if (profile) {
      const times = new BigUint64Array(mapped, bytes, 4);
      profile.compute = Number(times[1] - times[0]) / 1e6;
      if (cpu) profile.compute = hostMs;
      else if (profile.compute > 0) profile.compute += hostMs;
      profile.render = Number(times[3] - times[2]) / 1e6;
    }
    const data = mapped.slice(0, bytes);
    read.unmap();
    const [fault, , rows, links] = new Uint32Array(data, 0, 4);
    if (failure) throw failure;
    if (privateHeap) {
      if (!rows && !links && !fault) pendingStep = { heap: privateHeap, data };
      else privateHeap.destroy();
      if (!plan.expandable) {
        shadow.destroy();
        shadow = null;
      }
    } else if (trial || rows || links) {
      if (shadow) {
        const restore = device.createCommandEncoder();
        restore.copyBufferToBuffer(shadow, 0, buffers[8], 0, extra);
        device.queue.submit([restore.finish()]);
        if (!plan.expandable) {
          shadow.destroy();
          shadow = null;
        }
      }
    } else if (!fault) {
      cpu?.commit();
      tick++;
    }
    if (fault && !rows && !links) throw Error("WebGPU compute fault");
    if (!rows && !links && !defer) await present();
    return data;
  }
  // Chromium does not expose a shareable IOSurface for a GPUTexture.
  // Align each row of color indices or BGRA pixels to 256 bytes.
  let stagingImage, readyPixels;
  function encodePixels(copy) {
    if (format !== "bgra8unorm") throw Error("Native display requires BGRA");
    const bytesPerRow = Math.ceil(plan.width / (indexed ? 256 : 64)) * 256;
    stagingImage ??= device.createBuffer({
      size: bytesPerRow * plan.height,
      usage: U.COPY_DST | U.MAP_READ,
    });
    copy.copyTextureToBuffer({ texture: image }, { buffer: stagingImage, bytesPerRow }, size);
  }
  async function pixels() {
    if (readyPixels) {
      const bytes = readyPixels;
      readyPixels = null;
      return bytes;
    }
    const copy = device.createCommandEncoder();
    encodePixels(copy);
    device.queue.submit([copy.finish()]);
    return mapPixels();
  }
  async function mapPixels() {
    await stagingImage.mapAsync(GPUMapMode.READ);
    try {
      if (failure) throw failure;
      return new Uint8Array(stagingImage.getMappedRange().slice(0));
    } finally {
      stagingImage.unmap();
    }
  }
  async function present(drain = true) {
    if (indexed) return; // The native surface consumes the indexed target.
    const copy = device.createCommandEncoder();
    copy.copyTextureToTexture({ texture: image }, { texture: context.getCurrentTexture() }, size);
    device.queue.submit([copy.finish()]);
    // Queue order puts the copy before reuse of image. In a stream
    // the next status mapping fences both submissions. Explicitly
    // drain the tail for single steps, pause, reload and benchmarks.
    if (drain) await device.queue.onSubmittedWorkDone();
    if (failure) throw failure;
  }
  return {
    canvas,
    present,
    pixels,
    rebase(stamp, raw, compact = false) {
      const span = checkpointSpan(plan, compact);
      if (raw.byteLength !== 16 * n + span.size) throw Error("Incompatible live GPU state");
      staged?.destroy();
      staged = null;
      pendingStep?.heap.destroy();
      pendingStep = null;
      tick = stamp;
      cpu?.rebase(raw);
      device.queue.writeBuffer(buffers[1 + (tick % 2)], 0, raw.subarray(0, n * 16));
      device.queue.writeBuffer(buffers[8], span.offset, raw.subarray(n * 16));
    },
    capabilities: {
      minLanes: adapter.info.subgroupMinSize ?? 0,
      maxLanes: adapter.info.subgroupMaxSize ?? 0,
      maxThreads: Math.min(
        device.limits.maxComputeWorkgroupSizeX,
        device.limits.maxComputeInvocationsPerWorkgroup
      ),
    },
    adapter: adapter.info.vendor + " " + adapter.info.architecture,
    frame,
    profile,
    checkpoint,
    close: () => {
      consumers.forEach((worker) => worker.terminate());
      device.destroy();
    },
  };
}
