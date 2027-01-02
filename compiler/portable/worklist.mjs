import { particle, num, uint } from "./graph.mjs";
function arena({ stage, n, alloc, nodes, expr }, p, r) {
  const edges = p.op === "edges";
  const fields = edges ? { to: p.target, weight: p.weight } : p.fields;
  const names = Object.keys(fields).sort(),
    stride = 2 + names.length;
  const capacity = uint(p.capacity),
    cursor = alloc(1),
    base = alloc(2 * n),
    items = alloc(stride * capacity);
  Object.assign(r, { capacity, cursor, base, items, names, stride });
  stage(1, `put(${cursor}u,0u);`);
  const env = { ...particle("i"), count: "f32(N)", ordinal: "f32(j)" };
  if (p.input) {
    const a = nodes.get(p.input).out;
    env.u = `val(${a}u+i*2u)`;
    env.v = `val(${a + 1}u+i*2u)`;
  }
  const writes = names
    .map((name, k) => {
      const v = expr(fields[name], env);
      if (edges && k === 0)
        return `put(row+2u,${p.wrap ? `wrap(${v})` : `checked_index(${v},N)`});`;
      return `save(row+${k + 2}u,${v});`;
    })
    .join("\n");
  stage(
    n,
    `let request=select(0.0,${expr(edges ? p.degree : p.length, env, "1.0")},${expr(p.filter, env, "true")});
 let len=checked_index(request,65u);
 let first=atomicAdd(&heap[${cursor}u],len);
 if first+len>${capacity}u{fault();return;}
 put(${base}u+2u*i,first);put(${base + 1}u+2u*i,len);
 for(var j=0u;j<len;j++){
 let row=${items}u+(first+j)*${stride}u;
 put(row,i);put(row+1u,j);${writes}
 }`
  );
}

function kernel({ n, stage, nodes, alloc, plan }, p, r) {
  const dispatch = p.op === "dispatch" ? r.input : null;
  const claims = alloc(n);
  r.out = alloc(2 * n);
  stage(n, `put(${claims}u+i,0u);write_pair(${r.out}u+2u*i,vec2f(0));`);
  const { index, x, y, vx, vy, mass, time } = particle("owner");
  const registers = new Map(Object.entries({ index, x, y, vx, vy, mass, time }));
  if (plan.passProgram) {
    registers.set("vx", "pass_product(src[owner].z,60.0)");
    registers.set("vy", "pass_product(src[owner].w,60.0)");
  }
  let code = dispatch
    ? `if i>=word(${dispatch.cursor}u){return;}
 let row=${dispatch.items}u+i*${dispatch.stride}u;
 let owner=word(row);`
    : "let owner=i;";
  if (dispatch) {
    registers.set("ordinal", "f32(word(row+1u))");
    dispatch.names.forEach((key, k) => registers.set(key, `val(row+${k + 2}u)`));
  }
  const read = (v) => registers.get(v) ?? num(v);
  function bind(key, value) {
    const name = "r" + registers.size;
    code += `let ${name}=${value};\n`;
    registers.set(key, name);
  }
  for (const step of p.steps) {
    const [[op, [x, y, a, b, c]]] = Object.entries(step);
    if (["add", "mul", "sub"].includes(op)) {
      bind(
        x,
        op === "mul" && (plan.strictForces || plan.passProgram)
          ? `pass_product(${read(y)},${read(a)})`
          : `${read(y)} ${{ add: "+", mul: "*", sub: "-" }[op]} (${read(a)})`
      );
    } else if (op === "load") {
      const s = nodes.get(a),
        i = `checked_index(${read(b)},${s?.count ?? n}u)`;
      let v;
      if (a === "positions") v = `src[${i}].xy`;
      else if (a === "velocities") v = `(src[${i}].zw*60.0)`;
      else if (["histogram", "scan", "scatter", "deposit"].includes(s.p.op))
        v = `vec2f(f32(word(${s.out}u+${i}))/${s.p.op === "deposit" ? "256.0" : "1.0"},0)`;
      else if (s.p.op === "reduce") v = `pair(${s.base}u+8u*${i})`;
      else if (s.atomic) v = `(vec2f(bitcast<vec2i>(pair(${s.out}u+2u*${i})))/4096.0)`;
      else v = `pair(${s.out}u+2u*${i})`;
      bind(x, v + ".x");
      bind(y, v + ".y");
    } else if (op === "length" || op === "get") {
      const s = nodes.get(y),
        at = `${s.base}u+2u*checked_index(${read(op === "get" ? b : a)},N)`,
        len = `word(${at}+1u)`;
      if (op === "length") bind(x, `f32(${len})`);
      else
        bind(
          x,
          `val(${s.items + 2 + s.names.indexOf(a)}u+(word(${at})+checked_index(${read(c)},${len}))*${s.stride}u)`
        );
    } else if (["store", "atomic_add"].includes(op)) {
      const addr = `checked_index(${read(x)},N)`;
      code += `{let pos=${addr};let value=vec2f(${read(y)},${read(a)});let at=${r.out}u+2u*pos;`;
      if (op === "store")
        code += `if atomicExchange(&heap[${claims}u+pos],1u)!=0u{fault();return;}write_pair(at,value);`;
      else {
        r.atomic = true;
        code += `if any(abs(value)>vec2f(500000)){fault();return;}
 let term=bitcast<vec2u>(vec2i(round(value*4096.0)));
 atomicAdd(&heap[at],term.x);atomicAdd(&heap[at+1u],term.y);`;
      }
      code += "}";
    } else throw Error("Unknown scatter instruction");
  }
  stage(dispatch?.capacity ?? n, code);
  if (r.atomic)
    stage(n, `let at=${r.out}u+2u*i;write_pair(at,vec2f(bitcast<vec2i>(pair(at)))/4096.0);`);
  r.atomic = false;
}

export function worklist(api, p, r) {
  const { n, stage, alloc, expr, nodes } = api;
  if (["arena", "edges"].includes(p.op)) arena(api, p, r);
  else if (["kernel", "dispatch"].includes(p.op)) kernel(api, p, r);
  else if (p.op === "heap") {
    const base = (r.base = alloc(3 * n)),
      cnt = alloc(1);
    api.plan.layout.push({ name: p.name, op: p.op, base, capacity: p.capacity ?? n });
    stage(1, `put(${cnt}u,0u);`);
    const env = { ...particle("i"), age: "age", hx: "old.x", hy: "old.y" };
    if (api.plan.passProgram) {
      env.precisePass = true;
      env.vx = "pass_product(src[i].z,60.0)";
      env.vy = "pass_product(src[i].w,60.0)";
    }
    stage(
      n,
      `let at=${base}u+3u*i;let old=pair(at);let age=val(at+2u);
 if ${expr(p.live, env, "true")}{
 if atomicAdd(&heap[${cnt}u],1u)>=${uint(p.capacity ?? n)}u{fault();return;}
 write_pair(at,vec2f(${p.update.map((e) => expr(e, env))}));save(at+2u,min(age+1.0,16777216.0));
 }else{write_pair(at,vec2f(0));put(at+2u,0u);}`
    );
  } else if (p.op === "iterate") {
    const h = nodes.get(p.heap).base,
      e = r.input,
      q = alloc(2 * n),
      out = (r.out = alloc(2 * n));
    const env = {
      ...particle("i"),
      hx: "old.x",
      hy: "old.y",
      age: "age",
      precisePass: true,
      vx: "pass_product(src[i].z,60.0)",
      vy: "pass_product(src[i].w,60.0)",
      degree: "f32(len)",
      sx: "sum.x",
      sy: "sum.y",
      weights: "weights",
      nx: "next.x",
      ny: "next.y",
    };
    if (p.base) {
      const a = nodes.get(p.base).out;
      env.u = `val(${a}u+i*2u)`;
      env.v = `val(${a + 1}u+i*2u)`;
    }
    const load = `let at=${h}u+3u*i;let old=pair(at);let age=val(at+2u);
 let first=word(${e.base}u+2u*i);let len=word(${e.base + 1}u+2u*i);`;
    const loop = (body) => `for(var j=0u;j<len;j++){
 let edge=${e.items}u+4u*(first+j);let other=word(edge+2u);
 if val(${h + 2}u+3u*other)>0.0 {${body}}}`;
    stage(n, load + `put(${q}u+i,u32(age>0.0 && (${expr(p.seed, env)})));put(${q + n}u+i,0u);`);
    for (let k = 0; k < uint(p.rounds, 8); k++) {
      const current = q + n * (k % 2),
        dest = q + n * ((k + 1) % 2);
      env.round = num(k);
      stage(
        n,
        load +
          `if word(${current}u+i)==0u{return;}
 var sum=vec2f(0);var weights=0.0;
 ${loop(`let w=val(edge+3u);let otherValue=pair(${h}u+3u*other);sum+=vec2f(pass_product(otherValue.x,w),pass_product(otherValue.y,w));weights+=w;`)}
 let next=vec2f(${p.update.map((t) => expr(t, env))});write_pair(${out}u+2u*i,next);
 if ${expr(p.keep, env, "true")}{
 ${p.enqueue === "neighbors" ? "" : `put(${dest}u+i,1u);`}
 ${p.enqueue === "self_only" ? "" : loop(`put(${dest}u+other,1u);`)}
 }`
      );
      stage(
        n,
        `if word(${current}u+i)!=0u{write_pair(${h}u+3u*i,pair(${out}u+2u*i));put(${current}u+i,0u);}`
      );
    }
    stage(n, load + `write_pair(${out}u+2u*i,vec2f(${p.output.map((t) => expr(t, env))}));`);
  } else return false;
  return true;
}
