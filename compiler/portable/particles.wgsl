const LAYOUT = 0u;
const FUSE = false;
fn kick(i: u32, a: vec4f, sum: vec2i) -> vec2f {
    let force = body_force(i,i,a,a) + vec2f(sum) / 4096.0;
    let v = apply_force(a.zw,force,inertia(i),acceleration(i));
    if !all(abs(v) <= vec2f(2048)) {atomicStore(&stats[0],3u);}
    return v;
}

@compute @workgroup_size(128)
fn partition_cells(@builtin(global_invocation_id) id: vec3u) {
    let i = id.x;
    if i >= N {return;}
    let cell = vec2i(src[i].xy) / CELL;
    let pad = i32(LAYOUT != 0u);
    let key = (cell.y + pad) * (COLS + 2 * pad) + cell.x + pad;
    if LAYOUT == 2u {
        let old = atomicExchange(&heads[2 * key],i + 1u);
        if old != 0u {links[old - 1u] = atomicExchange(&heads[2 * key + 1],old);}
    } else {
        links[i] = atomicExchange(&heads[key],i + 1u);
    }
    if FUSE {velocity[i] = kick(i,src[i],vec2i(0));}
}

@compute @workgroup_size(128)
fn neighbors(@builtin(global_invocation_id) id: vec3u) {
    let i = id.x;
    if i >= N {return;}
    let a = src[i];
    let cell = vec2i(a.xy) / CELL;
    var best = N;
    var nearest = 4.0 * R * R;
    var visits = 0u;
    var sum = vec2i(0);
    let pitch = COLS + 2;
    let origin = cell.y * pitch + cell.x;
    // Parallel stencil specialization
    let stride = select(1,2,LAYOUT == 2u);
    var first: array<u32,9>;
    if LAYOUT != 0u {
        for (var k = 0; k < 9; k++) {
            first[k] = atomicLoad(&heads[stride * (origin + k / 3 * pitch + k % 3)]);
        }
    }
    let low = select(max(vec2i(0),cell - 1),vec2i(0),LAYOUT != 0u);
    let high = select(min(vec2i(COLS - 1,ROWS - 1),cell + 1),vec2i(2),LAYOUT != 0u);
    for (var y = low.y; y <= high.y; y++) {
        for (var x = low.x; x <= high.x; x++) {
            var link = 0u;
            if LAYOUT == 0u {link = atomicLoad(&heads[y * COLS + x]);} else {link = first[3 * y + x];}
            var inline_slot = LAYOUT == 2u;
            while link != 0u {
                visits++;
                if visits > 512u {atomicStore(&stats[0],1u);return;}
                let j = link - 1u;
                if inline_slot {
                    link = atomicLoad(&heads[2 * (origin + y * pitch + x) + 1]);
                    inline_slot = false;
                } else {link = links[j];}
                if i == j {continue;}
                let b = src[j];
                let delta = a.xy - b.xy;
                let d2 = dot2(delta,delta);
                if d2 <= f32(CELL * CELL) {
                    let force = pair_force(i,j,a,b);
                    if !all(abs(force) <= vec2f(512)) {atomicStore(&stats[0],2u);return;}
                    sum = sum + vec2i(sign(force) * floor(abs(force * 4096.0) + vec2f(0.5)));
                }
                if d2 < nearest || (d2 == nearest && j < best) {best = j;nearest = d2;}
            }
        }
    }
    mate[i] = best;
    if !FUSE {velocity[i] = kick(i,a,sum);}
}

@compute @workgroup_size(128)
fn collide(@builtin(global_invocation_id) id: vec3u) {
    let i = id.x;
    if i >= N {return;}
    var p = src[i].xy;
    var v = velocity[i];
    let j = mate[i];
    if j < N && mate[j] == i {
        let d = p - src[j].xy;
        let dist = disk_sqrt(dot2(d,d));
        var normal = vec2f(select(1.0,-1.0,i < j),0);
        if dist > 1e-6 {normal = vec2f(disk_div(d.x,dist),disk_div(d.y,dist));}
        let share = mass_share(inertia(i),inertia(j));
        p = p + scale2(normal,share * max(2.0 * R - dist,0.0));
        let approach = dot2(v - velocity[j],normal);
        if approach < 0.0 {
            v = v - scale2(normal,(1.0 + REST) * share * approach);
            if i < j {atomicAdd(&stats[1],1u);}
        }
    }
    p = p + v;
    let hi = SIZE - vec2f(R);
    v = select(v,-v,(p < vec2f(R)) | (p > hi));
    dst[i] = vec4f(clamp(p,vec2f(R),hi),v);
}
