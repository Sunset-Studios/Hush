import { num, uint, particle } from "./graph.mjs";

function mesh(api, p, out, s) {
  const { n, plan, alloc, stage } = api;
  const cols = Math.ceil(plan.width / s) + 1,
    m = cols * (Math.ceil(plan.height / s) + 1);
  const stencil = `let q=src[i].xy/${num(s)};
 let t=fract(q);let base=u32(q.y)*${cols}u+u32(q.x);
 let keys=base+vec4u(0u,1u,${cols}u,${cols + 1}u);
 let weights=vec4f(1.0-t.x,t.x,1.0-t.x,t.x)*vec4f(1.0-t.y,1.0-t.y,t.y,t.y);`;
  if (p.op === "deposit") {
    out.out = alloc(m);
    out.count = m;
    stage(m, `put(${out.out}u+i,0u);`);
    stage(
      n,
      stencil +
        `
 let total=u32(round(inertia(i)*256.0));var used=0u;var fraction=0.0;
 for(var j=0u;j<4u;j++){
 fraction+=weights[j];
 let end=select(min(total,u32(round(f32(total)*fraction))),total,j==3u);
 atomicAdd(&heap[${out.out}u+keys[j]],end-used);used=end;}`
    );
  } else if (p.op === "gravity") {
    out.out = alloc(m * 2);
    out.count = m;
    stage(
      m,
      `let center=vec2f(f32(i%${cols}u),f32(i/${cols}u));var field=vec2f(0);
 for(var j=0u;j<${m}u;j++){
 let d=(vec2f(f32(j%${cols}u),f32(j/${cols}u))-center)*${num(s)};
 let inv=inverseSqrt(dot(d,d)+${num(p.softening ** 2)});
 field+=d*(f32(word(${out.input.out}u+j))*inv*inv*inv);}
 write_pair(${out.out}u+2u*i,field*${num(p.strength / 256)});`
    );
  } else {
    out.out = alloc(n * 2);
    stage(
      n,
      stencil +
        `var acc=vec2f(0);for(var j=0u;j<4u;j++){
 acc+=weights[j]*pair(${out.input.out}u+keys[j]*2u);}
 write_pair(${out.out}u+2u*i,acc);`
    );
  }
}

function combine(api, p, out) {
  const { stage, alloc, expr } = api;
  const order = out.input.order,
    offset = out.input.offset,
    depth = out.input.depth;
  const leaf = {
    ...particle("id"),
    precisePass: true,
    vx: "pass_product(src[id].z,60.0)",
    vy: "pass_product(src[id].w,60.0)",
  };
  const weight = expr(p.weight, leaf, "inertia(id)");
  const scalar = expr(p.value, leaf, "inertia(id)");
  const fold =
    p.combine === "min" ? "min(sum,item)" : p.combine === "max" ? "max(sum,item)" : "sum+item";
  const base = alloc((8 * (4 ** (depth + 1) - 1)) / 3);
  Object.assign(out, { base, weight, scalar });
  for (let level = depth; level >= 0; level--) {
    const size = 4 ** level,
      start = (size - 1) / 3;
    const load =
      level === depth
        ? `let id=word(${order}u+j);
 let pos=src[id].xy;let w=${weight};let item=${scalar};let moment=vec3f(0);`
        : `let child=${base}u+8u*j;
 let w=val(child+2u);if w==0.0{continue;}
 let item=val(child+3u);let pos=pair(child);let moment=vec3f(pair(child+4u),val(child+6u));`;
    stage(
      size,
      `let node=i+${start}u;
 let dst0=${base}u+8u*node;
 let first=${level === depth ? `word(${offset}u+i)` : "4u*node+1u"};
 let end=${level === depth ? `word(${offset + 1}u+i)` : "first+4u"};
 var center=vec2f(0);var total=0.0;var tensor=vec3f(0);var sum=0.0;
 for(var j=first;j<end;j++){
 ${load}
 if !(w>0.0){fault();return;}
 sum=select(${fold},item,total==0.0);
 let delta=pos-center;let ratio=w/(total+w);
 tensor+=moment+total*ratio*vec3f(delta.x*delta.x,delta.x*delta.y,delta.y*delta.y);
 center+=delta*ratio;total+=w;}
 write_pair(dst0,center);save(dst0+2u,total);save(dst0+3u,sum);
 write_pair(dst0+4u,tensor.xy);save(dst0+6u,tensor.z);`
    );
  }
}

function traverse(api, p, out) {
  const { alloc, stage, n, expr } = api;
  const { depth, order, offset, base, weight, scalar, split } = out.input;
  const env = {
    ...particle("id"),
    dx: "d.x",
    dy: "d.y",
    precisePass: true,
    vx: "pass_product(src[id].z,60.0)",
    vy: "pass_product(src[id].w,60.0)",
    distance2: "gravity_dot(d,d)",
    weight: "weight",
    scalar: "scalar",
    population: "population",
    level: "f32(level)",
    size2: "(side*side)",
    gx: "pass_round(g.x)",
    gy: "pass_round(g.y)",
  };
  const accept =
    p.op === "barnes_hut" ? `side*side<${num(p.theta ** 2)}*dot(d,d)` : expr(p.accept, env);
  const prune = expr(p.prune, env, "false");
  const force = p.force ? `vec2f(${p.force.map((e) => expr(e, env))})` : `g*${num(p.strength)}`;
  out.out = alloc(2 * n);
  // Thread the hierarchy once per traversal. Collision scratch is unused
  // until all graph stages finish, so the cache costs no extra bindings.
  const nodes = (4 ** (depth + 1) - 1) / 3;
  api.plan.tree_nodes = Math.max(api.plan.tree_nodes ?? 0, nodes);
  stage(
    nodes,
    `let level=firstLeadingBit(3u*i+1u)/2u;
 let key=i-((1u<<(level*2u))-1u)/3u;
 let span=1u<<(2u*(${depth}u-level));
 let begin=word(${offset}u+key*span);let end=word(${offset}u+(key+1u)*span);
 let side=max(SIZE.x,SIZE.y)/f32(1u<<level);
 let population=f32(end-begin);
 let ascend=countTrailingZeros(~key)/2u;
 var escape=0u;
 if ascend<level{
   escape=((1u<<((level-ascend)*2u))-1u)/3u+(key>>(2u*ascend))+1u;
 }
 let child=select(0u,4u*i+1u,level<${depth}u && (${split ?? "true"}));
 let k=i*4u;
 mate[k]=begin;mate[k+1u]=end;mate[k+2u]=child|(level<<24u);mate[k+3u]=escape;
 let node=${base}u+8u*i;
 velocity[k]=pair(node);velocity[k+1u]=pair(node+2u);
 velocity[k+2u]=pair(node+4u);velocity[k+3u]=vec2f(val(node+6u),side);`
  );
  // The output stream is scratch until collide. Pack leaves in Morton order
  // once per traversal so near-field visits need a single contiguous read.
  stage(n, `let id=word(${order}u+i);dst[i]=vec4f(src[id].xy,${weight},${scalar});`);
  stage(
    n,
    `let id=word(${order}u+i);let xy=dst[i].xy;
 var cursor=0u;var work=0u;var acc=vec2f(0);
 loop {
    work++;if work>8192u{fault();return;}
    let k=cursor*4u;
    let begin=mate[k];let end=mate[k+1u];let route=mate[k+2u];
    let level=route>>24u;let child=route&0xffffffu;
    let side=velocity[k+3u].y;
    var population=f32(end-begin);var d=velocity[k]-xy;
    var weight=velocity[k+1u].x;var scalar=velocity[k+1u].y;
    if end>begin && !(${prune}){
      if (i<begin||i>=end) && (${accept}){
        let t=vec3f(velocity[k+2u],velocity[k+3u].x);
        let inv=gravity_inv(gravity_dot(d,d)+${num(Math.fround(p.softening) ** 2)});let inv2=pass_product(inv,inv);
        let sd=vec2f(gravity_dot(t.xy,d),gravity_dot(t.yz,d));
        let correction=pass_product(pass_product(7.5,gravity_dot(d,sd)),inv2)-pass_product(1.5,t.x+t.z);
        let g=pass_product(inv,inv2)*vec2f(gravity_axis(d.x,sd.x,weight,inv2,correction),gravity_axis(d.y,sd.y,weight,inv2,correction));
        acc+=${force};
      }else if child!=0u{
        cursor=child;continue;
      }else{
        work+=end-begin;if work>8192u||end-begin>512u{fault();return;}
        for(var j=begin;j<end;j++){
           if i==j{continue;}
           let leaf=dst[j];
           weight=leaf.z;scalar=leaf.w;
           population=1.0;d=leaf.xy-xy;
           let inv=gravity_inv(gravity_dot(d,d)+${num(Math.fround(p.softening) ** 2)});
           let g=d*(pass_product(pass_product(pass_product(weight,inv),inv),inv));
           acc+=${force};
        }
      }
    }
    cursor=mate[k+3u];
    if cursor==0u{break;}
 }
 write_pair(${out.out}u+2u*id,acc);`
  );
}

export function spatial(api, p, out, s) {
  const { n, stage, alloc, expr } = api;
  const a = out.input;
  if (["deposit", "gravity", "sample"].includes(p.op)) {
    mesh(api, p, out, uint(s));
    return true;
  }
  if (p.op === "histogram") {
    const depth = uint(p.depth, 8),
      bins = 4 ** depth,
      base = alloc(2 * bins + n);
    Object.assign(out, { depth, bins, counts: base, out: base, count: bins });
    stage(bins, `put(${base}u+i,0u);put(${base + bins}u+i,0u);`);
    const key = `let cell=min(vec2u(src[i].xy*(${num(2 ** depth)}/max(SIZE.x,SIZE.y))),vec2u(${2 ** depth - 1}u));
 var key=0u;
 for(var k=0u;k<${depth}u;k++){key|=((cell.x>>k)&1u)<<(2u*k);key|=((cell.y>>k)&1u)<<(2u*k+1u);}`;
    out.key = key;
    stage(
      n,
      key +
        `atomicAdd(&heap[${base}u+key],1u);
 put(${base + bins * 2}u+i,atomicExchange(&heap[${base + bins}u+key],i+1u));`
    );
    return true;
  }
  if (
    !["scan", "scatter", "build_tree", "reduce", "aggregate", "traverse", "barnes_hut"].includes(
      p.op
    )
  )
    return false;
  const { depth, bins, counts, key, order, offset } = a;
  Object.assign(out, { depth, bins, counts, key, order, offset, split: a.split });
  if (p.op === "scan") {
    const base = alloc(bins + 1),
      blocks = Math.ceil(bins / 128),
      partial = alloc(blocks);
    out.offset = out.out = base;
    out.count = bins;
    stage(
      blocks,
      `var sum=0u;for(var j=i*128u;j<min(${bins}u,(i+1u)*128u);j++){
 put(${base}u+j,sum);sum+=word(${counts}u+j);}
 put(${partial}u+i,sum);`
    );
    stage(
      1,
      `var sum=0u;for(var j=0u;j<${blocks}u;j++){let v=word(${partial}u+j);put(${partial}u+j,sum);sum+=v;}put(${base + bins}u,sum);`
    );
    stage(bins, `put(${base}u+i,word(${base}u+i)+word(${partial}u+i/128u));`);
  } else if (p.op === "scatter") {
    out.order = out.out = alloc(n);
    stage(
      n,
      key +
        `if word(${counts}u+key)>512u{fault();return;}
 var dst0=word(${offset}u+key);var h=word(${counts + bins}u+key);
 while h!=0u{dst0+=u32(h-1u<i);h=word(${counts + 2 * bins}u+h-1u);}
 put(${out.order}u+dst0,i);`
    );
  } else if (p.op === "build_tree") {
    out.split =
      "end-begin>1u && " +
      expr(p.split, { level: "f32(level)", population: "population", size2: "(side*side)" });
    const slot = api.nodes.size;
    if (api.plan.passProgram?.[slot + 1]?.[0]?.[0] === 7) {
      out.out = alloc((4 ** (depth + 1) - 1) / 3);
      // Materialize topology so either processor can consume it later.
      stage(
        (4 ** (depth + 1) - 1) / 3,
        `
       let level=firstLeadingBit(3u*i+1u)/2u;
       let key=i-((1u<<(level*2u))-1u)/3u;
       let span=1u<<(2u*(${depth}u-level));
       let begin=word(${offset}u+key*span);let end=word(${offset}u+(key+1u)*span);
       let side=max(SIZE.x,SIZE.y)/f32(1u<<level);
       let population=f32(end-begin);
       put(${out.out}u+i,u32(level<${depth}u && (${out.split})));`
      );
      out.split = `word(${out.out}u+i)!=0u`;
    }
  } else if (["reduce", "aggregate"].includes(p.op)) combine(api, p, out);
  else traverse(api, p, out);
  return true;
}
