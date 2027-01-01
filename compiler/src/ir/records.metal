// The published bank stays read-only until this tick succeeds. Retain
// surviving handles, collect free slots, then allocate from the new list.
device uint *handles=@dst+(@cap+1)*@stride;
@fixups
// Free slots and handles live after the physical rows. Overflow lanes
// request more storage without dereferencing an out-of-range address.
device uint *freeSlots=handles+c.count+1;
device atomic_uint *cursor=reinterpret_cast<device atomic_uint *>(freeSlots+@cap);
if(phase==1){
    if(i>=@cap)return;
    uint vacant=uint(@dst[(i+1)*@stride]==0);
    uint total=simd_sum(vacant),rank=simd_prefix_exclusive_sum(vacant),first=0;
    if(simd_is_first() && total)first=atomic_fetch_add_explicit(cursor,total,memory_order_relaxed);
    first=simd_broadcast_first(first);
    if(vacant)freeSlots[first+rank]=i+1;
    return;
}
uint old=previous[(@cap+1)*@stride+i];
device const uint *row=previous+old*@stride;
float x=src[i].x,y=src[i].y,vx=src[i].z*60,vy=src[i].w*60;
float index=float(i),age=float(row[0]),time=c.time,mass=inertia(i);
@read
bool enabled=!(@delete) && (old!=0 || (@allocate));
uint writes=uint(enabled && ((phase==0)==(old!=0)));
uint total=simd_sum(writes),rank=simd_prefix_exclusive_sum(writes),first=0;
if(simd_is_first() && total){
    atomic_fetch_add_explicit(stats+10,total,memory_order_relaxed);
    if(phase==2)first=atomic_fetch_add_explicit(cursor+1,total,memory_order_relaxed);
}
first=simd_broadcast_first(first);
if(!writes)return;
uint slot=old;
if(phase==2){
    uint holes=atomic_load_explicit(cursor,memory_order_relaxed);
    uint ticket=first+rank;
    if(ticket>=holes){
        atomic_fetch_max_explicit(stats+14+@slot,@cap+ticket-holes+1u,memory_order_relaxed);
        return;
    }
    slot=freeSlots[ticket];
}
handles[i]=slot;
device uint *dest=@dst+slot*@stride;
dest[0]=min(row[0]+1u,16777216u);
@write
