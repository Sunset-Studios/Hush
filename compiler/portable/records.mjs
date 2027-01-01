import { collect } from "./collector.mjs";
import { num, particle, uint } from "./graph.mjs";

function type(t) {
  if (!["f32", "i32", "u32", "bool"].includes(t)) throw Error("Bad record type");
  return t;
}
function flatten(fields, prefix = "", out = new Map()) {
  for (const [name, value] of Object.entries(fields)) {
    const key = prefix + name;
    if (typeof value === "string" || typeof value.ref === "string") {
      out.set(key, { offset: out.size + 1, kind: value.ref ? "u32" : type(value), ref: value.ref });
    } else flatten(value, key + ".", out);
  }
  return out;
}
const read = (field, row) => {
  const at = `(${row}+${field.offset}u)`;
  return field.kind === "bool" ? `(word(${at})!=0u)` : `bitcast<${field.kind}>(word(${at}))`;
};
const raw = (t, v) => (t === "bool" ? `u32(${v})` : `bitcast<u32>(${v})`);

function program(api, body, env, name, depth = 0) {
  if (depth > 5) throw Error("Excessive GPU control depth");
  if (Array.isArray(body)) return `${name}=${api.expr(body, env)};\n`;
  if (body.if)
    return `if ${api.expr(body.if, env)}{
 ${program(api, body.then, env, name, depth + 1)}
 }else{${program(api, body.else, env, name, depth + 1)}}\n`;
  const step = "step" + depth;
  const scope = { ...env, acc: name, step: `f32(${step})` };
  return `${name}=${api.expr(body.init, env)};
 for(var ${step}=0u;${step}<${uint(body.limit, 64)}u;${step}++){
 if !(${api.expr(body.while, scope)}){break;}
 ${program(api, body.next, scope, name, depth + 1)}
 }\n`;
}

function environment(pools, pool, slot) {
  const env = { ...particle("i"), age: "f32(word(row))" };
  let header = "";
  const paths = new Map();
  function resolve(path) {
    let prefix = "",
      current = pool,
      row = "row",
      key = "",
      depth = 0;
    for (const part of path.split(".")) {
      key += part;
      const field = current.fields.get(key);
      if (!field) {
        key += ".";
        continue;
      }
      if (!field.ref) return read(field, row);
      prefix += key + ".";
      if (++depth > 8) throw Error("Too many object hops");
      if (!paths.has(prefix)) {
        const index = paths.size;
        const other = pools.get(field.ref);
        const h = other.slot >= slot ? other.prev : other.cur;
        header += `let link${index}=${read(field, row)};
 let hop${index}=select(0u,word(${h}+min(link${index},N)),link${index}!=0u);
 let refrow${index}=select(0u,${h}+N+1u+(hop${index}-1u)*${other.stride}u,hop${index}!=0u);\n`;
        paths.set(prefix, index);
      }
      const index = paths.get(prefix);
      if (path === prefix + "valid") return `(hop${index}!=0u)`;
      if (path === prefix + "id") return `select(0xffffffffu,link${index}-1u,hop${index}!=0u)`;
      current = pools.get(field.ref);
      row = "refrow" + index;
      key = "";
    }
    throw Error("Unknown record field " + path);
  }
  for (const [key, field] of pool.fields) if (!field.ref) env[key] = read(field, "row");
  return { env: { ...env, resolve }, header: () => header };
}

function update(api, pools, pool) {
  const { stage, n, expr } = api;
  const { p, cur, prev, stride, cap } = pool;
  const { env, header } = environment(pools, pool, pool.slot);
  let writes = "";
  for (const [key, field] of pool.fields) {
    const name = "v" + field.offset;
    const body = p.update[key];
    const address = `dst0+${field.offset}u`;
    if (!body) {
      writes += `put(${address},word(row+${field.offset}u));\n`;
      continue;
    }
    writes += `var ${name}:${field.kind};\n` + program(api, body, env, name);
    if (field.ref) {
      writes += `if ${name}!=0xffffffffu && ${name}>=N{fault();return;}
 put(${address},${name}+1u);\n`;
    } else writes += `put(${address},${raw(field.kind, name)});\n`;
  }
  const enabled = `!(${expr(p.delete, env, "false")}) && (old!=0u || (${expr(p.allocate, env, "true")}))`;
  stage(1, `put(${cur},0u);`);
  stage(
    n,
    `let old=word(${prev}+i+1u);
 let row=select(0u,${prev}+N+1u+(old-1u)*${stride}u,old!=0u);
 ${header()}
 put(${cur}+1u+i,0u);
 if !(${enabled}){return;}
 let slot=atomicAdd(&heap[${cur}],1u);
 if slot>=${cap}u{atomicMax(&stats[2],${pool.resource.tag}u+slot+1u);return;}
 put(${cur}+i+1u,slot+1u);
 let dst0=${cur}+N+1u+slot*${stride}u;
 put(dst0,min(word(row)+1u,16777216u));
 ${writes}`
  );
  for (const other of pools.values()) {
    if (other.slot > pool.slot) continue;
    let clear = "";
    for (const field of other.fields.values()) {
      if (!field.ref || Math.max(other.slot, pools.get(field.ref).slot) !== pool.slot) continue;
      const target = pools.get(field.ref);
      clear += `{let at=row+${field.offset}u;let h=word(at);
 if h!=0u && word(${target.cur}+h)==0u{put(at,0u);}}\n`;
    }
    if (clear) stage(n, `let row=${other.row("i")};if row==0u{return;}${clear}`);
  }
}

function links(api, p, pool, r) {
  const { stage, alloc, n, expr } = api;
  const maximum = uint(p.degree, 64),
    resource = api.reserve(p, maximum, p.initial_degree),
    degree = resource.capacity;
  const base = alloc(2 * n * degree);
  Object.assign(resource, { base, records: p.records });
  Object.assign(r, { pool, degree, base });
  const env = {
    ...particle("owner"),
    count: "f32(N)",
    ordinal: "f32(ordinal)",
    target: "(f32(link)-1.0)",
    weight: "w",
    age: "f32(word(row))",
    exists: "(link!=0u)",
  };
  for (const [key, field] of pool.fields) if (!field.ref) env["field_" + key] = read(field, "row");
  const dest = expr(p.target, env);
  stage(
    degree * n,
    `let owner=i/${degree}u;let ordinal=i%${degree}u;
 let row=${pool.row("owner")};let at=${base}u+i*2u;
 if row==0u{put(at,0u);put(at+1u,0u);return;}
 var link=word(at);var w=val(at+1u);
 let demand=checked_index(${expr(p.demand, env, num(maximum))},${maximum + 1}u);
 if demand>${degree}u{atomicMax(&stats[3],${resource.tag}u+demand);return;}
 if ordinal>=demand||(${expr(p.remove, env, "false")}){link=0u;}
 else if select(${expr(p.insert, env, "true")},${expr(p.rewire, env, "false")},link!=0u){
 let next=${p.wrap ? `wrap(${dest})` : `checked_index(${dest},N)`};
 w=${expr(p.weight, env)};link=next+1u;}
 if link!=0u && word(${pool.cur}+link)==0u{link=0u;}
 put(at,link);save(at+1u,select(0.0,w,link!=0u));`
  );
}

function solve(api, pools, p, r) {
  const { alloc, stage, n, nodes, expr } = api;
  const { pool, base, degree } = r.input;
  const { env, header } = environment(pools, pool, Infinity);
  const temp = alloc(n * pool.stride),
    flags = alloc(p.limit + 1);
  if (p.base) {
    const a = nodes.get(p.base).out;
    env.u = `val(${a}u+2u*i)`;
    env.v = `val(${a + 1}u+2u*i)`;
  }
  const output = p.output.map((e) => expr(e, env));
  let sums = "",
    add = "",
    write = "",
    commit = "";
  for (const [key, f] of pool.fields) {
    if (f.kind !== "f32") continue;
    const v = "sum" + f.offset;
    env["sum_" + key] = v;
    sums += `var ${v}=0.0;\n`;
    add += `${v}+=w*${read(f, "other")};\n`;
  }
  env.round = "f32(round_id)";
  for (const [key, body] of Object.entries(p.update)) {
    const f = pool.fields.get(key),
      v = "value" + f.offset;
    if (f.ref) throw Error("Cannot solve references");
    write += `var ${v}:${f.kind};\n` + program(api, body, env, v);
    const change =
      f.kind === "f32" ? `abs(${v}-${env[key]})>${num(p.tolerance)}` : `${v}!=${env[key]}`;
    write += `if ${change}{put(${flags + 1}u+round_id,1u);}
 put(tmp+${f.offset}u,${raw(f.kind, v)});\n`;
    commit += `put(row+${f.offset}u,word(tmp+${f.offset}u));\n`;
  }
  stage(uint(p.limit, 16) + 1, `put(${flags}u+i,u32(i==0u));`);
  const entry = `let row=${pool.row("i")};let tmp=${temp}u+i*${pool.stride}u;`;
  for (let j = 0; j < p.limit; j++) {
    const start = `let round_id=${j}u;if word(${flags + j}u)==0u{return;}${entry}if row==0u{return;}`;
    stage(
      n,
      `${start}${header()}${sums}
 for(var k=0u;k<${degree}u;k++){
 let edge=${base}u+2u*(i*${degree}u+k);let link=word(edge);if link==0u{continue;}
 let w=val(edge+1u);let other=${pool.row("(link-1u)")};${add}}
 ${write}`
    );
    stage(n, start + commit);
  }
  r.out = alloc(2 * n);
  stage(n, `${entry}${header()}write_pair(${r.out}u+2u*i,vec2f(${output}));`);
}

export function records(api, graph) {
  const { alloc, n, emit, funcs } = api;
  const pools = new Map();
  for (const [j, f] of (graph.functions ?? []).entries()) {
    const env = {};
    const params = f.params.map((t, k) => {
      env["arg" + k] = "a" + k;
      return "a" + k + ":" + type(t);
    });
    const name = "gpu_fn" + j;
    emit(
      `fn ${name}(${params})->${type(f.result)}{var result:${f.result};${program(api, f.body, env, "result")}return result;}\n`
    );
    funcs.set(f.name, { name, count: params.length });
  }
  for (const [slot, p] of graph.passes.entries()) {
    if (p.op !== "records") continue;
    const fields = flatten(p.fields),
      stride = fields.size + 1,
      resource = api.reserve(p, uint(p.capacity ?? n, n), p.initial_capacity),
      cap = resource.capacity;
    const size = 1 + n + stride * cap,
      start = alloc(2 * size);
    Object.assign(resource, { start, size, stride, fields: [...fields.values()] });
    const cur = `(${start}u+(clock.tick&1u)*${size}u)`,
      prev = `(${start}u+((clock.tick+1u)&1u)*${size}u)`;
    const row = (i) =>
      `select(0u,${cur}+N+1u+(word(${cur}+1u+${i})-1u)*${stride}u,word(${cur}+1u+${i})!=0u)`;
    pools.set(p.name, {
      p,
      resource,
      fields,
      stride,
      cap,
      slot,
      cur,
      prev,
      row,
      index: pools.size,
    });
  }
  return {
    lower(p, r) {
      if (p.op === "records") update(api, pools, pools.get(p.name));
      else if (p.op === "links") links(api, p, pools.get(p.records), r);
      else if (p.op === "solve") solve(api, pools, p, r);
      else return false;
      return true;
    },
    finish() {
      if (graph.maintenance) collect(api, pools, graph.maintenance);
    },
  };
}
