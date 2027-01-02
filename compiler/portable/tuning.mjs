// Only vary the independent particle kernels. Graph scans and indirect
// producers keep their original workgroup contract.
const kernels = ["partition_cells", "neighbors", "collide"];
const planIds = [128, 64, 256, "halo", "bucket"];
const modelGroups = ["compact", "wide"];
const spatialGroups = ["tiled", "split", "cpu-index"];
const cpu = "cpu-simulation";
const allGroups = [...modelGroups, ...spatialGroups, cpu];
export function cpuEligible(d) {
  return (
    !!d?.host_program ||
    (!!d?.traversals?.spatial && !d.graph && !d.collections?.length && !d.kernels?.length)
  );
}
const mixed = (g) => typeof g === "string" && /^passes-[1-9][0-9]{0,3}$/.test(g);
export function passGroups(code) {
  const masks = new Set();
  let union = 0;
  (code ?? []).slice(1).forEach((b, i) => {
    if (!b.length) return;
    masks.add(b[0][1]);
    masks.add(1 << i);
    if (b[0][0] !== 9) union |= 1 << i;
  });
  if (union) masks.add(union);
  return [...masks].map((m) => "passes-" + m);
}
export const isWalk = (code, g) =>
  mixed(g) && code?.slice(1).some((b, i) => b[0]?.[0] === 9 && Number(g.slice(7)) & (1 << i));
const processor = (g) => (g === cpu ? "cpu" : mixed(g) ? "mixed" : "gpu");
const indexProcessor = (g) => (g === "cpu-index" || g === cpu ? "cpu" : "gpu");
export const planCount = (plan) =>
  passGroups(plan.passProgram).length +
  planIds.length +
  2 +
  (plan.cpuDisks ? 1 : 0) +
  (plan.traversals?.spatial ? 5 : plan.traversals ? 2 : 0);

export function checkTraversals(programs) {
  const spec = programs?.spatial;
  if (
    spec !== undefined &&
    (!spec ||
      Object.keys(spec).length !== 4 ||
      ![2, 4, 8, 16].includes(spec.tile_width) ||
      ![2, 4, 8, 16].includes(spec.tile_height) ||
      typeof spec.column_major !== "boolean" ||
      ![64, 128, 256].includes(spec.prepare_width))
  )
    throw Error("Invalid spatial program");
  for (const name of modelGroups) {
    const batches = programs?.[name];
    if (
      !Array.isArray(batches) ||
      !batches.length ||
      batches.length > 9 ||
      !batches.every(
        (b) =>
          Array.isArray(b) &&
          b.length &&
          b.length <= 8 &&
          b.every((i) => Number.isInteger(i) && i >= 0 && i < 9)
      )
    )
      throw Error("Invalid traversal batches");
    const cells = batches.flat();
    const width = Math.max(...batches.map((b) => b.length));
    if (
      cells.length !== 9 ||
      new Set(cells).size !== 9 ||
      (name === "compact" ? width > 3 : width < 4)
    )
      throw Error("Invalid traversal coverage or width");
  }
}

function extraGroups(current, programs, eligible, code) {
  const groups = [];
  if (programs) {
    checkTraversals(programs);
    groups.push(...modelGroups);
    if (programs.spatial) groups.push(...spatialGroups);
  }
  if (eligible) groups.push(cpu);
  groups.push(...passGroups(code));
  if ((mixed(current) || allGroups.includes(current)) && !groups.includes(current))
    throw Error("Missing active implementation");
  return groups.map((group) => (group === current ? 128 : group));
}
const splitPlan = /^(linked|halo|bucket)-(64|128|256)x(64|128|256)$/;
const validPlan = (g) =>
  (typeof g === "string" && splitPlan.test(g)) ||
  mixed(g) ||
  planIds.includes(g) ||
  allGroups.includes(g) ||
  ["halo-64", "halo-256", "bucket-64", "bucket-256"].includes(g);
const layoutOf = (g) => (typeof g === "string" ? g.split("-")[0] : g);
export const checkpoints = [4, 24, 44, 64, 84, 104];
const candidates = (current) => [
  current,
  ...planIds.filter(
    (n) =>
      n !==
      (mixed(current) || layoutOf(current) === "linked" || allGroups.includes(current)
        ? 128
        : layoutOf(current))
  ),
];
// Inspect only the committed position bank at a tuning boundary.
export function occupancy({ plan, initial }) {
  const { count, cellPixels, width } = plan;
  if (initial?.length !== count * 4 || !(cellPixels > 0)) throw Error("Missing particle profile");
  const bins = new Map(),
    cols = Math.ceil(width / cellPixels);
  let peak = 0,
    singles = 0,
    crowded = 0;
  for (let i = 0; i < initial.length; i += 4) {
    const key =
      Math.floor(initial[i + 1] / cellPixels) * cols + Math.floor(initial[i] / cellPixels);
    const n = (bins.get(key) ?? 0) + 1;
    bins.set(key, n);
    peak = Math.max(peak, n);
  }
  for (const n of bins.values()) {
    if (n === 1) singles++;
    if (n >= 3) crowded += n;
  }
  return { count, occupied: bins.size, singles, crowded, peak };
}
export function checkDevice(profile, caps) {
  if (profile && ["minLanes", "maxLanes", "maxThreads"].some((key) => profile[key] !== caps?.[key]))
    throw Error("GPU dispatch limits changed");
}
export function devicePlan(workload, current, pilotChoice) {
  const { count, singles, crowded, minLanes, maxLanes, maxThreads } = workload;
  if (
    ![count, singles, crowded, minLanes, maxLanes, maxThreads].every(
      (n) => Number.isSafeInteger(n) && n >= 0
    ) ||
    !count ||
    singles + crowded > count
  )
    throw Error("Invalid hardware profile");
  const layout = crowded * 2 >= count ? "halo" : singles * 5 >= 4 * count ? "linked" : "bucket";
  // A subgroup range is not a fixed SIMD width. Fall back to measured
  // dispatch performance where the API does not expose a fixed size.
  const lanes = minLanes === maxLanes ? minLanes : 0;
  const widths = [64, 128, 256].filter((n) => n <= maxThreads && (!lanes || n % lanes === 0));
  if (widths.length < 2) throw Error("No compatible split dispatch");
  const target = lanes ? lanes * (layout === "halo" ? 2 : 4) : Number(pilotChoice.split("-")[1]);
  let neighbor = widths.reduce((a, b) => (Math.abs(a - target) <= Math.abs(b - target) ? a : b));
  let stream = count >= 32768 ? widths.at(-1) : widths[0];
  if (neighbor === stream) stream = stream === widths[0] ? widths.at(-1) : widths[0];
  const name = () => layout + "-" + neighbor + "x" + stream;
  if (name() === current) [neighbor, stream] = [stream, neighbor];
  return name();
}
export function synthesize(groups, pilot) {
  if (
    !Array.isArray(pilot) ||
    pilot.length !== 5 ||
    !pilot.every((n) => Number.isFinite(n) && n > 0)
  )
    throw Error("Invalid GPU pilot");
  const best = (predicate) =>
    groups.filter(predicate).sort((a, b) => pilot[groups.indexOf(a)] - pilot[groups.indexOf(b)])[0];
  const layout = layoutOf(best((g) => ["halo", "bucket"].includes(layoutOf(g))));
  let width = best((g) => g === 64 || g === 256);
  if (groups.includes(layout + "-" + width)) width = width === 64 ? 256 : 64;
  return layout + "-" + width;
}
export function validate_report(report, current, legacy = false, programs, eligible = false, code) {
  const order = candidates(current);
  if (!legacy || report.pilotMs) {
    const generated = synthesize(order, report.pilotMs);
    if (report.synthesized !== generated) throw Error("Unexpected synthesized plan");
    order.push(generated);
    if (!legacy || report.workload) {
      const device = devicePlan(report.workload, current, generated);
      if (report.specialized !== device) throw Error("Unexpected device plan");
      order.push(device);
    }
  }
  if (
    programs &&
    (!report.workload ||
      !report.pilotMs ||
      (programs.spatial &&
        (report.index_processor !== indexProcessor(report.winner) ||
          report.simulation_processor !== processor(report.winner))) ||
      !!programs.spatial !== !!report.traversals?.spatial ||
      Object.keys(programs.spatial ?? {}).some(
        (key) => programs.spatial[key] !== report.traversals?.spatial?.[key]
      ) ||
      modelGroups.some(
        (key) => JSON.stringify(report.traversals?.[key]) !== JSON.stringify(programs[key])
      ))
  )
    throw Error("Unverified traversal programs");
  if (
    (eligible || code) &&
    (!report.workload ||
      !report.pilotMs ||
      report.index_processor !== indexProcessor(report.winner) ||
      report.simulation_processor !== processor(report.winner))
  )
    throw Error("Unverified traversal processor");
  order.push(...extraGroups(current, programs, eligible, code));
  if (
    !validPlan(current) ||
    report.steps !== checkpoints.at(-1) ||
    report.results.length !== order.length ||
    report.results.some(
      (row, i) => row.group !== order[i] || (row.rejected && (!i || !isWalk(code, row.group)))
    ) ||
    ((!legacy || report.pilotMs) && !report.results[0]?.ready) ||
    !report.winner ||
    choose(report.results, report.display) !== report.winner
  )
    throw Error("Unverified GPU plan decision");
}
// Independent chains expose memory parallelism. Use scalar names so the
// shader compiler can keep all nine cursors in registers.
function stencil(lanes = Array.from({ length: 9 }, (_, i) => i)) {
  return (
    lanes
      .map((i) => `var h${i}=atomicLoad(&heads[origin+${Math.floor(i / 3)}*pitch+${i % 3}]);`)
      .join("\n") +
    `loop {
    var activeLinks=0u;
    ${lanes
      .map(
        (i) => `{
      let h=h${i};
      let j=select(i,h-1u,h!=0u);
      visits+=u32(h!=0u);
      h${i}=select(0u,links[j],h!=0u);
      activeLinks|=h${i};
      let d=a.xy-src[j].xy;
      let d2=dot2(d,d);
      let better=j!=i && (d2<nearest || (d2==nearest && j<best));
      best=select(best,j,better);
      nearest=select(nearest,d2,better);
    }`
      )
      .join("\n")}
    if visits>512u {atomicStore(&stats[0],1u);return;}
    if activeLinks==0u {break;}
 }`
  );
}
export function specialize(program, group) {
  const { plan } = program;
  if (!plan.radius || !validPlan(group)) throw Error("Invalid particle plan");
  if (mixed(group)) {
    const mask = Number(group.slice(7));
    const eligible =
      plan.passProgram?.slice(1).reduce((m, b, i) => (b.length ? m | (1 << i) : m), 0) ?? 0;
    if ((eligible & mask) !== mask) throw Error("Unsupported CPU passes");
    // Each cut waits for the preceding GPU range. Adjacent host passes
    // share the same snapshot, including writes to the pending heap.
    const cuts = [],
      stages = [];
    let cursor = 0;
    const offsets = [],
      limits = [];
    for (const [i, { start, end, offset, limit }] of plan.passStages.entries()) {
      offsets.push(offset);
      limits.push(limit);
      if (!(mask & (1 << i))) continue;
      stages.push(...plan.stages.slice(cursor, start));
      if (i > 0 && mask & (1 << (i - 1))) cuts.at(-1)[1] |= 1 << i;
      else cuts.push([stages.length, 1 << i]);
      cursor = end;
    }
    stages.push(...plan.stages.slice(cursor));
    return {
      ...program,
      plan: {
        ...plan,
        group,
        stages,
        mixed: { mask, offsets, limits, cuts, code: plan.passProgram },
      },
    };
  }
  if (group === cpu) {
    if (!plan.cpuDisks || (!plan.hostProgram && (!plan.traversals?.spatial || !plan.fuseKick)))
      throw Error("Unsupported CPU simulation");
    if (plan.traversals) checkTraversals(plan.traversals);
    return {
      ...program,
      plan: {
        ...plan,
        group,
        stages: [],
        cpu_simulation: {
          radius: plan.radius,
          restitution: plan.restitution,
          program: plan.hostProgram,
        },
      },
    };
  }
  let shader = plan.shader;
  const model = modelGroups.includes(group);
  const tiled = spatialGroups.includes(group);
  if (tiled && !plan.traversals?.spatial) throw Error("Missing spatial program");
  if (model || tiled) {
    checkTraversals(plan.traversals);
    if (!plan.fuseKick || !shader.includes("// Parallel stencil specialization"))
      throw Error("Incompatible traversal program");
  }
  const layout =
    layoutOf(group) === "bucket" ? 2 : model || tiled || layoutOf(group) === "halo" ? 1 : 0;
  const [neighbor, stream] =
    typeof group === "string" && !tiled
      ? (group.split("-")[1] ?? "128").split("x").map(Number)
      : [tiled ? 128 : group];
  let cell = plan.cellPixels;
  let paddedCells = plan.paddedCells;
  if (layout === 1 && plan.fuseKick && plan.cellPixels % (2 * plan.radius) === 0) {
    const size = 2 * plan.radius;
    cell = size;
    const cols = Math.ceil(plan.width / size),
      rows = Math.ceil(plan.height / size);
    paddedCells = (cols + 2) * (rows + 2);
    const grid = /const CELL=\d+;const COLS=\d+;const ROWS=\d+;/;
    if (!grid.test(shader)) throw Error("Missing spatial grid");
    shader = shader.replace(grid, `const CELL=${size};const COLS=${cols};const ROWS=${rows};`);
  }
  if (layout) {
    const layoutSite = /const LAYOUT\s*=\s*0u;/;
    const fusionSite = /const FUSE\s*=\s*false;/;
    if (!Number.isInteger(plan.paddedCells) || !layoutSite.test(shader) || !fusionSite.test(shader))
      throw Error("Missing spatial layout");
    shader = shader
      .replace(layoutSite, `const LAYOUT=${layout}u;`)
      .replace(fusionSite, `const FUSE=${!!plan.fuseKick};`);
  }
  if (layout === 1 && plan.fuseKick && shader.includes("// Parallel stencil specialization")) {
    const start = shader.indexOf("// Parallel stencil specialization");
    const end = /mate\[i\]\s*=\s*best;/.exec(shader.slice(start))?.index ?? -1;
    if (end < 0) throw Error("Incomplete collision shader");
    const search = model ? plan.traversals[group].map(stencil).join("\n") : stencil();
    shader = shader.slice(0, start) + search + shader.slice(start + end);
  }
  const stages = plan.stages.map(([entry, n]) => {
    if (!kernels.includes(entry)) return [entry, n];
    const width = entry === "neighbors" ? neighbor : (stream ?? neighbor);
    const site = `@workgroup_size(128)\nfn ${entry}(`;
    if (!shader.includes(site)) throw Error("Particle dispatch does not match shader");
    shader = shader.replace(site, `@workgroup_size(${width})\nfn ${entry}(`);
    return [entry, Math.ceil(plan.count / width)];
  });
  if (kernels.some((k) => !stages.some(([name]) => name === k)))
    throw Error("Incomplete particle plan");
  let cpu_index;
  if (tiled) {
    const { tile_width: w, tile_height: h, column_major, prepare_width } = plan.traversals.spatial;
    const pitch = Math.ceil(plan.width / cell) + 2,
      tiles = Math.ceil(pitch / w);
    paddedCells = tiles * w * Math.ceil((Math.ceil(plan.height / cell) + 2) / h) * h;
    const offset = column_major ? `(x%${w})*${h}+y%${h}` : `(y%${h})*${w}+x%${w}`;
    shader =
      `fn tiled_key(key:i32)->i32{
      let x=key%${pitch};let y=key/${pitch};
      return (y/${h}*${tiles}+x/${w})*${w * h}+${offset};
    }
` + shader.replace(/&heads\[(key|origin\+[012]\*pitch\+[012])\]/g, "&heads[tiled_key($1)]");
    if (group !== "tiled") {
      const kick = /velocity\[i\]\s*=\s*kick\(i,\s*src\[i\],\s*vec2i\(0\)\);/.exec(shader)?.[0];
      if (!kick) throw Error("Missing velocity stage");
      shader =
        shader.replace(kick, "") +
        `
      @compute @workgroup_size(${prepare_width})
      fn prepare_velocity(@builtin(global_invocation_id) id:vec3u){
        let i=id.x;if i<N {${kick}}
      }`;
      // Graph acceleration must be complete before the split kick.
      stages.splice(
        stages.findIndex(([name]) => name === "partition_cells"),
        0,
        ["prepare_velocity", Math.ceil(plan.count / prepare_width)]
      );
    }
    if (group === "cpu-index") {
      stages.splice(
        stages.findIndex(([name]) => name === "partition_cells"),
        1
      );
      cpu_index = { ...plan.traversals.spatial, cell };
    }
  }
  return {
    ...program,
    plan: {
      ...plan,
      cpu_index,
      group,
      stages,
      shader,
      cells: layout ? paddedCells * layout : plan.cells,
    },
  };
}

const median = (values) => [...values].sort((a, b) => a - b)[2];
export function choose(results, display) {
  if (
    display &&
    (!Number.isFinite(display.p95) ||
      display.p95 < 0 ||
      !Number.isInteger(display.late) ||
      display.late < 0 ||
      display.late > 60)
  )
    throw Error("Invalid display sample");
  // With a backed-up display require a real improvement in delivery time,
  // even if the candidate has already won on GPU timestamps.
  const pressure = display && (display.late >= 2 || display.p95 > 100);
  const [base, ...others] = results;
  for (const r of results) {
    if (r.rejected) {
      if (
        r === base ||
        !["checkpoint", "frame budget"].includes(r.rejected) ||
        r.rounds.length ||
        r.tails.length ||
        !(r.probeMs > 0 && Number.isFinite(r.probeMs))
      )
        throw Error("Invalid rejected walk");
      continue;
    }
    if (
      r.rounds.length !== 5 ||
      r.tails.length !== 5 ||
      ![...r.rounds, ...r.tails].every((n) => Number.isFinite(n) && n > 0)
    )
      throw Error("GPU timestamp queries unavailable");
    if (base.ready !== undefined || r.ready !== undefined) {
      if (
        !Array.isArray(base.ready) ||
        !Array.isArray(r.ready) ||
        r.ready.length !== 5 ||
        !r.ready.every((n) => Number.isFinite(n) && n > 0)
      )
        throw Error("Invalid frame-ready latency");
      r.readyP95Ms = median(r.ready);
    }
    r.meanMs = median(r.rounds);
    r.p95Ms = median(r.tails);
  }
  return (
    others
      .filter(
        (r) =>
          !r.rejected &&
          r.meanMs <= base.meanMs * 0.95 &&
          r.p95Ms <= base.p95Ms &&
          (!base.ready ||
            r.readyP95Ms <=
              Math.min(1000 / 60, pressure ? base.readyP95Ms * 0.95 : base.readyP95Ms + 0.25)) &&
          r.rounds.filter((v, i) => v < base.rounds[i]).length >= 4
      )
      .sort((a, b) => a.meanMs - b.meanMs)[0]?.group ?? null
  );
}

// The live completion and replay clocks are local to the same JS process.
// A paused panel falls back to independent windows so replay can finish.
export class ReplayBudget {
  start = -Infinity;
  spent = 0;
  jobs = 0;
  predicted = 1;
  deferrals = 0;

  charge(ms) {
    const cost = Number.isFinite(ms) && ms > 0 ? ms : this.predicted;
    this.spent += cost;
    this.jobs++;
    this.predicted = Math.min(4, Math.max(cost, this.predicted * 0.8));
  }

  delay(now, lastLive) {
    const period = 1000 / 60;
    if (now >= this.start + period) {
      this.start = now;
      this.spent = this.jobs = 0;
    }
    let wait = 0;
    if (this.jobs && (this.jobs >= 6 || this.spent + this.predicted >= period / 4))
      wait = this.start + period - now;
    // Protect both the end of this frame and the start of the next.
    const age = now - lastLive;
    if (age >= 0 && age < period * 2) {
      const remaining = period - (age % period);
      if (remaining <= this.predicted + 2) wait = Math.max(wait, remaining + 1);
    }
    if (wait > 0) this.deferrals++;
    return Math.ceil(wait);
  }
}

// Each private device runs exactly the same trajectory. Rotate the first
// device in each round. Exclude setup and verification readback. Transfers
// required by host indexing are charged to that implementation.
export async function benchmark(
  program,
  current,
  create,
  digest,
  cancelled,
  liveClock,
  nativeUpload = false,
  display
) {
  const budget = liveClock ? new ReplayBudget() : null;
  const devices = [],
    results = [];
  let adapter, workload;
  try {
    const groups = candidates(current),
      pilotMs = [];
    async function add(group) {
      if (cancelled?.()) throw Error("GPU comparison cancelled");
      const device = await create(specialize(program, group));
      devices.push(device);
      results.push({ group, rounds: [], tails: [], ready: [] });
    }
    for (const group of groups) await add(group);
    const probe = program.plan.passProgram?.some((b) => b[0]?.[0] === 9);
    let steps = 0;
    for (let round = -1; round < 5; round++) {
      const count = checkpoints[round + 1] - steps;
      for (let j = 0; j < devices.length; j++) {
        const index = (j + round + 1) % devices.length;
        if (results[index].rejected) continue;
        const device = devices[index],
          times = [],
          ready = [];
        for (let i = 0; i < count; i++) {
          if (cancelled?.()) throw Error("GPU comparison cancelled");
          // Give the live queue a scheduling opportunity between private submissions.
          // Scheduling delays are outside the measured work.
          if (budget || (cancelled && i % 4 === 0)) {
            await new Promise((resolve) => setTimeout(resolve, 1));
            if (cancelled?.()) throw Error("GPU comparison cancelled");
            // Recheck after waking. Timers may fire before the requested deadline.
            while (budget) {
              const wait = budget.delay(performance.now(), liveClock());
              if (!wait) break;
              await new Promise((resolve) => setTimeout(resolve, wait));
              if (cancelled?.()) throw Error("GPU comparison cancelled");
            }
          }
          // Time the producer through render completion and the WebGPU
          // readback required for native handoff. Never display trial pixels.
          const submitted = performance.now();
          const bytes = await device.frame(false, null, undefined, true);
          if (nativeUpload) await device.pixels();
          const elapsed = performance.now() - submitted;
          ready.push(Math.max(elapsed, device.profile?.compute + (device.profile?.render ?? 0)));
          const status = ArrayBuffer.isView(bytes)
            ? new Uint32Array(bytes.buffer, bytes.byteOffset, 4)
            : new Uint32Array(bytes, 0, 4);
          if (status[0] || status[2] || status[3])
            throw Error("Replay failed or requires heap expansion");
          device.pool?.discard();
          const sample = device.profile;
          budget?.charge(sample?.compute + (sample?.render ?? 0));
          times.push(sample?.compute);
          if (
            probe &&
            round < 0 &&
            i === 0 &&
            (index === 0 || isWalk(program.plan.passProgram, results[index].group))
          ) {
            if (sample.simdTargets) results[index].simdTargets = sample.simdTargets;
            const verdict = await digest(
              new Uint8Array(await device.checkpoint()),
              program.plan.tick + 1,
              { index, group: results[index].group, ms: sample.compute }
            );
            if (verdict?.rejected) {
              Object.assign(results[index], {
                rejected: verdict.rejected,
                probeMs: sample.compute,
              });
              break;
            }
          }
        }
        checkDevice(devices[0].capabilities, device.capabilities);
        adapter ??= device.adapter;
        if (!adapter || adapter !== device.adapter) throw Error("GPU adapter changed");
        if (round < 0 && j < 5) {
          pilotMs.push(times.slice(1).sort((a, b) => a - b)[1]);
          if (j === 4) {
            const generated = synthesize(groups, pilotMs);
            workload = { ...occupancy(program), ...device.capabilities };
            await add(generated);
            await add(devicePlan(workload, current, generated));
            for (const group of extraGroups(
              current,
              program.plan.traversals,
              program.plan.cpuDisks,
              program.plan.passProgram
            ))
              await add(group);
          }
        }
        if (round >= 0) {
          results[index].rounds.push(times.reduce((a, b) => a + b, 0) / count);
          results[index].ready.push(ready.sort((a, b) => a - b)[18]);
          results[index].tails.push(times.sort((a, b) => a - b)[18]);
        }
      }
      steps += count;
      let reference;
      for (const [index, device] of devices.entries()) {
        if (results[index].rejected) continue;
        const hash = await digest(
          new Uint8Array(await device.checkpoint()),
          program.plan.tick + steps
        );
        reference ??= hash;
        if (!hash || hash !== reference) throw Error("GPU plan changed checkpoint state");
      }
    }
    const winner = choose(results, display);
    return {
      display,
      adapter,
      steps,
      deferrals: budget?.deferrals,
      traversals: program.plan.traversals,
      results,
      pilotMs,
      workload,
      specialized: results[6].group,
      synthesized: results[5].group,
      index_processor:
        program.plan.passProgram || program.plan.cpuDisks || program.plan.traversals?.spatial
          ? indexProcessor(winner ?? current)
          : undefined,
      simulation_processor:
        program.plan.passProgram || program.plan.cpuDisks || program.plan.traversals?.spatial
          ? processor(winner ?? current)
          : undefined,
      winner,
    };
  } finally {
    for (const device of devices) device.close();
  }
}
