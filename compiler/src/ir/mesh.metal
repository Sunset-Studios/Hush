
// Bilinear cloud-in-cell transfer uses identical weights in both directions.
inline uint4 stencil(float2 position, thread float4 &weight) {
    float2 q=position/SPACING;
    uint base=uint(q.y)*COLS+uint(q.x);
    float2 t=fract(q);
    weight=float4(1-t.x,t.x,1-t.x,t.x)*float4(1-t.y,1-t.y,t.y,t.y);
    return base+uint4(0,1,COLS,COLS+1);
}
inline void fault(device atomic_uint *stats) {
    atomic_store_explicit(stats+1,3u,memory_order_relaxed);
}
inline void accumulate(device atomic_int *dst,float2 v,device atomic_uint *stats) {
    if(any(abs(v)>500000.f)){fault(stats);return;}
    int2 term=int2(round(v*4096.f));
    for(uint k=0;k<2;k++){
        int x=term[k];
        int old=atomic_fetch_add_explicit(dst+k,x,memory_order_relaxed);
        if(x>0 ? old>2147483647-x : old<(-2147483647-1)-x) fault(stats);
    }
}
inline void deposit(float2 position,float mass,device atomic_uint *rho,device atomic_uint *stats) {
    float4 weights;
    uint4 nodes=stencil(position,weights);
    uint total=uint(round(mass*256.f));
    uint used=0;
    float prefix=0;
    for(uint k=0;k<4;k++){
        prefix+=weights[k];
        uint next=k==3 ? total : min(total,uint(round(float(total)*prefix)));
        uint amount=next-used;
        used=next;
        if(amount && atomic_fetch_add_explicit(rho+nodes[k],amount,memory_order_relaxed)>0xffffffffu-amount)
            fault(stats);
    }
}
inline float2 gravity(uint i,device const uint *rho,float strength,float softening) {
    float2 here=float2(i%COLS,i/COLS);
    float2 field=float2(0);
    for(uint j=0;j<NODES;j++){
        float2 delta=(float2(j%COLS,j/COLS)-here)*SPACING;
        float inv=rsqrt(dot(delta,delta)+softening*softening);
        field+=delta*(float(rho[j])*inv*inv*inv);
    }
    return field*(strength/256.f);
}
inline float2 interpolate(float2 position,device const float2 *field) {
    float4 weights;
    uint4 nodes=stencil(position,weights);
    float2 result=float2(0);
    for(uint k=0;k<4;k++) result+=weights[k]*field[nodes[k]];
    return result;
}