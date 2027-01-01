struct Clock { tick:u32 }
@group(0) @binding(0) var<uniform> clock:Clock;
@group(0) @binding(1) var<storage,read> src:array<vec4f>;
@group(0) @binding(2) var<storage,read_write> dst:array<vec4f>;
@group(0) @binding(3) var<storage,read_write> heads:array<atomic<u32>>;
@group(0) @binding(4) var<storage,read_write> links:array<u32>;
@group(0) @binding(5) var<storage,read_write> mate:array<u32>;
@group(0) @binding(6) var<storage,read_write> velocity:array<vec2f>;
@group(0) @binding(7) var<storage,read_write> stats:array<atomic<u32>>;
@group(0) @binding(8) var<storage,read_write> heap:array<atomic<u32>>;

fn random(seed:u32)->f32 {
    var h=seed;
    h=(h^(h>>16u))*0x7feb352du;
    h=(h^(h>>15u))*0x846ca68bu;
    return f32((h^(h>>16u))>>8u)/16777216.0;
}
