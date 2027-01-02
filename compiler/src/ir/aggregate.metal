if(atomic_load_explicit(stats+1,memory_order_relaxed))return;
uint depth=@depth-phase;
if(i>=@top[depth])return;
uint idx=i;
for(uint d=0;d<depth;d++)idx+=@top[d];
device const uint *node=@top+40+4*idx;
uint links=node[2],children=(links>>24)&15u;
uint first=children!=0 ? links&0xffffffu : node[0];
uint n=children!=0 ? children : node[1]-first;
float2 center=float2(0);
float total=0,scalar=0;
float3 tensor=float3(0);
// Online weighted merge avoids a second pass over each leaf.
for(uint j=0;j<n;j++){
    float weight,item;
    float2 pos;
    float3 localMoment=float3(0);
    if(children!=0){
        float4 a=@dst[2*(first+j)],b=@dst[2*(first+j)+1];
        pos=a.xy;weight=a.z;item=a.w;localMoment=b.xyz;
    }else{
        uint id=@order[first+j];
        float4 p=src[id];
        float x=p.x,y=p.y,vx=gravity_product(p.z,60.f),vy=gravity_product(p.w,60.f),mass=inertia(id),index=float(id);
        weight=@weight;
        item=@value;
        if(!(weight>0) || !isfinite(weight) || !isfinite(item)){fault(stats);return;}
        pos=p.xy;
    }
    scalar=j==0 ? item : @fold;
    float2 delta=pos-center;
    float ratio=weight/(total+weight);
    tensor+=localMoment+moment2(delta,total*ratio);
    center+=delta*ratio;
    total+=weight;
}
if(!isfinite(total)||!isfinite(scalar)||!all(isfinite(tensor))||!all(isfinite(center))){fault(stats);return;}
@dst[2*idx]=float4(center,total,scalar);
@dst[2*idx+1]=float4(tensor,0);
