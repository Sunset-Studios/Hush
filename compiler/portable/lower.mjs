// Lower the checked graphics pass to one WGSL module and an ordered dispatch list.
// Only numeric constants and compiler-owned identifiers enter the source.
import { checkTraversals, cpuEligible } from "./tuning.mjs";
import { graph_plan } from "./graph.mjs";
import { readFileSync } from "node:fs";
const shader = (name) => readFileSync(new URL(name, import.meta.url), "utf8");
function check(ok, reason = "Invalid portable graphics IR") {
  if (!ok) throw Error(reason);
}
function integer(x, min, max) {
  check(Number.isSafeInteger(x) && x >= min && x <= max);
  return x;
}
function f(x) {
  check(Number.isFinite(x) && Math.abs(x) <= 1e6);
  return String(x) + "f";
}
function color(c) {
  check(c.length === 3);
  return "vec3f(" + c.map((x) => f(integer(x, 0, 255))).join(",") + ")/255.0";
}

function registers(ops, args, results, strict = false) {
  check(ops.length <= 26);
  const code = [];
  const read = (v) => {
    if (Object.hasOwn(v, "Constant")) return f(v.Constant);
    return args[integer(v.Reg, 0, args.length - 1)];
  };
  for (const [op, x, y] of ops) {
    const a = read(x),
      b = read(y);
    const expressions = new Map([
      ["add", a + "+" + b],
      ["mul", strict ? `product(${a},${b})` : a + "*" + b],
      ["sub", a + "-(" + b + ")"],
      ["min", `min(${a},${b})`],
      ["max", `max(${a},${b})`],
      ["sin", `sin(${a})`],
      ["cos", `cos(${a})`],
      ["fract", `fract(${a})`],
      ["sqrt", `${strict ? "disk_sqrt" : "sqrt"}(max(${a},0.0))`],
    ]);
    check(expressions.has(op), "Unsupported register operation");
    const name = "reg" + args.length;
    code.push(`let ${name}=${expressions.get(op)};`);
    args.push(name);
  }
  return [code.join("\n"), results.map(read)];
}

function forces(d, n) {
  const groups = d.collections ?? [],
    kernels = d.kernels ?? [];
  check(groups.length <= 8 && kernels.length <= 16);
  let end = 0,
    species = "",
    mass = "";
  for (const [i, c] of groups.entries()) {
    let start = end;
    end += integer(c.count, 1, n);
    check(c.mass > 0 && (c.end_mass == null || (c.end_mass > 0 && c.count > 1)));
    species += `if i<${end}u {return ${i}u;}\n`;
    const value =
      c.end_mass == null
        ? f(c.mass)
        : d.host_program
          ? `${f(c.mass)}+product(${f(c.end_mass)}-(${f(c.mass)}),disk_div(f32(i-${start}u),${f(c.count - 1)}))`
          : `mix(${f(c.mass)},${f(c.end_mass)},f32(i-${start}u)/${f(c.count - 1)})`;
    mass += `if i<${end}u {return ${value};}\n`;
  }
  check(end === n || (!end && !kernels.length));
  let code = `fn species(i:u32)->u32{${species}return 0u;}
 fn inertia(i:u32)->f32{${mass}return 1.0;}\n`;
  const condition = (name, index) => {
    if (name === "*") return "true";
    const i = groups.findIndex((c) => c.name === name);
    check(i >= 0);
    return `species(${index})==${i}u`;
  };
  for (const pair of [false, true]) {
    code += `fn ${pair ? "pair_force" : "body_force"}(i:u32,j:u32,a:vec4f,b:vec4f)->vec2f{var sum=vec2f(0);\n`;
    for (const k of kernels.filter((k) => (k.from != null) === pair)) {
      const args = [
        "a.x",
        "a.y",
        "(a.z*60.0)",
        "(a.w*60.0)",
        "inertia(i)",
        "(f32(clock.tick)/60.0)",
        "f32(i)",
      ];
      if (pair)
        args.push(
          "(b.x-a.x)",
          "(b.y-a.y)",
          d.host_program ? "disk_sqrt(dot2(b.xy-a.xy,b.xy-a.xy))" : "length(b.xy-a.xy)",
          "((b.z-a.z)*60.0)",
          "((b.w-a.w)*60.0)",
          "inertia(j)"
        );
      const [body, out] = registers(k.instructions, args, k.force, !!d.host_program);
      check(out.length === 2);
      code += `if ${condition(k.on, "i")} && ${pair ? condition(k.from, "j") : "true"} {
 ${body}
 sum+=vec2f(${out.join(",")});}\n`;
    }
    code += "return sum;}\n";
  }
  return code;
}

function seed(d, width, height, n, radius, restoring) {
  let seed = integer(d.buffers.seed, 0, 4294967295);
  const rand = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0);

  const cols = Math.min(
    Math.floor(width / (2 * radius)),
    Math.max(
      Math.ceil(n / Math.floor(height / (2 * radius))),
      Math.ceil(Math.sqrt((n * width) / height))
    )
  );
  const rows = Math.ceil(n / cols);
  check(rows * 2 * radius <= height);
  const speed = d.buffers.speed_per_second / 60;
  check(speed >= 0 && speed <= radius);
  // Restore supplies every position and velocity. Still validate the seed contract.
  if (restoring) return null;
  const state = new Float32Array(4 * n);
  const fr = Math.fround;
  for (let i = 0; i < n; i++) {
    const theta = fr((fr(rand()) * fr(2 * Math.PI)) / 4294967296);
    state.set(
      [
        fr(((i % cols) + 0.5) * width) / cols,
        fr((Math.floor(i / cols) + 0.5) * height) / rows,
        fr(Math.cos(theta)) * fr(speed),
        fr(Math.sin(theta)) * fr(speed),
      ],
      4 * i
    );
  }
  if (d.collections?.length)
    for (let i = n - 1; i > 0; i--) {
      const j = rand() % (i + 1);
      for (let k = 0; k < 4; k++) {
        const temp = state[i * 4 + k];
        state[i * 4 + k] = state[j * 4 + k];
        state[j * 4 + k] = temp;
      }
    }
  return state;
}

export function lower(pass, sizes = new Map(), restoring = false) {
  const width = integer(pass.target.width, 32, 4096),
    height = integer(pass.target.height, 32, 4096);
  check(pass.target.format === "Bgra8Unorm");
  if (pass.draws.every((draw) => draw.Rows || draw.Rect || draw.Disks)) {
    const clear = pass.clear.map((c) => integer(c, 0, 255) / 255);
    check(clear.length === 3);
    const plan = {
      width,
      height,
      clear,
      count: 66,
      cells: 1,
      extra: 34 * 24,
      stages: [["unpack_shapes", 1]],
      additive: false,
      shapes: true,
      shader:
        "const SIZE=vec2f(" +
        f(width) +
        "," +
        f(height) +
        ");\n" +
        shader("common.wgsl") +
        shader("shape.wgsl"),
    };
    return { plan, initial: new Float32Array(66 * 4) };
  }
  check(pass.draws.length === 1);
  const { Particles: d, Dispatch: map } = pass.draws[0];
  check(!!d !== !!map, "Expected a particle or map dispatch");
  const count = integer((d?.buffers.position_velocity ?? map.output).elements, 1, 250000);
  const plan = {
    width,
    height,
    count,
    clear: pass.clear.map((c) => integer(c, 0, 255) / 255),
    cells: 1,
    extra: 4,
    layout: [],
    expandable: false,
    stages: [],
    additive: false,
  };
  check(plan.clear.length === 3);
  let initial = d ? null : new Float32Array(4 * count);
  let code =
    `const N=${count}u;const SIZE=vec2f(${f(width)},${f(height)});\n` + shader("common.wgsl");
  let colors, diameter;
  if (d) {
    const r = integer(d.collisions.radius, 1, 4),
      logical = integer(d.partition.cell_pixels, 2 * r, 8),
      cell = d.host_program && !(d.kernels ?? []).some((k) => k.from != null) ? 2 * r : logical;
    check(d.collisions.restitution >= 0 && d.collisions.restitution <= 1);
    const cols = Math.ceil(width / cell),
      rows = Math.ceil(height / cell);
    plan.radius = r;
    plan.cells = cols * rows;
    plan.cellPixels = cell;
    plan.paddedCells = (cols + 2) * (rows + 2);
    plan.fuseKick = !(d.kernels ?? []).some((k) => k.from != null);
    if (d.traversals) {
      check(plan.fuseKick && (!d.graph || d.host_program));
      checkTraversals(d.traversals);
      plan.traversals = d.traversals;
    }
    check(plan.cells <= 5000000);
    initial = seed(d, width, height, count, r, restoring);
    colors = d.velocity_colors;
    diameter = 2 * r;
    code +=
      `const R=${f(r)};const CELL=${cell};const COLS=${cols};const ROWS=${rows};
 const REST=${f(d.collisions.restitution)};\n` + forces(d, count);
    if (d.pass_program) plan.passProgram = d.pass_program;
    plan.strictForces = !!d.host_program;
    code += d.graph
      ? graph_plan(plan, d.graph, sizes)
      : "fn acceleration(i:u32)->vec2f{return vec2f(0);}\n";
    if (cpuEligible(d)) {
      plan.cpuDisks = true;
      plan.hostProgram = d.host_program;
      plan.restitution = d.collisions.restitution;
      code += shader("precise.wgsl");
    } else {
      code += `fn dot2(a:vec2f,b:vec2f)->f32{return dot(a,b);}
        fn scale2(a:vec2f,b:f32)->vec2f{return a*b;}
        fn disk_sqrt(a:f32)->f32{return sqrt(a);}
        fn disk_div(a:f32,b:f32)->f32{return a/b;}`;
    }
    code += d.host_program
      ? `fn apply_force(v:vec2f,force:vec2f,m:f32,acc:vec2f)->vec2f{
        let d=product(3600.0,m);
        let kicked=v+vec2f(disk_div(force.x,d),disk_div(force.y,d));
        return kicked+vec2f(disk_div(acc.x,3600.0),disk_div(acc.y,3600.0));
    }
    fn mass_share(a:f32,b:f32)->f32{return disk_div(b,a+b);}`
      : `fn apply_force(v:vec2f,force:vec2f,m:f32,acc:vec2f)->vec2f{return v+force/(3600.0*m)+acc/3600.0;}
    fn mass_share(a:f32,b:f32)->f32{return b/(a+b);}`;
    code += shader("particles.wgsl");
    for (const entry of ["partition_cells", "neighbors", "collide"])
      plan.stages.push([entry, Math.ceil(count / 128)]);
  } else {
    const p = map.points;
    check([32, 64, 128, 256].includes(map.workgroup));
    check(["Additive", "Replace"].includes(p.blend));
    plan.additive = p.blend === "Additive";
    colors = p.colors;
    diameter = integer(p.size, 1, 4);
    const [body, out] = registers(
      map.instructions,
      [
        "f32(i)",
        "(f32(clock.tick)/60.0)",
        ...Array.from({ length: 4 }, (_, j) => `random(i*4u+${j + 1}u)`),
      ],
      [...p.xy, p.tint].map((Reg) => ({ Reg }))
    );
    check(out.length === 3);
    code += `@compute @workgroup_size(${map.workgroup}) fn map_points(@builtin(global_invocation_id) id:vec3u){
 let i=id.x;if i>=N{return;}
 ${body}
 dst[i]=vec4f(${out[0]},${out[1]},clamp(${out[2]},0.0,1.0),f32(i));}\n`;
    plan.stages.push(["map_points", Math.ceil(count / map.workgroup)]);
  }
  code += `const DIAMETER=${f(diameter)};const LEFT=${color(colors[0])};const RIGHT=${color(colors[1])};const PARTICLES=${!!d};\n`;
  plan.shader = code + shader("render.wgsl");
  return { plan, initial };
}
