if(atomic_load_explicit(stats+1,memory_order_relaxed))return;
device atomic_uint *args=reinterpret_cast<device atomic_uint *>(@dst+c.count);
device const uint *handles=reinterpret_cast<device const uint *>(@heap+1+@capacity);
uint id=i,r=0;
if(phase==0){
    if(i==0)for(uint j=0;j<@rounds;j++){
        atomic_store_explicit(args+4*j+1,1u,memory_order_relaxed);
        atomic_store_explicit(args+4*j+2,1u,memory_order_relaxed);
    }
}else if(phase<=2*@rounds){
    r=(phase-1)/2;
    uint jobs=atomic_load_explicit(args+4*r+3,memory_order_relaxed);
    if(i>=jobs)return;
    id=atomic_load_explicit(args+32+c.count*(1+(r&1))+i,memory_order_relaxed);
    if((phase&1)==0){
        @heap[handles[id]].xy=@dst[id];
        return;
    }
    if(i==0){
        atomic_fetch_add_explicit(stats+8,jobs,memory_order_relaxed);
        atomic_fetch_add_explicit(stats+9,1u,memory_order_relaxed);
    }
}
float index=float(id),mass=inertia(id),time=c.time;
float x=src[id].x,y=src[id].y,vx=as_type<float>(min(as_type<uint>(src[id].z*60),0xff7fffffu)),vy=as_type<float>(min(as_type<uint>(src[id].w*60),0xff7fffffu));
float hx=@heap[handles[id]].x,hy=@heap[handles[id]].y,age=@heap[handles[id]].z;
uint start=@edges[4+2*id],length=@edges[5+2*id];
float degree=float(length);
@extra
if(phase==0){
    if(age>0 && (@seed))enqueue_vertex(args,c.count,0,id);
    return;
}
if(phase>2*@rounds){
    float2 value=@output;
    if(!all(isfinite(value))){fault(stats);return;}
    @dst[id]=value;
    return;
}
device const uint *list=@edges+4+2*c.count+4*start;
float sx=0,sy=0,weights=0,round=float(r);
for(uint j=0;j<length;j++){
    uint other=list[4*j+2];
    float w=as_type<float>(list[4*j+3]);
    float4 node=@heap[handles[other]];
    if(node.z>0){
        sx+=as_type<float>(min(as_type<uint>(node.x*w),0xff7fffffu));
        sy+=as_type<float>(min(as_type<uint>(node.y*w),0xff7fffffu));
        weights+=w;
    }
}
float2 value=@update;
if(!all(isfinite(value))){fault(stats);return;}
@dst[id]=value;
float nx=value.x,ny=value.y;
if(r+1<@rounds && (@keep)){
    if(@self)enqueue_vertex(args,c.count,r+1,id);
    if(@neighbors)for(uint j=0;j<length;j++){
        uint other=list[4*j+2];
        if(@heap[handles[other]].z>0)enqueue_vertex(args,c.count,r+1,other);
    }
}
