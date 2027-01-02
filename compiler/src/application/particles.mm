// Linked into the application, independent of Electron or a particular panel.
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#include <chrono>

static const char *source = R"metal(
#include <metal_stdlib>
using namespace metal;
struct Config { uint count, columns, rows, cell; float width,height,r,e,time; uint probe; };
/* force kernels */
#define FUSE (LAYOUT && !HAS_PAIR)
inline uint hc_tile_key(uint key,uint pitch) {
#if LAYOUT>=5
    uint x=key%pitch,y=key/pitch;
    uint tile=(y/TH)*((pitch+TW-1)/TW)+x/TW;
    return tile*TW*TH+(COL_MAJOR?(x%TW)*TH+y%TH:(y%TH)*TW+x%TW);
#else
    return key;
#endif
}
inline float2 kick(uint i,float4 a,float2 pairSum,constant Config &c,
                   device atomic_uint *stats,device const float2 *acceleration) {
    if(c.probe)return a.zw;
    float2 force=body_force(i,i,a,a,c.time)+pairSum;
    float2 kicked=a.zw+force/(3600.f*inertia(i));
    /* graph kick */
    if (!all(isfinite(kicked)) || any(abs(kicked)>2048.f))
        atomic_store_explicit(stats+1,2,memory_order_relaxed);
    return kicked;
}

kernel void prepare_velocity(uint i [[thread_position_in_grid]],
    constant Config &c [[buffer(0)]], device const float4 *src [[buffer(1)]],
    device atomic_uint *stats [[buffer(5)]],device float2 *velocity [[buffer(7)]],
    device const float2 *acceleration [[buffer(8)]]) {
    velocity[i]=kick(i,src[i],float2(0),c,stats,acceleration);
}

kernel void partition(uint i [[thread_position_in_grid]],
    constant Config &c [[buffer(0)]], device const float4 *src [[buffer(1)]],
    device atomic_uint *heads [[buffer(2)]], device uint *links [[buffer(3)]],
    device atomic_uint *stats [[buffer(5)]],device float2 *velocity [[buffer(7)]],
    device const float2 *acceleration [[buffer(8)]]) {
    uint2 cell=uint2(src[i].xy)/c.cell;
    uint pad=LAYOUT!=0;
    uint key=(cell.y+pad)*(c.columns+2*pad)+cell.x+pad;
#if LAYOUT==2
    // Each eviction is owned by exactly one inserter. The second slot
    // heads a lossless overflow chain, even for more than two occupants.
    uint old=atomic_exchange_explicit(heads+2*key,i+1,memory_order_relaxed);
    if(old)links[old-1]=atomic_exchange_explicit(heads+2*key+1,old,memory_order_relaxed);
#else
    links[i]=atomic_exchange_explicit(heads+hc_tile_key(key,c.columns+2),i+1,memory_order_relaxed);
#endif
#if FUSE && LAYOUT<6
    velocity[i]=kick(i,src[i],float2(0),c,stats,acceleration);
#endif
}

// Lists are complete before this encoder starts. Tie-break on stable ID,
// never on the nondeterministic order of the atomic insertions.
kernel void neighbors(uint i [[thread_position_in_grid]],
    constant Config &c [[buffer(0)]], device const float4 *src [[buffer(1)]],
    device const uint *heads [[buffer(2)]], device const uint *links [[buffer(3)]],
    device uint *mate [[buffer(4)]], device atomic_uint *stats [[buffer(5)]],
    device float2 *velocity [[buffer(7)]],device const float2 *acceleration [[buffer(8)]]) {
    float4 a=src[i];
    int2 cell=int2(a.xy)/int(c.cell);
    uint best=c.count;
    float nearest=4*c.r*c.r;
    uint visits=0, interactions=0;
    int2 sum=int2(0);
#if LAYOUT
    // A zero border removes edge branches. Issue all nine independent
    // head loads before chasing any of the per-cell overflow links.
    uint pitch=c.columns+2, origin=cell.y*pitch+cell.x;
    uint first[9];
    #pragma unroll
    for(uint k=0;k<9;k++)first[k]=heads[hc_tile_key(origin+k/3*pitch+k%3,pitch)*(LAYOUT==2?2:1)];
/* candidate loops */
#if FUSE && (LAYOUT==1 || LAYOUT>=5)
    // Walk the nine chains in parallel. No iteration consumes a link
    // produced by another lane of the stencil.
    uint active;
    do {
        active=0;
        #pragma unroll
        for(uint k=0;k<9;k++){
            /* cursor */
        }
        if(visits>512){atomic_store_explicit(stats+1,1,memory_order_relaxed);return;}
    }while(active);
    mate[i]=best;
    return;
#endif
    for(uint k=0;k<9;k++){
        for(uint link=first[k];link;){
            uint item=link;
#if LAYOUT==2
            link=item==first[k]?heads[2*(origin+k/3*pitch+k%3)+1]:links[item-1];
#else
            link=links[item-1];
#endif
#else
    for(int y=max(0,cell.y-1);y<=min(int(c.rows)-1,cell.y+1);y++)
    for(int x=max(0,cell.x-1);x<=min(int(c.columns)-1,cell.x+1);x++) {
        for(uint link=heads[y*c.columns+x];link;link=links[link-1]) {
            uint item=link;
#endif
            // Fail the whole step on a pathological checkpoint, never silently truncate.
            if (++visits>512) {
                atomic_store_explicit(stats+1,1,memory_order_relaxed);
                mate[i]=c.count;
                return;
            }
            uint j=item-1;
            if (i==j) continue;
            float2 d=a.xy-src[j].xy;
            float d2=dot(d,d);
            if (!c.probe && d2<=float(c.cell*c.cell)) {
                float2 force=pair_force(i,j,a,src[j],c.time);
                if (!all(isfinite(force)) || any(abs(force)>512.f)) {
                    atomic_store_explicit(stats+1,2,memory_order_relaxed);
                    continue;
                }
                // Fixed-point reduction makes the result independent of cell insertion order.
                int2 term=int2(round(force*4096.f));
                sum+=term;
                interactions+=any(term!=0);
            }
            if (d2<nearest || (d2==nearest && j<best)) {best=j;nearest=d2;}
        }
    }
    mate[i]=best;
#if !FUSE
    velocity[i]=kick(i,a,float2(sum)/4096.f,c,stats,acceleration);
    if(interactions) atomic_fetch_add_explicit(stats+2,interactions,memory_order_relaxed);
#endif
}

// Only mutual pairs respond this tick. Both lanes read exactly the same
// old state and each writes just one destination, even in dense clusters.
kernel void collide(uint i [[thread_position_in_grid]],
    constant Config &c [[buffer(0)]], device const float4 *src [[buffer(1)]],
    device const uint *mate [[buffer(4)]], device atomic_uint *stats [[buffer(5)]],
    device float4 *dst [[buffer(6)]], device const float2 *velocity [[buffer(7)]]) {
    float2 p=src[i].xy,v=velocity[i];
    uint j=mate[i];
    if (j<c.count && mate[j]==i) {
        float2 d=p-src[j].xy;
        float dist=length(d);
        float2 normal=dist>1e-6f ? d/dist : float2(i<j?-1.f:1.f,0);
        float mi=c.probe ? (i==0?1.f:3.f) : inertia(i);
        float mj=c.probe ? (j==0?1.f:3.f) : inertia(j);
        float share=mj/(mi+mj);
        p+=normal*(share*max(2*c.r-dist,0.f));
        float approach=dot(v-velocity[j],normal);
        if (approach<0) {
            v-=normal*((1+c.e)*share*approach);
            if (i<j) atomic_fetch_add_explicit(stats,1,memory_order_relaxed);
        }
    }
    p+=v;
    float2 hi=float2(c.width,c.height)-c.r;
    if (p.x<c.r || p.x>hi.x) v.x=-v.x;
    if (p.y<c.r || p.y>hi.y) v.y=-v.y;
    dst[i]=float4(clamp(p,float2(c.r),hi),v);
}
)metal";

struct Config { uint32_t count, columns, rows, cell; float width,height,r,e,time; uint32_t probe; };
struct Indirect { unsigned slotPlusOne, offset; };
struct Stage { unsigned bytes, bindings, phases, threads[33]; Indirect indirect[33]; bool persistent; unsigned initial,maxDegree,initialRows,maxRows,stride; };
static constexpr Stage graph[] = { /* graph schedule */ {0,0,0} };
static constexpr unsigned passes = sizeof(graph)/sizeof(Stage)-1;

struct Simulation {
    id<MTLComputePipelineState> programs[12];
    id<MTLBuffer> scratch[12], saved[12], claims;
    Config config;
    id<MTLCommandQueue> queue;
    id<MTLComputePipelineState> stages[3], prepare;
    unsigned mask=0; bool hostIndex=false;
    id<MTLBuffer> state[2], heads, links, mate, stats, velocity;
    id<MTLBuffer> preview;
    bool requested=false, published=false;
    unsigned group=128,stream=128;
    unsigned current=0;
    // Link widths followed by physical record capacities, indexed by pass.
    uint32_t widths[24]={};
};

static NSUInteger heapBytes(unsigned owners,unsigned rows,unsigned stride){
    return sizeof(uint32_t)*((rows+1)*stride+owners+rows+3);
}

static constexpr unsigned tileWidth=/* tile width */,tileHeight=/* tile height */,columnMajor=/* tile order */,prepareWidth=/* prepare width */;

static bool buildIndex(Simulation *s) {
    const Config &c=s->config;
    auto src=static_cast<const float *>(s->state[s->current].contents);
    auto heads=static_cast<uint32_t *>(s->heads.contents);
    auto links=static_cast<uint32_t *>(s->links.contents);
    const unsigned tiles=(c.columns+1+tileWidth)/tileWidth;
    memset(heads,0,s->heads.length);
    for(unsigned i=0;i<c.count;i++){
        float px=src[4*i],py=src[4*i+1];
        if(!(px>=0 && py>=0 && px<c.width && py<c.height))return false;
        unsigned x=unsigned(px)/c.cell+1,y=unsigned(py)/c.cell+1;
        unsigned tile=y/tileHeight*tiles+x/tileWidth;
        unsigned offset=columnMajor?(x%tileWidth)*tileHeight+y%tileHeight:(y%tileHeight)*tileWidth+x%tileWidth;
        auto &head=heads[tile*tileWidth*tileHeight+offset];
        links[i]=head;
        head=i+1;
    }
    return true;
}

extern "C" Simulation *hc_particles_create(Config c,unsigned layout,unsigned mask) {
    @autoreleasepool {
        id<MTLDevice> dev=MTLCreateSystemDefaultDevice();
        NSError *error=nil;
        MTLCompileOptions *options=[MTLCompileOptions new];
        if(layout>/* maximum layout */)return nullptr;
        const bool pairForces=/* pair flag */;
        // Subdivide each logical cell into equal bins no narrower than
        // the contact diameter. Pair forces need the full logical cutoff.
        const unsigned diameter=unsigned(2*c.r);
        // Match the CPU grid for force and graph candidates, including
        // the control, so they enforce the same neighbor visit limit.
        if(!pairForces && (/* host physics */ || ((layout==1 || layout>=3) && c.cell%diameter==0))){
            c.cell=diameter;
            c.columns=(unsigned(c.width)+diameter-1)/diameter;
            c.rows=(unsigned(c.height)+diameter-1)/diameter;
        }
        options.preprocessorMacros=@{@"LAYOUT":@(layout),@"HAS_PAIR":@(int(pairForces)),@"TW":@(tileWidth),@"TH":@(tileHeight),@"COL_MAJOR":@(columnMajor)};
        options.fastMathEnabled=NO;
        id<MTLLibrary> lib=[dev newLibraryWithSource:[NSString stringWithUTF8String:source] options:options error:&error];
        if (!lib) { NSLog(@"Metal particle kernels: %@",error); return nullptr; }
        Simulation *s=new Simulation();s->mask=mask;
        s->config=c;
        s->queue=[dev newCommandQueue];
        if (passes && !c.probe) {
            s->claims=[dev newBufferWithLength:c.count*4 options:MTLResourceStorageModePrivate];
            if (!s->claims) {delete s;return nullptr;}
            for (unsigned i=0;i<passes;i++) {
                NSString *name=[NSString stringWithFormat:@"graph%u",i];
                auto stage=[dev newComputePipelineStateWithFunction:[lib newFunctionWithName:name] error:&error];
                s->widths[i]=graph[i].initial;
                unsigned bytes=graph[i].initial ? c.count*8*graph[i].initial : graph[i].bytes;
                if(graph[i].stride){
                    s->widths[12+i]=graph[i].initialRows;
                    bytes=heapBytes(c.count,graph[i].initialRows,graph[i].stride);
                }
                if (graph[i].persistent) {
                    // Never mutate the published bank during a candidate step.
                    s->saved[i]=[dev newBufferWithLength:bytes options:MTLResourceStorageModeShared];
                    s->scratch[i]=[dev newBufferWithLength:bytes options:MTLResourceStorageModeShared];
                    if (!s->saved[i]) {delete s;return nullptr;}
                    memset(s->saved[i].contents,0,bytes);
                } else s->scratch[i]=[dev newBufferWithLength:bytes options:(mask?MTLResourceStorageModeShared:MTLResourceStorageModePrivate)];
                if (!stage || stage.maxTotalThreadsPerThreadgroup<128 || !s->scratch[i]) {delete s;return nullptr;}
                s->programs[i]=stage;
            }
        }
        s->hostIndex=layout==7;
        if(layout>=6){
            s->prepare=[dev newComputePipelineStateWithFunction:[lib newFunctionWithName:@"prepare_velocity"] error:&error];
            if(!s->prepare || s->prepare.maxTotalThreadsPerThreadgroup<prepareWidth){delete s;return nullptr;}
        }
        int index=0;
        for (NSString *name in @[@"partition",@"neighbors",@"collide"]) {
            auto stage=[dev newComputePipelineStateWithFunction:[lib newFunctionWithName:name] error:&error];
            if (!stage || stage.maxTotalThreadsPerThreadgroup<128) {delete s;return nullptr;}
            s->stages[index++]=stage;
        }
        for (int i=0;i<2;i++)
            s->state[i]=[dev newBufferWithLength:c.count*16 options:MTLResourceStorageModeShared];
        unsigned border=layout?2:0;
        unsigned cells=(c.rows+border)*(c.columns+border);
        if(layout>=5)cells=((c.rows+1+tileHeight)/tileHeight)*tileHeight*((c.columns+1+tileWidth)/tileWidth)*tileWidth;
        auto storage=s->hostIndex?MTLResourceStorageModeShared:MTLResourceStorageModePrivate;
        s->heads=[dev newBufferWithLength:cells*(layout==2?8:4) options:storage];
        s->links=[dev newBufferWithLength:c.count*4 options:storage];
        s->mate=[dev newBufferWithLength:c.count*4 options:MTLResourceStorageModePrivate];
        s->velocity=[dev newBufferWithLength:c.count*8 options:MTLResourceStorageModePrivate];
        s->stats=[dev newBufferWithLength:104 options:MTLResourceStorageModeShared];
        if (!s->queue || !s->state[0] || !s->state[1] || !s->heads || !s->links || !s->mate || !s->stats || !s->velocity) {
            delete s;
            return nullptr;
        }
        return s;
    }
}
// The live surface has a page-aligned region after the descriptor.
// Only publish the committed bank. A host request leases this mapping
// until the preview command buffer finishes consuming the vertices.
extern "C" bool hc_particle_plan(Simulation *s,unsigned group,unsigned stream,char *label) {
    if(group!=64 && group!=128 && group!=256)return false;
    if(!stream)stream=group;
    if(stream!=64 && stream!=128 && stream!=256)return false;
    for(int i=0;i<3;i++) {
        auto stage=s->stages[i];
        unsigned width=i==1?group:stream;
        if(width>stage.maxTotalThreadsPerThreadgroup || width%stage.threadExecutionWidth)return false;
    }
    s->group=group;
    s->stream=stream;
    if(label)snprintf(label,128,"%s / SIMD %lu / max %lu",s->queue.device.name.UTF8String,
        (unsigned long)s->stages[1].threadExecutionWidth,
        (unsigned long)s->queue.device.maxThreadsPerThreadgroup.width);
    return true;
}
extern "C" void hc_particles_request(Simulation *s) {
    s->requested = s->preview != nil;
}
extern "C" bool hc_particles_publish(Simulation *s,void *pages,size_t length) {
    @autoreleasepool {
        s->requested=false;
        if(s->published && s->preview.contents==pages){
            s->published=false;
            return true;
        }
        if (!s->preview || s->preview.contents!=pages)
            s->preview=[s->queue.device newBufferWithBytesNoCopy:pages length:length
                options:MTLResourceStorageModeShared deallocator:nil];
        if (!s->preview || length<16*s->config.count) return false;
        id<MTLCommandBuffer> command=[s->queue commandBuffer];
        id<MTLBlitCommandEncoder> blit=[command blitCommandEncoder];
        if (!blit) return false;
        [blit copyFromBuffer:s->state[s->current] sourceOffset:0 toBuffer:s->preview
            destinationOffset:0 size:16*s->config.count];
        [blit endEncoding];
        [command commit];
        [command waitUntilCompleted];
        return command.status==MTLCommandBufferStatusCompleted;
    }
}

extern "C" void hc_particles_destroy(Simulation *s) { delete s; }
extern "C" float *hc_particles_next(Simulation *s) {return (float *)s->state[1-s->current].contents;}
extern "C" void hc_particles_swap(Simulation *s) {s->current^=1;s->published=false;s->requested=false;}
extern "C" float *hc_particles_data(Simulation *s) {return (float *)s->state[s->current].contents;}

extern "C" float *hc_particles_heap(Simulation *s,unsigned slot) {
    return (float *)s->saved[slot].contents;
}

extern "C" uint32_t hc_link_width(Simulation *s,unsigned slot) { return s->widths[slot]; }

// Resize only between completed command buffers. Keep both banks valid
// until all allocations succeed and preserve each owner's edge ordinals.
extern "C" bool hc_link_resize(Simulation *s,unsigned slot,unsigned width) {
    if (slot>=passes || !width || width>graph[slot].maxDegree) return false;
    unsigned old=s->widths[slot];
    if (width==old) return true;
    @autoreleasepool {
        auto dev=s->queue.device;
        NSUInteger bytes=s->config.count*width*8;
        auto saved=[dev newBufferWithLength:bytes options:MTLResourceStorageModeShared];
        auto pending=[dev newBufferWithLength:bytes options:MTLResourceStorageModeShared];
        if (!saved || !pending) return false;
        memset(saved.contents,0,bytes);
        auto from=(const uint64_t *)s->saved[slot].contents;
        auto to=(uint64_t *)saved.contents;
        for(unsigned i=0;i<s->config.count;i++)
            memcpy(to+i*width,from+i*old,8*MIN(old,width));
        s->saved[slot]=saved;
        s->scratch[slot]=pending;
        s->widths[slot]=width;
        return true;
    }
}

extern "C" unsigned hc_heap_capacity(Simulation *s,unsigned i){return s->widths[12+i];}

// No command buffer may be in flight. Allocate both banks before replacing
// either. Restore supplies a complete image, growth preserves committed rows.
extern "C" bool hc_heap_resize(Simulation *s,unsigned i,unsigned rows,bool preserve){
    if(i>=passes || !graph[i].stride || rows<graph[i].initialRows || rows>graph[i].maxRows)return false;
    unsigned old=s->widths[12+i],stride=graph[i].stride;
    if(rows==old)return true;
    if(preserve && rows<old)return false;
    auto dev=s->queue.device;
    NSUInteger bytes=heapBytes(s->config.count,rows,stride);
    auto saved=[dev newBufferWithLength:bytes options:MTLResourceStorageModeShared];
    auto pending=[dev newBufferWithLength:bytes options:MTLResourceStorageModeShared];
    if(!saved || !pending)return false;
    memset(saved.contents,0,bytes);
    if(preserve){
        auto from=(const uint32_t *)s->saved[i].contents;
        auto to=(uint32_t *)saved.contents;
        memcpy(to,from,4*(old+1)*stride);
        memcpy(to+(rows+1)*stride,from+(old+1)*stride,4*s->config.count);
    }
    s->saved[i]=saved;
    s->scratch[i]=pending;
    s->widths[12+i]=rows;
    return true;
}

extern "C" bool hc_particles_step(Simulation *s,uint32_t *pairs,float *ms,float time,uint32_t *interactions,uint32_t *tree,bool (*mixed)(const void*,const void**,void**,size_t*,uint32_t*,float,uint32_t)) {
    s->config.time=time;
    uint32_t growths=0,expansions=0;
    // A retry always increases a width, with a hard ceiling in the IR.
    for (;;) @autoreleasepool {
        auto buffer=[s->queue commandBuffer];
        auto clear=[buffer blitCommandEncoder];
        if (!clear) return false;
        uint32_t hostStats[5]={};
        float hostMs=0;
        if (s->hostIndex) {
            auto start=std::chrono::steady_clock::now();
            if(!buildIndex(s)){[clear endEncoding];return false;}
            hostMs=std::chrono::duration<float,std::milli>(std::chrono::steady_clock::now()-start).count();
        } else [clear fillBuffer:s->heads range:NSMakeRange(0,s->heads.length) value:0];
        [clear fillBuffer:s->stats range:NSMakeRange(0,104) value:0];
        if (s->claims) {
            [clear fillBuffer:s->claims range:NSMakeRange(0,s->claims.length) value:0];
            for (unsigned i=0;i<passes;i++)
                if(!(s->mask&(1u<<i)))[clear fillBuffer:s->scratch[i] range:NSMakeRange(0,s->scratch[i].length) value:0];
        }
        [clear endEncoding];
        if (s->claims) for (unsigned i=0;i<passes;i++){
          if(s->mask&(1u<<i)){
            auto start=std::chrono::steady_clock::now();
            const void *prev[12]={};void *dst[12]={};size_t lens[12]={};
            // All prior encoders must complete before shared memory is read.
            // The initial clears never touch a CPU destination.
            if(i){
                [buffer commit];[buffer waitUntilCompleted];
                if(buffer.status!=MTLCommandBufferStatusCompleted || ((uint32_t*)s->stats.contents)[1])return false;
                buffer=[s->queue commandBuffer];if(!buffer)return false;
            }
            unsigned span=1u<<i;
            while(i+1<passes && (s->mask&(1u<<(i+1))))span|=1u<<++i;
            for(unsigned i=0;i<passes;i++){
                if(graph[i].persistent)prev[i]=s->saved[i].contents;
                dst[i]=s->scratch[i].contents;lens[i]=s->scratch[i].length;
            }
            if(!mixed(s->state[s->current].contents,prev,dst,lens,hostStats,time,span))return false;
            hostMs+=std::chrono::duration<float,std::milli>(std::chrono::steady_clock::now()-start).count();
            continue;
          }
        for (unsigned phase=0;phase<graph[i].phases;phase++) {
            auto enc=[buffer computeCommandEncoder];
            if (!enc) return false;
            [enc setComputePipelineState:s->programs[i]];
            if(graph[i].persistent)[enc setBuffer:s->saved[i] offset:0 atIndex:2];
            [enc setBytes:s->widths length:sizeof(s->widths) atIndex:3];
            [enc setBytes:&phase length:sizeof(phase) atIndex:6];
            [enc setBytes:&s->config length:sizeof(Config) atIndex:0];
            [enc setBuffer:s->state[s->current] offset:0 atIndex:1];
            [enc setBuffer:s->stats offset:0 atIndex:5];
            [enc setBuffer:s->claims offset:0 atIndex:7];
            for(unsigned j=0;j<passes;j++)
                if(graph[i].bindings&(1u<<j)) [enc setBuffer:(j>i?s->saved[j]:s->scratch[j]) offset:0 atIndex:8+j];
            const auto args=graph[i].indirect[phase];
            const auto group=MTLSizeMake(128,1,1);
            if (args.slotPlusOne)
                [enc dispatchThreadgroupsWithIndirectBuffer:s->scratch[args.slotPlusOne-1]
                     indirectBufferOffset:args.offset threadsPerThreadgroup:group];
            else
                [enc dispatchThreads:MTLSizeMake(s->widths[i]?s->widths[i]*s->config.count:graph[i].threads[phase],1,1) threadsPerThreadgroup:group];
            [enc endEncoding];
        }
        }
        if(s->prepare){
            auto prep=[buffer computeCommandEncoder];
            if(!prep)return false;
            [prep setComputePipelineState:s->prepare];
            [prep setBytes:&s->config length:sizeof(Config) atIndex:0];
            [prep setBuffer:s->state[s->current] offset:0 atIndex:1];
            [prep setBuffer:s->stats offset:0 atIndex:5];
            [prep setBuffer:s->velocity offset:0 atIndex:7];
            if(s->claims)[prep setBuffer:s->scratch[passes-1] offset:0 atIndex:8];
            [prep dispatchThreads:MTLSizeMake(s->config.count,1,1) threadsPerThreadgroup:MTLSizeMake(prepareWidth,1,1)];
            [prep endEncoding];
        }
        for(int i=s->hostIndex?1:0;i<3;i++) {
            auto enc=[buffer computeCommandEncoder];
            if (!enc) return false;
            [enc setComputePipelineState:s->stages[i]];
            [enc setBytes:&s->config length:sizeof(Config) atIndex:0];
            [enc setBuffer:s->state[s->current] offset:0 atIndex:1];
            if (i!=2) {
                [enc setBuffer:s->heads offset:0 atIndex:2];
                [enc setBuffer:s->links offset:0 atIndex:3];
            }
            if(i!=0)[enc setBuffer:s->mate offset:0 atIndex:4];
            [enc setBuffer:s->stats offset:0 atIndex:5];
            [enc setBuffer:s->velocity offset:0 atIndex:7];
            if (i!=2 && s->claims) [enc setBuffer:s->scratch[passes-1] offset:0 atIndex:8];
            if (i==2) [enc setBuffer:s->state[1-s->current] offset:0 atIndex:6];
            [enc dispatchThreads:MTLSizeMake(s->config.count,1,1) threadsPerThreadgroup:MTLSizeMake(i==1?s->group:s->stream,1,1)];
            [enc endEncoding];
        }
        // An outstanding graphics request leases the mapping. Combine the
        // transfer with its step, including retries, but only acknowledge
        // the mapping after validation and the committed bank swap.
        if(s->requested) {
            id<MTLBlitCommandEncoder> copy=[buffer blitCommandEncoder];
            if(!copy)return false;
            [copy copyFromBuffer:s->state[1-s->current] sourceOffset:0 toBuffer:s->preview
                destinationOffset:0 size:16*s->config.count];
            [copy endEncoding];
        }
        [buffer commit];
        [buffer waitUntilCompleted];
        if (buffer.status!=MTLCommandBufferStatusCompleted) return false;
        auto counts=(uint32_t *)s->stats.contents;
        bool retry=false;
        if(s->claims)for(unsigned i=0;i<passes;i++){
            unsigned needed=counts[14+i];
            if(graph[i].stride && needed){
                unsigned next=MIN(graph[i].maxRows,MAX(2*s->widths[12+i],needed));
                if(next<needed || !hc_heap_resize(s,i,next,true))return false;
                expansions++;
                retry=true;
                continue;
            }
            if(needed<=s->widths[i])continue;
            unsigned next=MIN(graph[i].maxDegree,MAX(2*s->widths[i],needed));
            if(next<needed || !hc_link_resize(s,i,next))return false;
            growths++;
            retry=true;
        }
        if(retry)continue;
        if (counts[1]) return false;
        tree[11]=growths;
        tree[12]=expansions;
        if(s->claims)for(unsigned i=0;i<passes;i++)if(graph[i].persistent){
            auto old=s->saved[i];
            s->saved[i]=s->scratch[i];
            s->scratch[i]=old;
        }
        for(unsigned i=0;i<6;i++)tree[5+i]=counts[8+i];
        *pairs=counts[0];
        *interactions=counts[2];
        tree[5]+=hostStats[3];tree[6]+=hostStats[4];tree[0]=counts[3]+hostStats[1];tree[1]=counts[4]+hostStats[2];tree[2]=counts[5]+hostStats[0];tree[3]=counts[6];tree[4]=counts[7];
        *ms=1000*(buffer.GPUEndTime-buffer.GPUStartTime);
        if(*ms>0)*ms+=hostMs;
        s->current^=1;
        s->published=s->requested;
        s->requested=false;
        return true;
    }
}
