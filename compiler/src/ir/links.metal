// Zero denotes a vacant edge. A stored endpoint is an owner ID plus one,
// never an allocator slot. Unmodified edges retain both endpoint and weight.
if(atomic_load_explicit(stats+1,memory_order_relaxed))return;
uint width=widths[@slot];
uint owner=i/width;
device const uint *handles=@pool+@handles;
uint link=previous[2*i];
float weight=as_type<float>(previous[2*i+1]);
float target=float(link)-1,ordinal=float(i%width),count=float(c.count);
device const uint *row=@pool+handles[owner]*@stride;
float age=float(row[0]),index=float(owner),time=c.time;
float x=src[owner].x,y=src[owner].y,vx=src[owner].z*60,vy=src[owner].w*60;
float needed=handles[owner]?(@demand):0.f;
if(!(needed>=0 && needed<=float(@degree) && floor(needed)==needed)){fault(stats);return;}
if(ordinal==0 && needed>float(width))
    atomic_fetch_max_explicit(stats+14+@slot,uint(needed),memory_order_relaxed);
if(ordinal>=needed || (@remove)){
    link=0;
}else if(link ? (@rewire) : (@insert)){
    float dest=@target;
    float value=@weight;
    if(!(abs(dest)<=16777216.f && floor(dest)==dest && isfinite(value))){fault(stats);return;}
    @wrap
    if(!(dest>=0 && dest<count)){fault(stats);return;}
    link=uint(dest)+1;
    weight=value;
}
if(link && !handles[link-1])link=0;
uint live=simd_sum(uint(link!=0));
if(simd_is_first() && live)atomic_fetch_add_explicit(stats+11,live,memory_order_relaxed);
if(link){
    @dst[2*i]=link;
    @dst[2*i+1]=as_type<uint>(weight);
}
