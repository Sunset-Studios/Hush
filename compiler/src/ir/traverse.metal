if(atomic_load_explicit(stats+1,memory_order_relaxed))return;
uint id=@order[i],idx=0,work=0,accepted=0,direct=0;
float4 target=src[id];
float x=target.x,y=target.y,vx=gravity_product(target.z,60.f),vy=gravity_product(target.w,60.f),mass=inertia(id),index=float(id);
float2 acc=float2(0);
do{
    if(++work>8192){fault(stats);return;}
    device const uint *node=@top+40+4*idx;
    uint begin=node[0],end=node[1],links=node[2],escape=node[3];
    float4 data=@agg[2*idx];
    float2 d=data.xy-target.xy;
    float dx=d.x,dy=d.y,distance2=gravity_dot(d,d),weight=data.z,scalar=data.w;
    float population=float(end-begin),level=float(links>>28);
    float side=max(c.width,c.height)/float(1u<<(links>>28)),size2=side*side;
    if(@prune){idx=escape;continue;}
    if((i<begin || i>=end) && (@accept)){
        float2 g=aggregate_force(d,weight,@eps,@agg[2*idx+1].xyz);
        float gx=g.x,gy=g.y;
        acc+=float2(@fx,@fy);
        accepted++;
    }else if((links&0x0f000000u)!=0){
        idx=links&0xffffffu;
        continue;
    }else{
        work+=end-begin;
        if(work>8192){fault(stats);return;}
        for(uint j=begin;j<end;j++){
            if(j==i)continue;
            uint other=@order[j];
            float4 p=src[other];
            {
                float x=p.x,y=p.y,vx=gravity_product(p.z,60.f),vy=gravity_product(p.w,60.f),mass=inertia(other),index=float(other);
                weight=@weight;
                scalar=@value;
            }
            d=p.xy-target.xy;
            dx=d.x;dy=d.y;distance2=gravity_dot(d,d);population=1;
            float2 g=attraction(d,weight,@eps);
            float gx=g.x,gy=g.y;
            acc+=float2(@fx,@fy);
            direct++;
        }
    }
    idx=escape;
}while(idx!=0);
if(!all(isfinite(acc))){fault(stats);return;}
@dst[id]=acc;
atomic_fetch_add_explicit(stats+3,accepted,memory_order_relaxed);
atomic_fetch_add_explicit(stats+4,direct,memory_order_relaxed);
