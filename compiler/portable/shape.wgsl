@compute @workgroup_size(64)
fn unpack_shapes(@builtin(global_invocation_id) id:vec3u) {
    if id.x>=33u {return;}
    let at=6u*(id.x+1u);
    let op=atomicLoad(&heap[at]);
    let x=bitcast<i32>(atomicLoad(&heap[at+1u]));
    let y=bitcast<i32>(atomicLoad(&heap[at+2u]));
    let a=atomicLoad(&heap[at+3u]);
    let b=atomicLoad(&heap[at+4u]);
    let rgb=atomicLoad(&heap[at+5u]);
    dst[id.x*2u]=vec4f(f32(x),f32(y),f32(a),f32(b));
    dst[id.x*2u+1u]=vec4f(f32(rgb>>16u),f32((rgb>>8u)&255u),f32(rgb&255u),f32(op));
}

struct Shape {
    @builtin(position) position:vec4f,
    @location(0) @interpolate(flat) color:vec3f,
    @location(1) @interpolate(flat) disk:vec3f,
}

@vertex fn vertex(@builtin(vertex_index) corner:u32,@location(0) item:vec4f,@location(1) paint:vec4f)->Shape {
    let disk=paint.w==2.0;
    let lo=select(item.xy,item.xy-item.z,disk);
    let hi=select(item.zw,item.xy+item.z+1.0,disk);
    let offset=vec2f(f32(corner&1u),f32(corner>>1u));
    let xy=mix(lo,hi,offset);
    return Shape(vec4f(xy/SIZE*vec2f(2,-2)+vec2f(-1,1),0,1),paint.rgb/255.0,vec3f(item.xy,select(-1.0,item.z,disk)));
}

@fragment fn fragment(shape:Shape)->@location(0) vec4f {
    let d=floor(shape.position.xy)-shape.disk.xy;
    if shape.disk.z>=0.0 && dot(d,d)>shape.disk.z*shape.disk.z {discard;}
    return vec4f(shape.color,1);
}
