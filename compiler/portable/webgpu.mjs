// Same storage layout and relocation kernel as the Vulkan adapter.
// Return a fresh pending bank. Publish it only after the queue succeeds.
export function relocate(device, encoder, shader, source, stride, old, capacity, handles) {
  const n = handles.length;
  if (
    ![stride, old, capacity].every(Number.isSafeInteger) ||
    stride < 2 ||
    stride > 17 ||
    n < 1 ||
    n > 1000000 ||
    old < 1 ||
    old > n ||
    capacity < 1 ||
    capacity > n
  )
    throw new RangeError("Invalid heap dimensions");
  const size = 4 * ((capacity + 1) * stride + n + capacity + 3);
  const limit = device.limits.maxStorageBufferBindingSize;
  if (
    source.size < 4 * ((old + 1) * stride + n) ||
    source.size > limit ||
    size > limit ||
    !(source.usage & GPUBufferUsage.STORAGE)
  )
    throw new RangeError("Invalid storage binding");
  const plan = new Uint32Array(n + 4);
  plan.set([stride, old, capacity, n]);
  let next = 0;
  for (let i = 0; i < n; i++) {
    const h = handles[i];
    if (!Number.isSafeInteger(h) || h < 0 || h > old) throw new RangeError("Invalid owner handle");
    if (h) plan[i + 4] = ++next;
  }
  if (next > capacity) throw new RangeError("Insufficient capacity");
  const meta = device.createBuffer({
    size: plan.byteLength,
    usage: GPUBufferUsage.STORAGE,
    mappedAtCreation: true,
  });
  new Uint32Array(meta.getMappedRange()).set(plan);
  meta.unmap();
  const dest = device.createBuffer({
    size,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST,
  });
  const pipeline = device.createComputePipeline({
    layout: "auto",
    compute: { module: device.createShaderModule({ code: shader }), entryPoint: "relocate" },
  });
  const bindings = device.createBindGroup({
    layout: pipeline.getBindGroupLayout(0),
    entries: [source, meta, dest].map((buffer, binding) => ({ binding, resource: { buffer } })),
  });
  const pass = encoder.beginComputePass();
  pass.setPipeline(pipeline);
  pass.setBindGroup(0, bindings);
  pass.dispatchWorkgroups(Math.ceil(n / 64));
  pass.end();
  return dest;
}
