// Header = indirect group counts (XYZ), bump cursor. Directory = one
// (start, length) per owner. All storage is cleared at the tick boundary.
if(phase==1){
    uint used=atomic_load_explicit(@dst+3,memory_order_relaxed);
    if(used>@capacity || atomic_load_explicit(stats+1,memory_order_relaxed))used=0;
    atomic_store_explicit(@dst,(used+127)/128,memory_order_relaxed);
    atomic_store_explicit(@dst+1,1u,memory_order_relaxed);
    atomic_store_explicit(@dst+2,1u,memory_order_relaxed);
    atomic_fetch_add_explicit(stats+6,used,memory_order_relaxed);
    return;
}
float x=src[i].x,y=src[i].y,vx=src[i].z*60,vy=src[i].w*60;
float index=float(i),mass=inertia(i),time=c.time;
@source
float requested=(@filter) ? (@length) : 0.f;
if(!(requested>=0 && requested<=64 && floor(requested)==requested)){
    fault(stats);
    requested=0;
}
// One atomic reservation per SIMD group. Each lane owns a disjoint slice.
uint n=uint(requested),total=simd_sum(n),prefix=simd_prefix_exclusive_sum(n);
uint base=0;
if(simd_is_first() && total)base=atomic_fetch_add_explicit(@dst+3,total,memory_order_relaxed);
base=simd_broadcast_first(base)+prefix;
if(!n)return;
if(base+n>@capacity){fault(stats);return;}
atomic_store_explicit(@dst+4+2*i,base,memory_order_relaxed);
atomic_store_explicit(@dst+5+2*i,n,memory_order_relaxed);
for(uint j=0;j<n;j++){
    float ordinal=float(j);
    device atomic_uint *record=@dst+4+2*c.count+(base+j)*@stride;
    atomic_store_explicit(record,i,memory_order_relaxed);
    atomic_store_explicit(record+1,j,memory_order_relaxed);
    @stores
}
