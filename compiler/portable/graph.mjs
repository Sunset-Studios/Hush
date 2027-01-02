import { spatial } from "./spatial.mjs";
import { records } from "./records.mjs";
import { worklist } from "./worklist.mjs";

const ops = new Map(
  Object.entries({ add: "+", sub: "-", mul: "*", lt: "<", gt: ">", eq: "==", and: "&&", or: "||" })
);
export function num(x) {
  if (!Number.isFinite(x)) throw Error("Expected finite number");
  return x + "f";
}
export function uint(x, max = 1000000) {
  if (!Number.isInteger(x) || x < 0 || x > max) throw Error("Invalid GPU extent");
  return x;
}
export const particle = (i) => ({
  id: i,
  index: `f32(${i})`,
  mass: `inertia(${i})`,
  time: "(f32(clock.tick)/60.0)",
  x: `src[${i}].x`,
  y: `src[${i}].y`,
  vx: `(src[${i}].z*60.0)`,
  vy: `(src[${i}].w*60.0)`,
  null: "0xffffffffu",
});

export function graph_plan(plan, graph, sizes) {
  const n = plan.count;
  const nodes = new Map(),
    funcs = new Map();
  let words = 17;
  const alloc = (size) => {
    const base = words;
    words += uint(size, 33554432);
    if (words > 33554432) throw Error("Graph exceeds portable device storage");
    return base;
  };
  let source = `
 // Match the CPU register boundary before a dependent add. In
 // particular, prevent contraction of history + velocity * 60.
 fn pass_round(a:f32)->f32{return bitcast<f32>(min(bitcast<u32>(a),0xff7fffffu));}
 fn pass_product(a:f32,b:f32)->f32{return pass_round(a*b);}
 // Same seed and three rounded Newton steps as tree.metal and both host walks.
 fn gravity_dot(a:vec2f,b:vec2f)->f32{
   return pass_round(pass_product(a.x,b.x)+pass_product(a.y,b.y));
 }
 fn gravity_inv(s:f32)->f32{
   var y=bitcast<f32>(0x5f375a86u-(bitcast<u32>(s)>>1u));
   for(var k=0u;k<3u;k++){
     y=pass_product(y,1.5-pass_product(pass_product(pass_product(0.5,s),y),y));
   }
   return y;
 }
 fn gravity_axis(d:f32,sd:f32,mass:f32,inv2:f32,c:f32)->f32{
   return pass_product(mass,d)+pass_product(inv2,pass_product(c,d)-pass_product(3.0,sd));
 }
 fn word(at:u32)->u32{return atomicLoad(&heap[at]);}
 fn put(at:u32,v:u32){atomicStore(&heap[at],v);}
 fn val(at:u32)->f32{return bitcast<f32>(word(at));}
 fn save(at:u32,v:f32){put(at,bitcast<u32>(v));}
 fn pair(at:u32)->vec2f{return vec2f(val(at),val(at+1u));}
 fn write_pair(at:u32,v:vec2f){save(at,v.x);save(at+1u,v.y);}
 fn fault(){atomicStore(&stats[0],4u);}
 fn checked_index(x:f32,limit:u32)->u32{
    if !(x>=0.0 && x<f32(limit) && x==floor(x)){fault();return 0u;}
    return u32(x);
 }
 fn wrap(x:f32)->u32{let m=i32(N);return u32((i32(x)%m+m)%m);}
 `;
  const stage = (count, body) => {
    const entry = "stage" + plan.stages.length;
    plan.stages.push([entry, Math.ceil(count / 128)]);
    source += `@compute @workgroup_size(128) fn ${entry}(@builtin(global_invocation_id) lane:vec3u){
        let i=lane.x;if i>=${uint(count, 33554432)}u{return;}
        ${body}
    }\n`;
  };
  const expr = (tokens, env = {}, fallback) => {
    if (!tokens?.length && fallback !== undefined) return fallback;
    const stack = [];
    function pop() {
      if (!stack.length) throw Error("Missing graph operand");
      return stack.pop();
    }
    if (tokens.length > 64) throw Error("Graph expression too long");
    for (const t of tokens) {
      if (typeof t === "number") stack.push(num(t));
      else if (typeof t === "boolean") stack.push(String(t));
      else if (t?.u32 !== undefined) stack.push(uint(t.u32, 4294967295) + "u");
      else if (t?.i32 !== undefined) stack.push(`bitcast<i32>(${uint(t.i32 >>> 0, 4294967295)}u)`);
      else if (t?.call) {
        const fn = funcs.get(t.call);
        if (!fn || fn.count > stack.length) throw Error("Invalid GPU call");
        stack.push(`${fn.name}(${stack.splice(stack.length - fn.count).join(",")})`);
      } else if (typeof t === "string" && Object.hasOwn(env, t)) stack.push(env[t]);
      else if (t === "not") stack.push(`(!${pop()})`);
      else if (t === "float") stack.push(`f32(${pop()})`);
      else if (t === "select") {
        const no = pop(),
          yes = pop();
        stack.push(`select(${no},${yes},${pop()})`);
      } else if (ops.has(t)) {
        const b = pop(),
          a = pop();
        stack.push(
          t === "mul" && env.precisePass ? `pass_product(${a},${b})` : `(${a} ${ops.get(t)} ${b})`
        );
      } else if (typeof t === "string" && typeof env.resolve === "function")
        stack.push(env.resolve(t));
      else throw Error("Unknown graph operand " + t);
    }
    if (stack.length !== 1) throw Error("Invalid postfix expression");
    return stack[0];
  };
  function reserve(p, maximum, initial) {
    const capacity = uint(sizes.get(p.name) ?? initial ?? maximum, maximum);
    if (!capacity || capacity < (initial ?? maximum)) throw Error("Invalid physical extent");
    const index = plan.layout.length;
    if (index >= 255) throw Error("Too many persistent resources");
    plan.expandable ||= capacity < maximum;
    const resource = {
      name: p.name,
      op: p.op,
      capacity,
      maximum,
      initial,
      tag: (index + 1) * 16777216,
    };
    plan.layout.push(resource);
    return resource;
  }
  const api = { reserve, plan, n, alloc, stage, nodes, expr, funcs, emit: (s) => (source += s) };
  const typed = records(api, graph);
  let last;
  for (const p of graph.passes) {
    const input = nodes.get(p.input);
    const start = plan.stages.length;
    const result = { p, input };
    if (
      !spatial(api, p, result, graph.spacing) &&
      !typed.lower(p, result) &&
      !worklist(api, p, result)
    )
      throw Error("Unsupported GPU operation " + p.op);
    if (plan.passProgram) {
      plan.passStages ??= [];
      plan.passStages.push({
        start,
        end: plan.stages.length,
        limit: words,
        offset: result.out ?? result.base ?? 0,
      });
    }
    nodes.set(p.name, result);
    last = result;
  }
  typed.finish();
  if (last?.out === undefined) throw Error("Missing graph acceleration");
  plan.extra = words * 4;
  return source + `fn acceleration(i:u32)->vec2f{return pair(${last.out}u+i*2u);}\n`;
}
