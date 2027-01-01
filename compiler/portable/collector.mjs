import { uint } from "./graph.mjs";

export function collect(api, pools, policy) {
  const { n, stage, alloc, nodes } = api;
  const total = pools.size * n,
    marks = alloc(total),
    queue = alloc(total + 1);
  const when = `if (clock.tick+1u)%${uint(policy.interval, 4294967295)}u!=0u{return;}`;
  const edges = [...nodes.values()].filter((x) => x.p.op === "links");
  stage(1, when + `put(${queue}u,0u);`);
  const follow = (p, enqueue) => {
    let code = "";
    for (const field of p.fields.values())
      if (field.ref) {
        const dest = pools.get(field.ref);
        code += `{let h=word(row+${field.offset}u);if h!=0u{${enqueue(dest, "(h-1u)")}}}`;
      }
    for (const e of edges.filter((e) => e.pool === p)) {
      code += `for(var k=0u;k<${e.degree}u;k++){
 let link=word(${e.base}u+2u*(owner*${e.degree}u+k));
 if link!=0u{${enqueue(p, "(link-1u)")}}}`;
    }
    return code;
  };
  const mark = (p, id) => `put(${marks + p.index * n}u+${id},1u);`;
  const add = (p, id) => `let index=${p.index * n}u+${id};
 if atomicExchange(&heap[${marks}u+index],1u)==0u{
 let j=atomicAdd(&heap[${queue}u],1u);put(${queue + 1}u+j,index);}`;
  for (const [name, p] of pools) {
    const root = policy.roots.find((r) => r === name || r.startsWith(name + "."));
    const cond = !root
      ? "false"
      : root === name
        ? "true"
        : `word(row+${p.fields.get(root.slice(name.length + 1)).offset}u)!=0u`;
    stage(
      n,
      when + `let row=${p.row("i")};put(${marks + p.index * n}u+i,u32(row!=0u && ${cond}));`
    );
  }
  const trace = (p, visit) => `let owner=i;let row=${p.row("i")};
 if word(${marks + p.index * n}u+i)!=0u{${follow(p, visit)}}`;
  for (const p of pools.values()) stage(n, when + trace(p, mark));
  for (const p of pools.values()) stage(n, when + trace(p, add));
  const cases = Array.from(
    pools.values(),
    (p) => `case ${p.index}u:{
 let row=${p.row("owner")};${follow(p, add)}}`
  );
  stage(
    1,
    when +
      `for(var j=0u;j<word(${queue}u);j++){
 let index=word(${queue + 1}u+j);let owner=index%N;
 switch index/N{${cases.join("\n")}default:{}}
 }`
  );
  for (const p of pools.values()) {
    const clear = edges
      .filter((e) => e.pool === p)
      .map((e) => `for(var j=0u;j<${2 * e.degree}u;j++){put(${e.base}u+i*${2 * e.degree}u+j,0u);}`)
      .join("");
    stage(n, when + `if word(${marks + p.index * n}u+i)==0u{put(${p.cur}+1u+i,0u);${clear}}`);
    if (!policy.compact) continue;
    stage(1, when + `put(${p.prev},0u);`);
    stage(
      n,
      when +
        `let row=${p.row("i")};if row==0u{return;}
 let slot=atomicAdd(&heap[${p.prev}],1u);
 put(${p.prev}+i+1u,slot+1u);
 for(var j=0u;j<${p.stride}u;j++){put(${p.prev}+N+1u+slot*${p.stride}u+j,word(row+j));}`
    );
    stage(
      n,
      when +
        `if i==0u{put(${p.cur},word(${p.prev}));}
 if word(${p.cur}+1u+i)!=0u{put(${p.cur}+1u+i,word(${p.prev}+1u+i));}
 if i<word(${p.prev}){
 let base=N+1u+i*${p.stride}u;
 for(var j=0u;j<${p.stride}u;j++){put(${p.cur}+base+j,word(${p.prev}+base+j));}}`
    );
  }
}
