struct Vertex {
    @builtin(position) position:vec4f,
    @location(0) @interpolate(flat) color:vec3f,
}

@vertex fn vertex(@builtin(vertex_index) corner:u32,@location(0) item:vec4f)->Vertex{
    let offset=vec2f(f32(corner&1u),f32(corner>>1u));
    let xy=floor(item.xy)+(offset-select(0.0,0.5,PARTICLES))*DIAMETER;
    let tint=select(item.z,select(0.0,1.0,item.z>=0.0),PARTICLES);
    return Vertex(vec4f(xy/SIZE*vec2f(2,-2)+vec2f(-1,1),0,1),mix(LEFT,RIGHT,tint));
}

@fragment fn fragment(v:Vertex)->@location(0) vec4f {
    return vec4f(v.color,1);
}
