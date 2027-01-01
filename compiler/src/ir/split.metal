// Level counts and indirect arguments followed by packed nodes (begin, end, links, escape).
// One parent reserves its occupied children together. Escape links thread
// the tree in quadrant order, independent of the order of reservations.
if(atomic_load_explicit(stats+1,memory_order_relaxed))return;
device atomic_uint *pool=@dst+40;
uint start=0;
for(uint d=0;d<phase;d++) start+=atomic_load_explicit(@dst+d,memory_order_relaxed);
uint n=phase==0 ? 1u : atomic_load_explicit(@dst+phase,memory_order_relaxed);
if(i>=n)return;
if(phase==0){
    atomic_store_explicit(@dst,1u,memory_order_relaxed);
    // Empty levels have zero X groups and valid Y/Z dimensions.
    for(uint d=0;d<=@depth;d++){
        atomic_store_explicit(@dst+8+4*d+1,1u,memory_order_relaxed);
        atomic_store_explicit(@dst+8+4*d+2,1u,memory_order_relaxed);
    }
    atomic_store_explicit(@dst+8,1u,memory_order_relaxed);
}
device atomic_uint *node=pool+4*(start+i);
uint begin=phase==0 ? 0u : atomic_load_explicit(node,memory_order_relaxed);
uint end=phase==0 ? c.count : atomic_load_explicit(node+1,memory_order_relaxed);
uint escape=atomic_load_explicit(node+3,memory_order_relaxed);
if(phase==0)atomic_store_explicit(node+1,end,memory_order_relaxed);
if(i==0)atomic_fetch_add_explicit(stats+5,n,memory_order_relaxed);
float population=float(end-begin),level=float(phase);
float side=max(c.width,c.height)/float(1u<<phase),size2=side*side;
uint links=phase<<28;
if(phase<@depth && end-begin>1 && (@split)){
    uint span=1u<<(2*(@depth-phase));
    uint base=morton(src[@order[begin]].xy,c,@depth)&~(span-1u);
    uint cuts[5]={begin,@offsets[base+span/4],@offsets[base+span/2],@offsets[base+3*span/4],end};
    uint children=0;
    for(uint q=0;q<4;q++)children+=uint(cuts[q]<cuts[q+1]);
    uint baseChild=atomic_fetch_add_explicit(@dst+phase+1,children,memory_order_relaxed);
    uint first=start+n+baseChild;
    // Only the reservation crossing a workgroup boundary publishes its size.
    if((baseChild+127)/128 != (baseChild+children+127)/128)
        atomic_fetch_max_explicit(@dst+8+4*(phase+1),(baseChild+children+127)/128,memory_order_relaxed);
    links|=(children<<24)|first;
    uint next=first;
    for(uint q=0;q<4;q++){
        if(cuts[q]==cuts[q+1])continue;
        device atomic_uint *child=pool+4*next;
        atomic_store_explicit(child,cuts[q],memory_order_relaxed);
        atomic_store_explicit(child+1,cuts[q+1],memory_order_relaxed);
        next++;
        atomic_store_explicit(child+3,next==first+children ? escape : next,memory_order_relaxed);
    }
}else if(end-begin>512){fault(stats);return;}
atomic_store_explicit(node+2,links,memory_order_relaxed);
