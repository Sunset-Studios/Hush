// Shared heap ABI. Source records include null row zero. The metadata
// buffer carries stride, old/new capacities, owner count, then one
// destination slot per owner. A zero destination drops that owner.
@group(0) @binding(0) var<storage, read> source: array<u32>;
@group(0) @binding(1) var<storage, read> plan: array<u32>;
@group(0) @binding(2) var<storage, read_write> dest: array<u32>;

@compute @workgroup_size(64)
fn relocate(@builtin(global_invocation_id) id: vec3<u32>) {
    let owner = id.x;
    if owner >= plan[3] { return; }
    let stride = plan[0];
    let old = source[(plan[1]+1u)*stride + owner];
    let next = plan[4u+owner];
    if old == 0u || old > plan[1] || next == 0u || next > plan[2] { return; }
    for (var j=0u; j<stride; j++) {
        dest[next*stride+j] = source[old*stride+j];
    }
    dest[(plan[2]+1u)*stride + owner] = next;
}
