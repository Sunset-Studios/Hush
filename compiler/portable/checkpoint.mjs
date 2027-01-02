// canvas1 particle ABI. Only committed state crosses devices. Slot numbers,
// dispatch scratch, free space and the inactive ping-pong bank are private.
import { checkpointSpan } from "./mixed.mjs";
import { lower } from "./lower.mjs";
function check(ok) {
  if (!ok) throw Error("Invalid or incompatible particle checkpoint");
}
const order = { heap: 0, records: 1, links: 2 };
const ordered = (plan) =>
  [...plan.layout].sort((a, b) => order[a.op] - order[b.op] || (a.name < b.name ? -1 : 1));
const bank = (p, tick) => p.start + ((tick + 1) % 2) * p.size;
const extent = (r, n) => n * (r.op === "heap" ? 4 : r.op === "records" ? r.stride : 2 * r.capacity);
const header = (schema, tick) => `canvas1 ${tick} 1 seconds${schema}\n`;

export function capture(plan, schema, tick, raw, compact = false) {
  const span = checkpointSpan(plan, compact);
  const n = plan.count;
  check(
    schema &&
      Number.isInteger(tick) &&
      tick >= 0 &&
      tick <= 0xffffffff &&
      raw.byteLength === 16 * n + span.size
  );
  const data = new Uint32Array(raw.buffer, raw.byteOffset, raw.byteLength / 4);
  const heap = data.subarray(n * 4);
  const parts = [Buffer.from(header(schema, tick)), Buffer.alloc(8)];
  parts[1].writeDoubleLE((plan.seconds ?? 0) + (tick - (plan.tick ?? 0)) / 60);
  for (const r of ordered(plan)) {
    if (r.initial != null) {
      const size = Buffer.alloc(4);
      size.writeUInt32LE(r.capacity);
      parts.push(size);
    }
    const words = new Uint32Array(extent(r, n));
    if (r.op === "heap") {
      for (let i = 0; i < n; i++) {
        const k = r.base - span.offset / 4 + i * 3;
        if (heap[k + 2]) {
          words[4 * i] = heap[k];
          words[4 * i + 1] = heap[k + 1];
          words[4 * i + 2] = heap[k + 2];
          words[4 * i + 3] = 0x3f800000;
        }
      }
    } else if (r.op === "records") {
      const start = bank(r, tick);
      for (let i = 0; i < n; i++) {
        const slot = heap[start + 1 + i];
        if (!slot) continue;
        check(slot <= r.capacity);
        const k = start + 1 + n + (slot - 1) * r.stride;
        words.set(heap.subarray(k, k + r.stride), i * r.stride);
      }
    } else words.set(heap.subarray(r.base, r.base + words.length));
    parts.push(Buffer.from(words.buffer));
  }
  parts.push(Buffer.from(data.buffer, data.byteOffset, n * 16));
  return Buffer.concat(parts);
}

export function restore(graphics, schema, bytes, growth = new Map()) {
  const line = bytes.indexOf(10) + 1;
  check(schema && line > 0 && line <= 1536 && bytes.length >= line + 8);
  const tick = Number(bytes.toString("utf8", 0, line).split(" ")[1]);
  check(
    Number.isInteger(tick) &&
      tick >= 0 &&
      tick < 0xffffffff &&
      bytes.toString("utf8", 0, line) === header(schema, tick)
  );
  const seconds = bytes.readDoubleLE(line);
  check(Number.isFinite(seconds) && Math.abs(seconds - tick / 60) < 1e-4);
  const { plan: seed } = lower(graphics, undefined, true);
  const n = seed.count;
  const sizes = new Map(),
    chunks = new Map();
  let offset = line + 8;
  for (const r of ordered(seed)) {
    if (r.initial != null) {
      const size = bytes.readUInt32LE(offset);
      offset += 4;
      check(size >= r.initial && size <= r.maximum);
      r.capacity = size;
      sizes.set(r.name, Math.max(size, growth.get(r.name) ?? 0));
    }
    const end = offset + extent(r, n) * 4;
    check(end <= bytes.length);
    chunks.set(r.name, {
      capacity: r.capacity,
      words: new Uint32Array(Uint8Array.from(bytes.subarray(offset, end)).buffer),
    });
    offset = end;
  }
  check(offset + n * 16 === bytes.length);
  // Reuse the checked layout unless restoration changes a dynamic extent.
  const plan = sizes.size ? lower(graphics, sizes, true).plan : seed;
  const initial = new Float32Array(n * 4);
  plan.tick = tick;
  plan.seconds = seconds;
  plan.restored = true;
  new Uint8Array(initial.buffer).set(bytes.subarray(offset));
  for (let i = 0; i < initial.length; i += 4) {
    const r = plan.radius;
    check(
      initial[i] >= r &&
        initial[i] <= plan.width - r &&
        initial[i + 1] >= r &&
        initial[i + 1] <= plan.height - r &&
        Math.abs(initial[i + 2]) <= 4096 &&
        Math.abs(initial[i + 3]) <= 4096
    );
  }
  const heap = new Uint32Array(plan.extra / 4);
  const pools = new Map(plan.layout.filter((p) => p.op === "records").map((p) => [p.name, p]));
  // References may be cyclic. Resolve against all canonical rows, even
  // when the destination pool has not yet been assigned physical slots.
  function live(name, id) {
    const p = pools.get(name);
    return id > 0 && id <= n && chunks.get(name).words[(id - 1) * p.stride] !== 0;
  }
  for (const r of plan.layout) {
    const { words, capacity } = chunks.get(r.name),
      floats = new Float32Array(words.buffer);
    let used = 0;
    if (r.op === "heap") {
      for (let k = 0; k < words.length; k += 4) {
        if (!words[k + 3]) {
          check(!(words[k] | words[k + 1] | words[k + 2]));
          continue;
        }
        check(
          ++used <= r.capacity &&
            floats[k + 3] === 1 &&
            Number.isFinite(floats[k]) &&
            Number.isFinite(floats[k + 1]) &&
            Number.isInteger(floats[k + 2]) &&
            floats[k + 2] >= 1 &&
            floats[k + 2] <= 16777216
        );
        const at = r.base + (3 * k) / 4;
        heap[at] = words[k];
        heap[at + 1] = words[k + 1];
        heap[at + 2] = words[k + 2];
      }
    } else if (r.op === "records") {
      const start = bank(r, tick);
      for (let i = 0; i < n; i++) {
        const k = i * r.stride;
        if (!words[k]) {
          for (let j = 1; j < r.stride; j++) check(!words[k + j]);
          continue;
        }
        check(words[k] <= 16777216 && used < capacity);
        for (const f of r.fields) {
          const j = k + f.offset;
          if (f.ref && words[j]) check(live(f.ref, words[j]));
          if (f.kind === "f32") check(Number.isFinite(floats[j]));
          if (f.kind === "bool") check(words[j] <= 1);
        }
        heap.set(words.subarray(k, k + r.stride), start + 1 + n + used * r.stride);
        heap[start + 1 + i] = ++used;
      }
      heap[start] = used;
    } else {
      for (let k = 0; k < words.length; k += 2) {
        const owner = Math.floor(k / (2 * capacity)),
          id = words[k];
        check(
          id
            ? live(r.records, owner + 1) && live(r.records, id) && Number.isFinite(floats[k + 1])
            : !words[k + 1]
        );
        const target = r.base + k + 2 * owner * (r.capacity - capacity);
        heap[target] = id;
        heap[target + 1] = words[k + 1];
      }
    }
  }
  return { plan, initial, heap };
}

// Each counter encodes the requesting layout index and its high-water mark.
// Simultaneous requests of the same kind are serviced on successive trials.
export function expand(plan, requests, sizes) {
  for (const code of requests) {
    if (!code) continue;
    const r = plan.layout[(code >>> 24) - 1],
      wanted = code & 0xffffff;
    if (!r || !(wanted > r.capacity && wanted <= r.maximum)) throw Error("GPU heap limit exceeded");
    sizes.set(r.name, Math.min(r.maximum, Math.max(wanted, 2 * r.capacity)));
  }
}
