import { FramePacer } from "../compiler/portable/pacing.mjs";
import { app, sharedTexture } from "electron";
import { createRequire } from "node:module";
import path from "node:path";

// Slots belong to this panel. A completed GPU submission is available to
// Chromium, but may not be overwritten until Chromium releases all references.
export function create_metal_presenter() {
  if (
    process.platform !== "darwin" ||
    process.env.HUSHC_CPU_PREVIEW === "1" ||
    !sharedTexture?.importSharedTexture
  )
    return null;
  const file = app.isPackaged
    ? path.join(process.resourcesPath, "metal_preview.node")
    : path.resolve(import.meta.dirname, "../out/metal_preview.node");
  let native;
  try {
    native = createRequire(import.meta.url)(file);
  } catch (error) {
    console.warn("Metal preview unavailable", error.message);
    return null;
  }
  const slots = [];
  const pacer = new FramePacer();
  let previous;
  const present = async (
    frame,
    { width, height, draws, compute = false, particles = false, tick, paused },
    fd = -1,
    display
  ) => {
    let slot = slots.find((s) => !s.busy);
    if (!slot && slots.length === 3) {
      let timer;
      try {
        await Promise.race([
          ...slots.map((s) => s.released),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("Metal surface release timed out")), 500);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
      slot = slots.find((s) => !s.busy);
      if (!slot) throw new Error("Metal surface pool exhausted");
    }
    if (!slot) {
      slot = {};
      slots.push(slot);
    }
    if (slot.width !== width || slot.height !== height) {
      slot.target = native.allocate(width, height);
      Object.assign(slot, { width, height });
    }
    slot.busy = true;
    const ioSurface = await native.render(slot.target, draws, compute, particles, fd);
    // The native fixed-step clock already limits production. Absorb
    // short variations in GPU completion before handing off the surface.
    const paced = particles && !paused;
    if (paced) {
      const now = performance.now();
      if (Number(tick) !== previous + 1 || Math.abs(pacer.target - now) > 24) pacer.reset(now - 5);
      await pacer.wait({ compute: draws.readFloatLE(24), render: ioSurface.gpuMs }, display);
    }
    previous = paced ? Number(tick) : undefined;
    const { promise, resolve } = Promise.withResolvers();
    const importedSharedTexture = sharedTexture.importSharedTexture({
      textureInfo: { pixelFormat: "bgra", codedSize: { width, height }, handle: { ioSurface } },
      allReferencesReleased: () => {
        slot.busy = false;
        resolve();
      },
    });
    slot.released = promise;
    try {
      await sharedTexture.sendSharedTexture({ frame, importedSharedTexture }, width, height);
      if (paced) pacer.finish();
    } finally {
      importedSharedTexture.release();
    }
    if (compute)
      return {
        synced: paced && pacer.synced,
        gpuMs: ioSurface.gpuMs,
        simulation: particles
          ? [
              draws.readUInt32LE(20),
              draws.readFloatLE(24),
              draws.readUInt32LE(28),
              draws.readUInt32LE(44),
            ]
          : [],
        instances: draws.readUInt32LE(0),
        probe:
          ioSurface.lastVertex &&
          [0, 4, 8, 12].map((offset) => ioSurface.lastVertex.readFloatLE(offset)),
      };
  };
  present.drain = () => Promise.all(slots.map((slot) => slot.released));
  return present;
}
