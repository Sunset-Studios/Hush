
// A membership bit per vertex and round bounds each frontier by count.
// Only the producer of the first ticket of a group increments its X size.
inline void enqueue_vertex(device atomic_uint *args,uint n,uint r,uint id){
    uint bit=1u<<r;
    if(atomic_fetch_or_explicit(args+32+id,bit,memory_order_relaxed)&bit)return;
    uint ticket=atomic_fetch_add_explicit(args+4*r+3,1u,memory_order_relaxed);
    atomic_store_explicit(args+32+n*(1+(r&1))+ticket,id,memory_order_relaxed);
    if(ticket%128==0)atomic_fetch_add_explicit(args+4*r,1u,memory_order_relaxed);
}
