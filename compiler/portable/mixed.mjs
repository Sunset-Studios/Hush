// A heap-only checkpoint needs no transient tree, scan or queue storage.
// Keep the full layout for record pools and other banked structures.
export function checkpointSpan(plan, compact) {
  const rows = plan.layout;
  if (!compact || !rows?.length || rows.some((r) => r.op !== "heap"))
    return { offset: 0, size: plan.extra };
  const bases = rows.map((r) => r.base);
  const first = Math.min(...bases),
    end = Math.max(...bases) + 3 * plan.count;
  if (!(first >= 0 && end * 4 <= plan.extra)) throw Error("Invalid heap span");
  return { offset: first * 4, size: (end - first) * 4 };
}

// Same numeric pass recipes as src/mixed.rs. Scratch writes stay private
// until every selected pass has succeeded.
// Mirror mixed::needed. Only import dependencies produced outside this
// span, plus the previous generation of a heap updated inside the span.
// Byte 0..16 holds producer status. All other addresses below are words.
export function spanLayout(plan, mask) {
  const { code, offsets, limits } = plan.mixed;
  let reads = 0,
    history = 0,
    particles = false;
  for (const [i, b] of code.slice(1).entries()) {
    if (!(mask & (1 << i))) continue;
    const [kind, , arg, parent] = b[0];
    if (![2, 5, 7].includes(kind)) particles = true;
    switch (kind) {
      case 2:
      case 7:
        reads |= 1 << parent;
        break;
      case 5:
        reads |= (1 << parent) | (1 << code[parent + 1][0][3]);
        break;
      case 3:
      case 4:
        for (const [op, , x] of b.slice(1)) if (op === 10 && x >= 2) reads |= 1 << (x - 2);
        break;
      case 6:
        history |= 1 << i;
        break;
      case 8:
        reads |= (1 << arg) | (1 << parent);
        if (b[1][2]) reads |= 1 << (b[1][2] - 1);
        break;
      case 9:
        reads |= (1 << arg) | (1 << parent) | (1 << b[1][0]) | (1 << b[1][1]);
        break;
    }
  }
  const ranges = [];
  let words = 4 + (particles ? 4 * plan.count : 0);
  const starts = offsets.map((at, i) => {
    if (!(((reads & ~mask) | history) & (1 << i))) return null;
    const size = limits[i] - at,
      start = words;
    ranges.push({ at, start, size });
    words += size;
    return start;
  });
  return { particles, ranges, starts, bytes: words * 4 };
}

export function mixedPasses(plan, raw, tick, mask = plan.mixed.mask, layout, range) {
  const { code, limits, offsets } = plan.mixed,
    n = plan.count;
  const src = new Float32Array(raw, layout ? 16 : 0, layout && !layout.particles ? 0 : 4 * n),
    heap = new Uint32Array(raw, layout ? 0 : n * 16);
  const writes = new Set();
  const out = offsets.map((offset, i) => {
      if (!layout) return heap.subarray(offset, limits?.[i]);
      const start = layout.starts[i];
      return start === null ? undefined : heap.subarray(start, start + limits[i] - offset);
    }),
    bits = new Uint32Array(1),
    val = new Float32Array(bits.buffer);
  const float = (x) => {
    bits[0] = x;
    return val[0];
  };
  const f = Math.fround;
  for (let slot = 0; slot < code.length - 1; slot++) {
    if (!(mask & (1 << slot))) continue;
    const b = code[slot + 1],
      [kind, deps, arg, parent] = b[0];
    writes.add(slot);
    if (kind === 8 || kind === 9) {
      if (kind === 8) {
        writes.add(arg);
        out[arg] = out[arg].slice(0, 3 * n);
      }
      out[slot] = graphConsumer(plan, code[0], b, src, tick, out, range);
      continue;
    }
    if (kind === 1) {
      const side = 2 ** arg,
        bins = side * side,
        v = (out[slot] = new Uint32Array(2 * bins + n));
      const scale = f(side / Math.max(plan.width, plan.height));
      function spread(x) {
        x = Math.min(side - 1, Math.trunc(f(x * scale)));
        x = (x | (x << 4)) & 0xf0f;
        x = (x | (x << 2)) & 0x3333;
        return (x | (x << 1)) & 0x5555;
      }
      for (let i = 0; i < n; i++) {
        const k = spread(src[4 * i]) | (spread(src[4 * i + 1]) << 1);
        v[k]++;
        v[2 * bins + i] = v[bins + k];
        v[bins + k] = i + 1;
      }
    } else if (kind === 2) {
      const bins = 4 ** arg,
        v = (out[slot] = new Uint32Array(bins + 1));
      for (let j = 0; j < bins; j++) v[j + 1] = v[j] + out[parent][j];
    } else if (kind === 5) {
      const bins = 4 ** arg,
        hist = out[code[parent + 1][0][3]],
        v = (out[slot] = new Uint32Array(n));
      for (let j = 0; j < bins; j++) {
        if (hist[j] > 512) throw Error("Dense Morton cell");
        let end = out[parent][j + 1];
        for (let h = hist[bins + j]; h; h = hist[2 * bins + h - 1]) {
          if (h > n || end <= out[parent][j]) throw Error("Invalid histogram chain");
          v[--end] = h - 1;
        }
        if (end !== out[parent][j]) throw Error("Invalid offsets");
        if (!(mask & (1 << code[parent + 1][0][3]))) v.subarray(end, out[parent][j + 1]).sort();
      }
    } else if (kind === 7) {
      const flags = (out[slot] = new Uint32Array((4 ** (arg + 1) - 1) / 3)),
        r = new Float32Array(64);
      let base = 0;
      for (let level = 0; level < arg; level++) {
        const span = 4 ** (arg - level);
        r[11] = level;
        r[12] = (Math.max(plan.width, plan.height) / 2 ** level) ** 2;
        for (let i = 0; i < 4 ** level; i++) {
          r[10] = out[parent][(i + 1) * span] - out[parent][i * span];
          if (r[10] <= 1) continue;
          for (let z = 1; z < b.length; z++) {
            const [op, d, x, y] = b[z];
            switch (op) {
              case 0:
                r[d] = float(x);
                break;
              case 1:
                r[d] = r[x] + r[y];
                break;
              case 2:
                r[d] = r[x] - r[y];
                break;
              case 3:
                r[d] = r[x] * r[y];
                break;
              case 4:
                r[d] = +(r[x] < r[y]);
                break;
              case 5:
                r[d] = +(r[x] > r[y]);
                break;
              case 6:
                r[d] = Math.min(r[x], r[y]);
                break;
              case 7:
                r[d] = Math.max(r[x], r[y]);
                break;
              case 14:
                flags[base + i] = r[d];
                break;
              default:
                throw Error("Invalid split");
            }
          }
        }
        base += 4 ** level;
      }
    } else if ([3, 4, 6].includes(kind)) {
      const v = (out[slot] = new Uint32Array((kind === 6 ? 3 : 2) * n));
      const data = new Float32Array(v.buffer),
        sum = new Int32Array(v.buffer);
      const claims = kind === 3 ? new Uint8Array(n) : null;
      const r = new Float32Array(256),
        species = code[0],
        old = new Float32Array(heap.buffer, heap.byteOffset);
      let start = 0,
        s = 1,
        live = 0;
      const index = (x) => {
        if (!Number.isInteger(x) || x < 0 || x >= n) throw Error("Invalid CPU address");
        return x;
      };
      for (let i = 0; i < n; i++) {
        r[0] = src[4 * i];
        r[1] = src[4 * i + 1];
        r[2] = src[4 * i + 2] * 60;
        r[3] = src[4 * i + 3] * 60;
        r[4] = 1;
        r[5] = tick / 60;
        r[6] = i;
        if (species.length > 1) {
          while (i >= species[s][0]) {
            start = i;
            s++;
          }
          const row = species[s],
            a = float(row[1]);
          r[4] = a + f(f(float(row[2]) - a) * f((i - start) / Math.max(1, row[0] - start - 1)));
        }
        if (kind === 6)
          for (let j = 0; j < 3; j++)
            r[7 + j] = old[(layout ? layout.starts[slot] : offsets[slot]) + 3 * i + j];
        for (let z = 1; z < b.length; z++) {
          const [op, d, x, y] = b[z];
          switch (op) {
            case 0:
              r[d] = float(x);
              break;
            case 1:
              r[d] = r[x] + r[y];
              break;
            case 2:
              r[d] = r[x] - r[y];
              break;
            case 3:
              r[d] = r[x] * r[y];
              break;
            case 4:
              r[d] = +(r[x] < r[y]);
              break;
            case 5:
              r[d] = +(r[x] > r[y]);
              break;
            case 6:
              r[d] = Math.min(r[x], r[y]);
              break;
            case 7:
              r[d] = Math.max(r[x], r[y]);
              break;
            case 10: {
              const j = index(r[y]);
              for (let k = 0; k < 2; k++) {
                r[d + k] =
                  x === 0
                    ? src[4 * j + k]
                    : x === 1
                      ? src[4 * j + 2 + k] * 60
                      : float(out[x - 2][2 * j + k]);
              }
              break;
            }
            case 11:
            case 12: {
              const j = index(r[d]);
              if (op === 11 && claims[j]++) throw Error("Conflicting store");
              for (let k = 0; k < 2; k++) {
                const a = r[k ? y : x],
                  at = 2 * j + k;
                if (!Number.isFinite(a)) throw Error("Nonfinite output");
                if (op === 11) data[at] = a;
                else {
                  const t = a * 4096,
                    lo = Math.floor(t);
                  const term = t - lo === 0.5 ? lo + (lo & 1) : Math.round(t);
                  const total = sum[at] + term;
                  if (Math.abs(a) > 500000 || total > 2147483647 || total < -2147483648)
                    throw Error("Atomic overflow");
                  sum[at] = total;
                }
              }
              break;
            }
            case 13:
              if (r[d]) {
                if (++live > arg || !Number.isFinite(r[x]) || !Number.isFinite(r[y]))
                  throw Error("Invalid heap update");
                data[3 * i] = r[x];
                data[3 * i + 1] = r[y];
                data[3 * i + 2] = Math.min(16777216, r[9] + 1);
              }
              break;
            default:
              throw Error("Unknown CPU instruction");
          }
        }
      }
      if (kind === 4) for (let j = 0; j < v.length; j++) data[j] = sum[j] / 4096;
    } else throw Error("Invalid CPU pass");
  }
  for (let i = 0; i < out.length; i++) if (!writes.has(i)) delete out[i];
  return out;
}

// Split only a standalone traversal. Other spans may depend on intermediate
// writes, so they stay on one worker. Return Morton ranges in submission
// order and scatter only after every worker has validated its output.
export async function parallelWalk(plan, raw, mask, layout, workers, run) {
  const slot = 31 - Math.clz32(mask);
  const orderSlot = plan.mixed.code[slot + 1][1][0];
  const order = new Uint32Array(raw, 4 * layout.starts[orderSlot], plan.count);
  const span = plan.gravityWasm
    ? 4 * Math.ceil(plan.count / (workers * 4))
    : Math.ceil(plan.count / workers);
  const tasks = [];
  for (let start = 0; start < plan.count; start += span)
    tasks.push(run(tasks.length, [start, Math.min(start + span, plan.count)]));
  const parts = await Promise.all(tasks);
  const values = new Uint32Array(2 * plan.count);
  let lane = 0;
  for (const part of parts) {
    const pairs = part[slot];
    for (let j = 0; j < pairs.length; j += 2) {
      const dst = 2 * order[lane++];
      values[dst] = pairs[j];
      values[dst + 1] = pairs[j + 1];
    }
  }
  if (lane !== plan.count) throw Error("Incomplete gravity walk");
  const out = [];
  out[slot] = values;
  return out;
}

// Queue rounds read a stable bank. No vertex sees a neighbor's next
// value before the entire active frontier has completed.
function graphConsumer(plan, species, b, src, tick, out, range) {
  const n = plan.count,
    [kind, , a, c] = b[0],
    r = new Float32Array(256),
    f = Math.fround;
  const [begin, end] = range ?? [0, n];
  const values = new Float32Array(2 * (end - begin)),
    bits = new Uint32Array(values.buffer);
  const view = (u) => new Float32Array(u.buffer, u.byteOffset, u.length);
  const u = new Uint32Array(1),
    f32 = view(u);
  const scalar = (x) => {
    u[0] = x;
    return f32[0];
  };
  function gravityInv(s) {
    f32[0] = s;
    let y = scalar(0x5f375a86 - (u[0] >>> 1));
    for (let k = 0; k < 3; k++) y = f(y * f(1.5 - f(f(0.5 * s * y) * y)));
    return y;
  }
  const program = b.slice(2).map(([op, d, x, y]) => [op, d, op === 0 ? scalar(x) : x, y]);
  const start = [0];
  program.forEach(([op], i) => {
    if (op === 14) start.push(i + 1);
  });
  function expr(k) {
    for (let j = start[k]; j < program.length; j++) {
      const ins = program[j],
        d = ins[1],
        x = ins[2],
        y = ins[3];
      switch (ins[0]) {
        case 0:
          r[d] = x;
          break;
        case 1:
          r[d] = r[x] + r[y];
          break;
        case 2:
          r[d] = r[x] - r[y];
          break;
        case 3:
          r[d] = r[x] * r[y];
          break;
        case 4:
          r[d] = +(r[x] < r[y]);
          break;
        case 5:
          r[d] = +(r[x] > r[y]);
          break;
        case 6:
          r[d] = Math.min(r[x], r[y]);
          break;
        case 7:
          r[d] = Math.max(r[x], r[y]);
          break;
        case 14:
          return r[d];
        default:
          throw Error("Bad consumer instruction");
      }
    }
    throw Error("Missing result");
  }
  function particle(i) {
    r[0] = src[4 * i];
    r[1] = src[4 * i + 1];
    r[2] = src[4 * i + 2] * 60;
    r[3] = src[4 * i + 3] * 60;
    r[4] = 1;
    r[5] = tick / 60;
    r[6] = i;
    let lo = 0;
    for (let k = 1; k < species.length; k++) {
      const [end, x, y] = species[k];
      if (i < end) {
        const m = scalar(x);
        r[4] = m + f(f(scalar(y) - m) * f((i - lo) / Math.max(1, end - lo - 1)));
        break;
      }
      lo = end;
    }
  }
  if (kind === 8) {
    const [rounds, policy, base] = b[1],
      heap = view(out[a]),
      edges = out[c],
      weights = view(edges),
      extra = base ? view(out[base - 1]) : null;
    function load(i) {
      particle(i);
      r[7] = heap[3 * i];
      r[8] = heap[3 * i + 1];
      r[9] = heap[3 * i + 2];
      r[13] = edges[2 * i + 1];
      if (extra) {
        r[14] = extra[2 * i];
        r[15] = extra[2 * i + 1];
      }
    }
    let active = new Uint8Array(n),
      next = new Uint8Array(n);
    for (let i = 0; i < n; i++) {
      load(i);
      active[i] = r[9] > 0 && expr(0);
    }
    for (let round = 0; round < rounds; round++) {
      let any = false;
      next.fill(0);
      for (let i = 0; i < n; i++) {
        if (!active[i]) continue;
        any = true;
        load(i);
        const begin = 2 * n + 4 * edges[2 * i],
          end = begin + 4 * edges[2 * i + 1];
        if (end > edges.length) throw Error("Bad edge span");
        r[16] = r[17] = r[18] = 0;
        r[19] = round;
        for (let j = begin; j < end; j += 4) {
          const id = edges[j + 2],
            w = weights[j + 3];
          if (id >= n) throw Error("Bad edge");
          if (heap[3 * id + 2] > 0) {
            r[16] += f(heap[3 * id] * w);
            r[17] += f(heap[3 * id + 1] * w);
            r[18] += w;
          }
        }
        values[2 * i] = r[20] = expr(1);
        values[2 * i + 1] = r[21] = expr(2);
        if (!Number.isFinite(r[20] + r[21])) throw Error("Invalid iteration");
        if (round + 1 < rounds && expr(3)) {
          if (policy & 1) next[i] = 1;
          if (policy & 2)
            for (let j = begin; j < end; j += 4) {
              const id = edges[j + 2];
              if (heap[3 * id + 2] > 0) next[id] = 1;
            }
        }
      }
      if (!any) break;
      for (let i = 0; i < n; i++)
        if (active[i]) {
          heap[3 * i] = values[2 * i];
          heap[3 * i + 1] = values[2 * i + 1];
        }
      [active, next] = [next, active];
    }
    for (let i = 0; i < n; i++) {
      load(i);
      values[2 * i] = expr(4);
      values[2 * i + 1] = expr(5);
    }
  } else {
    const [orderId, offsetId, depth, soft] = b[1],
      order = out[orderId],
      offset = out[offsetId],
      nodes = out[c],
      data = view(out[a]);
    const eps = f(scalar(soft) ** 2),
      leaves = new Float32Array(4 * n),
      extent = Math.max(plan.width, plan.height);
    // A unit-mass stream with identity leaf expressions does not need
    // two register interpreter calls per source on every worker.
    const unit =
      species.length === 1 && b[2][0] === 14 && b[2][1] === 4 && b[3][0] === 14 && b[3][1] === 4;
    for (let j = 0; j < n; j++) {
      if (order[j] >= n) throw Error("Bad Morton index");
      if (unit) {
        leaves[4 * j] = src[4 * order[j]];
        leaves[4 * j + 1] = src[4 * order[j] + 1];
        leaves[4 * j + 2] = leaves[4 * j + 3] = 1;
        continue;
      }
      particle(order[j]);
      leaves[4 * j] = r[0];
      leaves[4 * j + 1] = r[1];
      leaves[4 * j + 2] = expr(0);
      leaves[4 * j + 3] = expr(1);
    }
    function delta(array, k) {
      r[22] = array[k] - r[0];
      r[23] = array[k + 1] - r[1];
      r[24] = f(r[22] * r[22]) + f(r[23] * r[23]);
      r[25] = array[k + 2];
      r[26] = array[k + 3];
    }
    let first = begin;
    if (range && plan.gravity && end - begin >= 4) {
      const stop = end - ((end - begin) % 4);
      const { reserve, memory, run } = plan.gravity;
      const code = b.flat();
      const banks = [code, new Uint32Array(leaves.buffer), nodes, offset, out[a]];
      const length = banks.reduce((sum, v) => sum + v.length, 0);
      const size = length + 2 * (stop - begin);
      const addr = reserve(size);
      const words = new Uint32Array(memory.buffer, addr, size);
      let at = 0;
      for (const bank of banks) {
        words.set(bank, at);
        at += bank.length;
      }
      const status = run(
        code.length,
        n,
        nodes.length,
        offset.length,
        out[a].length,
        begin,
        stop,
        extent,
        eps
      );
      if (status < 0) throw Error("Invalid SIMD gravity walk");
      if (status) {
        bits.set(words.subarray(length));
        plan.simdTargets = stop - begin;
        first = stop;
      }
    }
    for (let lane = first; lane < end; lane++) {
      const id = order[lane];
      particle(id);
      let cursor = 0,
        work = 0;
      do {
        if (++work > 8192) throw Error("Tree work limit");
        const level = (31 - Math.clz32(3 * cursor + 1)) >> 1,
          key = cursor - (4 ** level - 1) / 3,
          span = 4 ** (depth - level);
        const lo = offset[key * span],
          hi = offset[(key + 1) * span],
          k = cursor * 8;
        r[10] = hi - lo;
        r[11] = level;
        r[12] = (extent / 2 ** level) ** 2;
        delta(data, k);
        if (hi > lo && !expr(2)) {
          const accepted = (lane < lo || lane >= hi) && expr(3);
          if (!accepted && nodes[cursor]) {
            cursor = 4 * cursor + 1;
            continue;
          }
          if (!accepted && ((work += hi - lo) > 8192 || hi > n)) throw Error("Tree work limit");
          const last = accepted ? 1 : hi;
          for (let j = accepted ? 0 : lo; j < last; j++) {
            if (!accepted) {
              if (j === lane) continue;
              delta(leaves, 4 * j);
              r[10] = 1;
            }
            const inv = gravityInv(f(r[24] + eps)),
              inv2 = f(inv * inv),
              x = r[22],
              y = r[23];
            if (accepted) {
              const xx = data[k + 4],
                xy = data[k + 5],
                yy = data[k + 6],
                sx = f(f(xx * x) + f(xy * y)),
                sy = f(f(xy * x) + f(yy * y));
              const correction = f(
                f(f(7.5 * f(f(x * sx) + f(y * sy))) * inv2) - f(1.5 * f(xx + yy))
              );
              r[27] = f(inv * inv2) * f(f(r[25] * x) + f(inv2 * f(f(correction * x) - f(3 * sx))));
              r[28] = f(inv * inv2) * f(f(r[25] * y) + f(inv2 * f(f(correction * y) - f(3 * sy))));
            } else {
              const scale = f(f(f(r[25] * inv) * inv) * inv);
              r[27] = x * scale;
              r[28] = y * scale;
            }
            const dest = range ? lane - begin : id;
            values[2 * dest] += expr(4);
            values[2 * dest + 1] += expr(5);
          }
        }
        const up = (31 - Math.clz32((key + 1) & ~key)) >> 1;
        cursor = up < level ? (4 ** (level - up) - 1) / 3 + (key >> (2 * up)) + 1 : 0;
      } while (cursor);
    }
  }
  if (!values.every(Number.isFinite)) throw Error("Nonfinite graph result");
  return bits;
}
