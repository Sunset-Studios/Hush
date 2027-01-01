// WebGPU compute and render pipelines share a pair of GPU-resident state streams.
export async function webgpu(canvas, { plan, initial, heap }) {
  const adapter = await navigator.gpu?.requestAdapter({ powerPreference: "high-performance" });
  if (!adapter || adapter.info.isFallbackAdapter) throw Error("Hardware WebGPU unavailable");
  const device = await adapter.requestDevice({
    requiredFeatures: adapter.features.has("timestamp-query") ? ["timestamp-query"] : [],
  });
  try {
    return await pipelines(canvas, adapter, device, { plan, initial, heap });
  } catch (error) {
    device.destroy();
    throw error;
  }
}
async function pipelines(canvas, adapter, device, { plan, initial, heap }) {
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
  const module = device.createShaderModule({ code: shader });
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
      entryPoint: "fragment",
      targets: [{ format, blend: plan.additive ? { color: add, alpha: add } : undefined }],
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
    format,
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
  let shadow;
  async function checkpoint() {
    const staging = device.createBuffer({ size: n * 16 + extra, usage: U.MAP_READ | U.COPY_DST });
    try {
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(buffers[1 + (tick % 2)], 0, staging, 0, n * 16);
      enc.copyBufferToBuffer(buffers[8], 0, staging, n * 16, extra);
      device.queue.submit([enc.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      if (failure) throw failure;
      return staging.getMappedRange().slice(0);
    } finally {
      staging.destroy();
    }
  }
  const clock = new Uint32Array(1);
  async function frame(snapshot = false, draws, trial = false, defer = false) {
    if (draws) device.queue.writeBuffer(buffers[8], 0, draws);
    if (failure) throw failure;
    const next = buffers[2 - (tick % 2)];
    clock[0] = tick;
    device.queue.writeBuffer(buffers[0], 0, clock);
    const enc = device.createCommandEncoder();
    if (plan.expandable || trial) {
      shadow ??= device.createBuffer({ size: extra, usage: U.COPY_SRC | U.COPY_DST });
      enc.copyBufferToBuffer(buffers[8], 0, shadow, 0, extra);
    }
    enc.clearBuffer(buffers[3]);
    enc.clearBuffer(buffers[7]);
    const compute = enc.beginComputePass({ timestampWrites: computeTime });
    compute.setBindGroup(0, groups[tick % 2]);
    for (const [stage, n] of stages) {
      compute.setPipeline(stage);
      compute.dispatchWorkgroups(n);
    }
    compute.end();
    const render = enc.beginRenderPass({
      timestampWrites: drawTime,
      colorAttachments: [
        {
          view,
          clearValue: [...plan.clear, 1],
          loadOp: "clear",
          storeOp: "store",
        },
      ],
    });
    render.setPipeline(pipeline);
    render.setVertexBuffer(0, trial ? buffers[1 + (tick % 2)] : next);
    render.draw(4, plan.shapes ? 33 : n);
    render.end();
    const bytes = snapshot ? 16 + n * 16 : 16;
    if (queries) {
      enc.resolveQuerySet(queries, 0, 4, resolve, 0);
      enc.copyBufferToBuffer(resolve, 0, read, bytes, 32);
    }
    enc.copyBufferToBuffer(buffers[7], 0, read, 0, 16);
    if (snapshot) enc.copyBufferToBuffer(next, 0, read, 16, n * 16);
    device.queue.submit([enc.finish()]);
    const length = bytes + (queries ? 32 : 0);
    await read.mapAsync(GPUMapMode.READ, 0, length);
    const mapped = read.getMappedRange(0, length);
    if (profile) {
      const times = new BigUint64Array(mapped, bytes, 4);
      profile.compute = Number(times[1] - times[0]) / 1e6;
      profile.render = Number(times[3] - times[2]) / 1e6;
    }
    const data = mapped.slice(0, bytes);
    read.unmap();
    const [fault, , rows, links] = new Uint32Array(data, 0, 4);
    if (failure) throw failure;
    if (trial || rows || links) {
      if (shadow) {
        const restore = device.createCommandEncoder();
        restore.copyBufferToBuffer(shadow, 0, buffers[8], 0, extra);
        device.queue.submit([restore.finish()]);
        if (!plan.expandable) {
          shadow.destroy();
          shadow = null;
        }
      }
    } else tick++;
    if (fault && !rows && !links) throw Error("WebGPU compute fault");
    if (!rows && !links && !defer) await present();
    return data;
  }
  async function present(drain = true) {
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
    present,
    adapter: adapter.info.vendor + " " + adapter.info.architecture,
    frame,
    profile,
    checkpoint,
    close: () => device.destroy(),
  };
}
