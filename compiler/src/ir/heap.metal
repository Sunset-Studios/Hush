// Layout: null record, slots 1..capacity, owner-to-slot handles, free
// slots, free count and allocation cursor. The pending bank starts clear.
device uint *handles=reinterpret_cast<device uint *>(@dst+1+@capacity);
device uint *available=handles+c.count;
device atomic_uint *counts=reinterpret_cast<device atomic_uint *>(available+@capacity);
if(phase==1){
    // All live owners have retained their slots. Compact remaining slots
    // in SIMD batches, including those released during this tick.
    uint vacant=uint(@dst[i+1].w==0.f);
    uint total=simd_sum(vacant),rank=simd_prefix_exclusive_sum(vacant),first=0;
    if(simd_is_first() && total)first=atomic_fetch_add_explicit(counts,total,memory_order_relaxed);
    first=simd_broadcast_first(first);
    if(vacant)available[first+rank]=i+1;
    return;
}
uint old=reinterpret_cast<device const uint *>(previous+1+@capacity)[i];
float index=float(i),mass=inertia(i),time=c.time;
float x=src[i].x,y=src[i].y,vx=src[i].z*60,vy=src[i].w*60;
float hx=previous[old].x,hy=previous[old].y,age=previous[old].z;
bool enabled=(@live);
uint slot=old;
if(phase==0){
    if(!enabled || !old)return;
}else{
    uint wants=uint(enabled && !old);
    uint total=simd_sum(wants),rank=simd_prefix_exclusive_sum(wants),first=0;
    if(simd_is_first() && total)first=atomic_fetch_add_explicit(counts+1,total,memory_order_relaxed);
    first=simd_broadcast_first(first);
    if(!wants)return;
    if(first+rank>=atomic_load_explicit(counts,memory_order_relaxed)){fault(stats);return;}
    slot=available[first+rank];
}
float2 value=@update;
if(!all(isfinite(value))){fault(stats);return;}
handles[i]=slot;
@dst[slot]=float4(value,min(age+1,16777216.f),1.f);
