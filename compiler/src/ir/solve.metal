// A nonzero X group count means at least one owner changed. Only the
// first round and final projection are direct. Empty rounds cost no lanes.
if(i>=c.count || atomic_load_explicit(stats+1,memory_order_relaxed))return;
device atomic_uint *args=reinterpret_cast<device atomic_uint *>(@dst+c.count);
device const uint *handles=@pool+@handles;
device uint *row=@pool+handles[i]*@stride;
device uint *dest=reinterpret_cast<device uint *>(args+64)+i*@stride;
uint r=phase/2;
if(phase%2){
    if(handles[i]){ @commit }
    return;
}
float x=src[i].x,y=src[i].y,vx=src[i].z*60,vy=src[i].w*60;
float index=float(i),age=float(row[0]),time=c.time,mass=inertia(i);
@read
if(r==@limit){
    if(i==0 && atomic_load_explicit(args+4*(@limit-1),memory_order_relaxed))
        atomic_fetch_add_explicit(stats+13,1u,memory_order_relaxed);
    float2 value=@result;
    if(!all(isfinite(value))){fault(stats);return;}
    @dst[i]=value;
    return;
}
if(i==0){
    atomic_fetch_add_explicit(stats+12,1u,memory_order_relaxed);
    if(r==0)for(uint j=0;j<@limit;j++){
        atomic_store_explicit(args+4*j+1,1u,memory_order_relaxed);
        atomic_store_explicit(args+4*j+2,1u,memory_order_relaxed);
    }
}
if(!handles[i])return;
for(uint j=0;j<@degree;j++){
    uint offset=2*(i*@degree+j),link=@edges[offset];
    if(!link)continue;
    float w=as_type<float>(@edges[offset+1]);
    device const uint *other=@pool+handles[link-1]*@stride;
    @sums
}
bool changed=false;
@write
if(simd_any(changed) && simd_is_first())
    atomic_store_explicit(args+4*r,(c.count+127)/128,memory_order_relaxed);
