// Expand the three opaque colors into the native, 256-byte-aligned BGRA
// surface. The caller serializes uploads, so a single scratch image suffices.
export function particleImage(width, height, clear, colors) {
  const stride = Math.ceil(width / 256) * 256;
  const pitch = Math.ceil(width / 64) * 64;
  const pixels = new Uint32Array(pitch * height);
  const bytes = new Uint8Array(pixels.buffer);
  const lut = new Uint32Array(256);
  for (const [i, [r, g, b]] of [clear, ...colors].entries())
    lut[i] = 0xff000000 | (r << 16) | (g << 8) | b;
  return (indices) => {
    if (indices.byteLength !== stride * height) throw Error("Invalid WebGPU index image");
    for (let y = 0; y < height; y++) {
      const src = y * stride,
        dst = y * pitch;
      for (let x = 0; x < width; x++) pixels[dst + x] = lut[indices[src + x]];
    }
    return bytes;
  };
}
