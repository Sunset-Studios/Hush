// Binary32 arithmetic mirrors precise.wgsl and the unfused Rust worker.
// Keep two host banks, so a rejected trial only overwrites scratch space.
// The register format is lowered once by ir/compute/host.rs. Float32Array
// rounds every instruction result to the same width as the shader.
function forces(n, blocks) {
  const f = Math.fround,
    group = new Uint8Array(n),
    mass = new Float32Array(n).fill(1),
    v = new Float32Array(n * 2);
  const r = new Float32Array(256),
    claims = new Uint8Array(n);
  const bits = new Uint32Array(1),
    value = new Float32Array(bits.buffer);
  const number = (x) => {
    bits[0] = x;
    return value[0];
  };
  let start = 0;
  for (let g = 1; g < blocks[0].length; g++) {
    const [end, x, y] = blocks[0][g],
      a = number(x),
      b = number(y);
    if (!(end > start && end <= n && a > 0 && b > 0)) throw Error("Invalid CPU mass ramp");
    for (let i = start; i < end; i++) {
      group[i] = g;
      mass[i] = a + f(f(b - a) * f((i - start) / Math.max(1, end - start - 1)));
    }
    start = end;
  }
  const body = blocks.filter((b) => b[0][0] === 1),
    pairs = blocks.filter((b) => b[0][0] === 2),
    passes = blocks.filter((b) => b[0][0] === 3);
  const outputs = passes.map(() => new Float32Array(2 * n)),
    acc = outputs.at(-1);
  function inputs(src, i, time) {
    r[0] = src[i * 4];
    r[1] = src[i * 4 + 1];
    r[2] = src[i * 4 + 2] * 60;
    r[3] = src[i * 4 + 3] * 60;
    r[4] = mass[i];
    r[5] = time;
    r[6] = i;
  }
  function arithmetic(op, d, a, b) {
    switch (op) {
      case 0:
        r[d] = number(a);
        break;
      case 1:
        r[d] = r[a] + r[b];
        break;
      case 2:
        r[d] = r[a] - r[b];
        break;
      case 3:
        r[d] = r[a] * r[b];
        break;
      case 4:
        r[d] = Math.min(r[a], r[b]);
        break;
      case 5:
        r[d] = Math.max(r[a], r[b]);
        break;
      case 6:
        r[d] = r[a] - Math.floor(r[a]);
        break;
      case 7:
        r[d] = Math.sqrt(Math.max(r[a], 0));
        break;
      default:
        throw Error("Unknown host instruction");
    }
  }
  function address(x) {
    if (!(Number.isInteger(x) && x >= 0 && x < n)) throw Error("Invalid CPU graph address");
    return x;
  }
  function graph(src, time) {
    for (let s = 0; s < passes.length; s++) {
      const dst = outputs[s],
        code = passes[s];
      dst.fill(0);
      claims.fill(0);
      for (let i = 0; i < n; i++) {
        inputs(src, i, time);
        for (let k = 1; k < code.length; k++) {
          const [op, d, a, b] = code[k];
          if (op === 10) {
            const j = address(r[b]);
            if (a < 2) {
              const q = 4 * j + a * 2,
                scale = a ? 60 : 1;
              r[d] = src[q] * scale;
              r[d + 1] = src[q + 1] * scale;
            } else {
              const prior = outputs[a - 2];
              r[d] = prior[j * 2];
              r[d + 1] = prior[j * 2 + 1];
            }
          } else if (op === 11) {
            const j = address(r[d]);
            if (claims[j]++ || !Number.isFinite(r[a] + r[b]))
              throw Error("Invalid CPU graph store");
            dst[2 * j] = r[a];
            dst[2 * j + 1] = r[b];
          } else arithmetic(op, d, a, b);
        }
      }
    }
  }
  let fx, fy, sx, sy;
  function evaluate(list, g, h) {
    fx = fy = 0;
    for (const code of list) {
      const [, on, from] = code[0];
      if ((on && on !== g) || (from && from !== h)) continue;
      for (let k = 1; k < code.length; k++) {
        const [op, d, a, b] = code[k];
        if (op === 8) {
          fx = f(fx + r[a]);
          fy = f(fy + r[b]);
        } else arithmetic(op, d, a, b);
      }
    }
  }
  const fixed = (x) => Math.sign(x) * Math.floor(Math.abs(x) * 4096 + 0.5);
  return {
    graph,
    mass,
    v,
    cell: pairs.length ? blocks[0][0][1] : 0,
    begin(src, i, time) {
      inputs(src, i, time);
      sx = sy = 0;
    },
    pair(src, i, j, dx, dy, d2) {
      r[7] = -dx;
      r[8] = -dy;
      r[9] = Math.sqrt(d2);
      r[10] = f(src[4 * j + 2] - src[4 * i + 2]) * 60;
      r[11] = f(src[4 * j + 3] - src[4 * i + 3]) * 60;
      r[12] = mass[j];
      evaluate(pairs, group[i], group[j]);
      if (!(Math.abs(fx) <= 512 && Math.abs(fy) <= 512)) throw Error("Invalid CPU pair force");
      sx += fixed(fx);
      sy += fixed(fy);
    },
    kick(src, i) {
      evaluate(body, group[i], 0);
      const denom = f(3600 * mass[i]);
      for (let k = 0; k < 2; k++) {
        const force = f((k ? fy : fx) + f(k ? sy : sx) / 4096);
        const speed = f(src[4 * i + 2 + k] + f(force / denom));
        v[i * 2 + k] = speed + (acc ? f(acc[2 * i + k] / 3600) : 0);
        if (!(Math.abs(v[i * 2 + k]) <= 2048)) throw Error("Invalid CPU velocity");
      }
    },
  };
}

export function hostDisks(
  { count: n, width, height, radius: r, restitution, hostProgram },
  initial
) {
  const program = hostProgram ? forces(n, hostProgram) : null;
  const cell = program?.cell || 2 * r;
  const f = Math.fround,
    diameter = 2 * r,
    pitch = Math.ceil(width / cell) + 2;
  const heads = new Uint32Array(pitch * (Math.ceil(height / cell) + 2)),
    links = new Uint32Array(n),
    mates = new Uint32Array(n);
  const bounce = f(1 + f(restitution));
  let src = new Float32Array(initial),
    dst = new Float32Array(n * 4);
  const key = (i) => Math.floor(src[i + 1] / cell) * pitch + Math.floor(src[i] / cell);
  function step(tick = 0) {
    const time = f(f(tick) / 60);
    program?.graph(src, time);
    heads.fill(n);
    for (let i = 0; i < n; i++) {
      const p = 4 * i;
      if (!(
        src[p] >= 0 &&
        src[p] < width &&
        src[p + 1] >= 0 &&
        src[p + 1] < height &&
        Math.abs(src[p + 2]) <= 2048 &&
        Math.abs(src[p + 3]) <= 2048
      ))
        throw Error("Invalid CPU particle");
      const slot = key(p) + pitch + 1;
      links[i] = heads[slot];
      heads[slot] = i;
    }
    for (let i = 0; i < n; i++) {
      const p = 4 * i,
        origin = key(p);
      program?.begin(src, i, time);
      let visits = 0,
        best = n,
        nearest = diameter * diameter;
      for (let y = 0; y < 3; y++)
        for (let x = 0; x < 3; x++) {
          for (let j = heads[origin + y * pitch + x]; j < n; j = links[j]) {
            if (++visits > 512) throw Error("CPU neighbor visit limit exceeded");
            if (i === j) continue;
            const dx = f(src[p] - src[4 * j]),
              dy = f(src[p + 1] - src[4 * j + 1]);
            const d2 = f(f(dx * dx) + f(dy * dy));
            if (program?.cell && d2 <= cell * cell) program.pair(src, i, j, dx, dy, d2);
            if (d2 < nearest || (d2 === nearest && j < best)) {
              best = j;
              nearest = d2;
            }
          }
        }
      program?.kick(src, i);
      mates[i] = best;
    }
    let impulses = 0;
    for (let i = 0; i < n; i++) {
      const p = 4 * i,
        j = mates[i];
      let x = src[p],
        y = src[p + 1],
        vx = program ? program.v[2 * i] : src[p + 2],
        vy = program ? program.v[2 * i + 1] : src[p + 3];
      if (j < n && mates[j] === i) {
        const q = 4 * j,
          dx = f(x - src[q]),
          dy = f(y - src[q + 1]);
        const dist = f(Math.sqrt(f(f(dx * dx) + f(dy * dy))));
        const nx = dist > f(1e-6) ? f(dx / dist) : i < j ? -1 : 1,
          ny = dist > f(1e-6) ? f(dy / dist) : 0;
        const share = program ? f(program.mass[j] / f(program.mass[i] + program.mass[j])) : 0.5;
        const correction = f(share * Math.max(0, f(diameter - dist)));
        x = f(x + f(nx * correction));
        y = f(y + f(ny * correction));
        const bx = program ? program.v[2 * j] : src[q + 2],
          by = program ? program.v[2 * j + 1] : src[q + 3];
        const approach = f(f(f(vx - bx) * nx) + f(f(vy - by) * ny));
        if (approach < 0) {
          const impulse = f(f(bounce * share) * approach);
          vx = f(vx - f(nx * impulse));
          vy = f(vy - f(ny * impulse));
          if (i < j) impulses++;
        }
      }
      x = f(x + vx);
      y = f(y + vy);
      dst[p] = Math.min(width - r, Math.max(r, x));
      dst[p + 1] = Math.min(height - r, Math.max(r, y));
      dst[p + 2] = x < r || x > width - r ? -vx : vx;
      dst[p + 3] = y < r || y > height - r ? -vy : vy;
    }
    return { impulses, state: dst };
  }
  return {
    step,
    commit() {
      [src, dst] = [dst, src];
    },
    rebase(raw) {
      new Uint8Array(src.buffer).set(raw.subarray(0, n * 16));
    },
  };
}
