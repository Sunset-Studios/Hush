
// All phases using this routine dispatch full, zero-padded groups of 128.
template<typename T>
inline T block_scan(T value,uint lane,threadgroup T *partial) {
    partial[lane]=value;
    threadgroup_barrier(mem_flags::mem_threadgroup);
    for(uint stride=1;stride<128;stride*=2){
        T previous=lane>=stride ? partial[lane-stride] : T(0);
        threadgroup_barrier(mem_flags::mem_threadgroup);
        value+=previous;
        partial[lane]=value;
        threadgroup_barrier(mem_flags::mem_threadgroup);
    }
    return value;
}

inline uint spread_key(uint v) {
    v=(v|(v<<4))&0x0f0fu;
    v=(v|(v<<2))&0x3333u;
    return (v|(v<<1))&0x5555u;
}

inline uint morton(float2 p,constant Config &c,uint depth) {
    uint side=1u<<depth;
    uint2 cell=min(uint2(p*(float(side)/max(c.width,c.height))),uint2(side-1));
    return spread_key(cell.x)|(spread_key(cell.y)<<1);
}

// Counts, one-based list heads and next links share one cleared allocation.
inline void histogram(uint i,float2 p,constant Config &c,uint depth,device atomic_uint *bins) {
    uint key=morton(p,c,depth),n=1u<<(2*depth);
    atomic_fetch_add_explicit(bins+key,1u,memory_order_relaxed);
    uint prev=atomic_exchange_explicit(bins+n+key,i+1,memory_order_relaxed);
    atomic_store_explicit(bins+2*n+i,prev,memory_order_relaxed);
}

// Stable rank in a leaf makes replay independent of the atomic insertion order.
inline void scatter_order(uint i,float2 p,constant Config &c,uint depth,device const uint *bins,
                          device const uint *offsets,device uint *order,device atomic_uint *stats) {
    uint key=morton(p,c,depth),n=1u<<(2*depth);
    uint size=bins[key],base=offsets[key];
    if(size>512 || base+size!=(key+1==n?c.count:offsets[key+1])){fault(stats);return;}
    uint dest=base;
    for(uint h=bins[n+key];h;h=bins[2*n+h-1]) dest+=uint(h-1<i);
    if(dest>=c.count){fault(stats);return;}
    order[dest]=i;
}

inline float3 moment2(float2 d,float mass) {
    return mass*float3(d.x*d.x,d.x*d.y,d.y*d.y);
}

// Breadth-first layout. Every quartet reduces to one parent in a later
// encoder. Nodes store center of mass, total mass and particle count.
inline void reduce_nodes(uint i,uint phase,uint leaves,constant Config &c,
                         device const float4 *src,device const uint *bins,
                         device const uint *offsets,device const uint *order,
                         device float4 *nodes,device atomic_uint *stats) {
    uint node=((leaves>>(2*phase))-1)/3+i;
    float4 sum=float4(0);
    if(phase==0) {
        uint size=bins[i],base=offsets[i];
        if(size>512 || base+size>c.count){fault(stats);return;}
        for(uint j=0;j<size;j++){
            uint id=order[base+j];
            float mass=inertia(id);
            sum+=float4(src[id].xy*mass,mass,1);
        }
    } else {
        for(uint j=0;j<4;j++){
            float4 child=nodes[4*node+1+j];
            sum+=float4(child.xy*child.z,child.zw);
        }
    }
    if(sum.z>0) sum.xy/=sum.z;
    if(node==0 && sum.w!=float(c.count)) fault(stats);
    // Parallel-axis theorem, using local displacements to avoid subtracting
    // large world-coordinate squares. Store the symmetric tensor separately.
    uint stride=(4*leaves-1)/3;
    float3 moments=float3(0);
    if(phase==0){
        for(uint j=0;j<bins[i];j++){
            uint id=order[offsets[i]+j];
            moments+=moment2(src[id].xy-sum.xy,inertia(id));
        }
    } else {
        for(uint j=0;j<4;j++){
            uint child=4*node+1+j;
            float4 data=nodes[child];
            moments+=nodes[stride+child].xyz+moment2(data.xy-sum.xy,data.z);
        }
    }
    nodes[node]=sum;
    nodes[stride+node]=float4(moments,0);
}

// Keep f32 products observable before adds on devices that contract MADs.
// Traversal softening keeps the reciprocal-root input positive and normal.
inline float gravity_product(float a,float b) {
    return as_type<float>(min(as_type<uint>(a*b),0xff7fffffu));
}
inline float gravity_dot(float2 a,float2 b) {
    return gravity_product(a.x,b.x)+gravity_product(a.y,b.y);
}
inline float gravity_inv(float s) {
    float y=as_type<float>(0x5f375a86u-(as_type<uint>(s)>>1));
    for(uint k=0;k<3;k++)
        y=gravity_product(y,1.5f-gravity_product(gravity_product(0.5f*s,y),y));
    return y;
}
inline float gravity_axis(float d,float sd,float mass,float inv2,float correction) {
    return gravity_product(mass,d)+gravity_product(inv2,gravity_product(correction,d)-gravity_product(3.f,sd));
}

inline float2 attraction(float2 d,float mass,float eps2) {
    float inv=gravity_inv(gravity_dot(d,d)+eps2);
    return d*(mass*inv*inv*inv);
}

// Second-order expansion of d / (|d|^2 + eps^2)^(3/2) about the center of mass.
inline float2 aggregate_force(float2 d,float mass,float eps2,float3 moments){
    float inv=gravity_inv(gravity_dot(d,d)+eps2),inv2=inv*inv;
    float2 sd=float2(gravity_dot(moments.xy,d),gravity_dot(moments.yz,d));
    float correction=gravity_product(7.5f*gravity_dot(d,sd),inv2)-gravity_product(1.5f,moments.x+moments.z);
    return (inv*inv2)*float2(gravity_axis(d.x,sd.x,mass,inv2,correction),gravity_axis(d.y,sd.y,mass,inv2,correction));
}

// Walk neighboring Morton lanes together. An ancestor of the target always
// opens. Non-accepted leaves evaluate individual sources, excluding self.
inline void tree_force(uint lane,constant Config &c,uint depth,float theta,float strength,
                       float softening,device const float4 *src,device const uint *offsets,
                       device const uint *order,device const float4 *nodes,
                       device float2 *out,device atomic_uint *stats) {
    if(atomic_load_explicit(stats+1,memory_order_relaxed))return;
    uint id=order[lane];
    float2 position=src[id].xy;
    uint own=morton(position,c,depth);
    float size=max(c.width,c.height),eps2=softening*softening;
    float2 acc=float2(0);
    uint key=0,level=0,work=0,accepted=0,direct=0;
    for(;;){
        uint base=((1u<<(2*level))-1)/3;
        float4 node=nodes[base+key];
        if(++work>8192){fault(stats);return;}
        if(node.z>0){
            float2 d=node.xy-position;
            bool contains=(own>>(2*(depth-level)))==key;
            if(!contains && size*size<theta*theta*dot(d,d)){
                uint stride=((4u<<(2*depth))-1)/3;
                acc+=aggregate_force(d,node.z,eps2,nodes[stride+base+key].xyz);
                accepted++;
            } else if(level<depth){
                level++;
                key*=4;
                size*=0.5f;
                continue;
            } else {
                uint begin=offsets[key],end=begin+uint(node.w);
                work+=uint(node.w);
                if(work>8192 || end>c.count){fault(stats);return;}
                for(uint j=begin;j<end;j++){
                    uint other=order[j];
                    if(other==id)continue;
                    acc+=attraction(src[other].xy-position,inertia(other),eps2);
                    direct++;
                }
            }
        }
        while(level && (key&3u)==3u){key>>=2;level--;size*=2;}
        if(level==0)break;
        key++;
    }
    out[id]=strength*acc;
    atomic_fetch_add_explicit(stats+3,accepted,memory_order_relaxed);
    atomic_fetch_add_explicit(stats+4,direct,memory_order_relaxed);
}
