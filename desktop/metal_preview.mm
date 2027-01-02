// The main process owns both Metal and the IOSurfaceRefs Electron imports.
// Workers supply bounded little-endian draw records, never pointers or shaders.
#define NAPI_VERSION 8
#include <node_api.h>
#import <Foundation/Foundation.h>
#import <Metal/Metal.h>
#import <IOSurface/IOSurface.h>
#include <mach/mach_time.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <cstring>
#include <string>

static const char *shader = R"metal(
#include <metal_stdlib>
using namespace metal;
struct Draw { int op,x,y,a,b,rgb; };
struct Vertex { float4 position [[position]]; uint index [[flat]]; };

vertex Vertex shape(uint v [[vertex_id]], uint i [[instance_id]],
                    constant Draw *items [[buffer(0)]], constant float2 &size [[buffer(1)]]) {
    Draw d=items[i];
    int2 p(d.x,d.y), q(d.a,d.b);
    if (d.op==2) { q=p+d.a+1; p-=d.a; }
    float2 xy=float2((v&1)?q.x:p.x,(v&2)?q.y:p.y);
    return {float4(xy/size*float2(2,-2)+float2(-1,1),0,1), i};
}
fragment float4 paint(Vertex in [[stage_in]], constant Draw *items [[buffer(0)]]) {
    Draw d=items[in.index];
    if (d.op==2) {
        int2 delta=int2(in.position.xy)-int2(d.x,d.y);
        if (delta.x*delta.x+delta.y*delta.y > d.a*d.a) discard_fragment();
    }
    return float4((d.rgb>>16)&255,(d.rgb>>8)&255,d.rgb&255,255)/255.0;
}

// One lane per logical invocation. The host validates all register indices.
kernel void map_instances(uint id [[thread_position_in_grid]],
                          constant uint *p [[buffer(0)]], device float4 *out [[buffer(1)]]) {
    float r[32];
    r[0]=float(id);
    r[1]=as_type<float>(p[11]);
    for (uint k=0;k<4;k++) {
        uint h=id*4+k+1;
        h=(h^(h>>16))*0x7feb352du;
        h=(h^(h>>15))*0x846ca68bu;
        r[2+k]=float((h^(h>>16))>>8)/16777216.0f;
    }
    for (uint i=0;i<p[8];i++) {
        uint op=p[12+i*3], x=p[13+i*3], y=p[14+i*3];
        float a=(op&16)?as_type<float>(x):r[x];
        float b=(op&32)?as_type<float>(y):r[y];
        float v;
        switch (op&15) {
            case 0:v=a+b;break;
            case 1:v=a-b;break;
            case 2:v=a*b;break;
            case 3:v=min(a,b);break;
            case 4:v=max(a,b);break;
            case 5:v=sin(a);break;
            case 6:v=cos(a);break;
            case 7:v=fract(a);break;
            default:v=sqrt(max(a,0.0f));break;
        }
        r[6+i]=v;
    }
    out[id]=float4(r[p[5]],r[p[6]],saturate(r[p[7]]),float(id));
}
struct Point { float4 position [[position]]; float size [[point_size]]; float3 rgb; };
float3 unpack_rgb(uint c) {return float3(c>>16,(c>>8)&255,c&255)/255.0f;}
vertex Point point_vertex(uint i [[vertex_id]],device const float4 *items [[buffer(0)]],
                          constant uint *p [[buffer(1)]],constant float2 &size [[buffer(2)]]) {
    float4 v=items[i];
    // A zero instruction count identifies a completed position/velocity stream.
    if (p[8]==0) v.z=v.z>=0 ? 1.f : 0.f;
    float2 xy=floor(v.xy)+(p[8]==0 ? 0.f : float(p[1])*0.5f);
    return {float4(xy/size*float2(2,-2)+float2(-1,1),0,1),float(p[1]),
            mix(unpack_rgb(p[3]),unpack_rgb(p[4]),v.z)};
}
fragment float4 point_color(Point in [[stage_in]]) {return float4(in.rgb,1);}
)metal";

struct Draw { int32_t op,x,y,a,b,rgb; };
static id<MTLDevice> device;
struct Slot {
    IOSurfaceRef surface = nullptr;
    id<MTLTexture> texture;
    id<MTLBuffer> instances;
    dev_t mappedDevice=0;
    ino_t mappedInode=0;
    id<MTLBuffer> mapped;
    bool bind(int fd,size_t bytes) {
        struct stat st;
        const size_t page=16384,length=(bytes+page-1)/page*page;
        if(fd<0 || fstat(fd,&st) || !S_ISREG(st.st_mode) || st.st_size<(off_t)(page+length)) return false;
        if(!mapped || mapped.length!=length || mappedDevice!=st.st_dev || mappedInode!=st.st_ino) {
            void *base=mmap(nullptr,length,PROT_READ|PROT_WRITE,MAP_SHARED,fd,page);
            if(base==MAP_FAILED) return false;
            mapped=[device newBufferWithBytesNoCopy:base length:length options:MTLResourceStorageModeShared
                deallocator:^(void *p,NSUInteger n){munmap(p,n);}];
            if(!mapped){munmap(base,length);return false;}
            mappedDevice=st.st_dev;
            mappedInode=st.st_ino;
        }
        instances=mapped;
        return true;
    }
    ~Slot() { if (surface) CFRelease(surface); }
};
struct Job {
    napi_threadsafe_function callback;
    napi_deferred promise;
    napi_ref owner;
    Slot *slot;
    Draw commands[34];
    uint32_t program[90];
    size_t bytes;
    double milliseconds;
    size_t count;
    std::string error;
};


static id<MTLCommandQueue> queue;
static id<MTLRenderPipelineState> pipeline, points[2];
static id<MTLComputePipelineState> compute;

// Recheck the complete wire format before allowing any device memory access.
static bool validProgram(const uint32_t *p,size_t bytes) {
    if (bytes<48 || p[0]<1 || p[0]>250000 || p[1]<1 || p[1]>4 || p[2]>1 ||
        p[8]<1 || p[8]>26 || bytes!=48+12*p[8] || p[10]<32 || p[10]>256 ||
        (p[10]&(p[10]-1)) || p[10]>compute.maxTotalThreadsPerThreadgroup) return false;
    for (int i=5;i<=7;i++) if (p[i]>=6+p[8]) return false;
    for (uint32_t i=0;i<p[8];i++) {
        auto op=p+12+3*i;
        if (op[0]>=64 || (op[0]&15)>8 ||
            (!(op[0]&16) && op[1]>=6+i) || (!(op[0]&32) && op[2]>=6+i)) return false;
    }
    return true;
}

static napi_value fail(napi_env env, const char *why) {
    napi_throw_error(env, nullptr, why);
    return nullptr;
}

static napi_value allocate(napi_env env, napi_callback_info info) {
    @autoreleasepool {
        napi_value args[2], result;
        size_t n=2;
        uint32_t w,h;
        napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
        if (n!=2 || napi_get_value_uint32(env,args[0],&w)!=napi_ok ||
            napi_get_value_uint32(env,args[1],&h)!=napi_ok || w<32 || h<32 || w>4096 || h>4096)
            return fail(env,"Invalid Metal target");
        if (!pipeline) {
            device=MTLCreateSystemDefaultDevice();
            queue=[device newCommandQueue];
            if (!queue) return fail(env,"No Metal device");
            NSError *error=nil;
            id<MTLLibrary> lib=[device newLibraryWithSource:[NSString stringWithUTF8String:shader]
                                                  options:nil error:&error];
            if (!lib) return fail(env,error.localizedDescription.UTF8String);
            MTLRenderPipelineDescriptor *p=[MTLRenderPipelineDescriptor new];
            p.vertexFunction=[lib newFunctionWithName:@"shape"];
            p.fragmentFunction=[lib newFunctionWithName:@"paint"];
            p.colorAttachments[0].pixelFormat=MTLPixelFormatBGRA8Unorm;
            compute=[device newComputePipelineStateWithFunction:[lib newFunctionWithName:@"map_instances"] error:&error];
            if (!compute) return fail(env,error.localizedDescription.UTF8String);
            MTLRenderPipelineDescriptor *q=[MTLRenderPipelineDescriptor new];
            q.vertexFunction=[lib newFunctionWithName:@"point_vertex"];
            q.fragmentFunction=[lib newFunctionWithName:@"point_color"];
            auto attachment=q.colorAttachments[0];
            attachment.pixelFormat=MTLPixelFormatBGRA8Unorm;
            attachment.destinationRGBBlendFactor=MTLBlendFactorOne;
            for (int i=0;i<2;i++) {
                attachment.blendingEnabled=i!=0;
                points[i]=[device newRenderPipelineStateWithDescriptor:q error:&error];
                if (!points[i]) return fail(env,error.localizedDescription.UTF8String);
            }
            pipeline=[device newRenderPipelineStateWithDescriptor:p error:&error];
            if (!pipeline) return fail(env,error.localizedDescription.UTF8String);
        }
        Slot *slot=new Slot();
        slot->surface=IOSurfaceCreate((__bridge CFDictionaryRef)@{
            (id)kIOSurfaceWidth:@(w), (id)kIOSurfaceHeight:@(h),
            (id)kIOSurfaceBytesPerElement:@4, (id)kIOSurfacePixelFormat:@((uint32_t)'BGRA')
        });
        MTLTextureDescriptor *desc=[MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm width:w height:h mipmapped:NO];
        desc.usage=MTLTextureUsageRenderTarget|MTLTextureUsageShaderRead;
        desc.storageMode=MTLStorageModeShared;
        if (slot->surface)
            slot->texture=[device newTextureWithDescriptor:desc iosurface:slot->surface plane:0];
        if (!slot->texture || napi_create_external(env,slot,[](napi_env,void *p,void *){
            delete static_cast<Slot*>(p);
        },nullptr,&result)!=napi_ok) {
            delete slot;
            return fail(env,"IOSurface allocation failed");
        }
        return result;
    }
}

// No wait for the GPU on Electron's main thread.
static void notify(Job *job){
    auto callback=job->callback;
    if(napi_call_threadsafe_function(callback,job,napi_tsfn_nonblocking)!=napi_ok)delete job;
    napi_release_threadsafe_function(callback,napi_tsfn_release);
}

static void encode(Job *job) {
    @autoreleasepool {
        if(!queue){job->error="No Metal queue";notify(job);return;}
        id<MTLTexture> target=job->slot->texture;
        MTLRenderPassDescriptor *pass=[MTLRenderPassDescriptor renderPassDescriptor];
        auto color=pass.colorAttachments[0];
        color.texture=target;
        color.loadAction=MTLLoadActionClear;
        color.storeAction=MTLStoreActionStore;
        auto p=job->program;
        int rgb=job->bytes?p[9]:job->commands[0].rgb;
        color.clearColor=MTLClearColorMake((rgb>>16&255)/255.,(rgb>>8&255)/255.,(rgb&255)/255.,1);
        id<MTLCommandBuffer> buffer=[queue commandBuffer];
        if (job->bytes && p[8]!=0) {
            size_t length=16*p[0];
            if (job->slot->instances==job->slot->mapped || job->slot->instances.length!=length)
                job->slot->instances=[device newBufferWithLength:length options:MTLResourceStorageModeShared];
            id<MTLComputeCommandEncoder> map=[buffer computeCommandEncoder];
            if (!map || !job->slot->instances) { job->error="Metal compute unavailable";notify(job); return; }
            [map setComputePipelineState:compute];
            [map setBytes:p length:job->bytes atIndex:0];
            [map setBuffer:job->slot->instances offset:0 atIndex:1];
            [map dispatchThreads:MTLSizeMake(p[0],1,1) threadsPerThreadgroup:MTLSizeMake(p[10],1,1)];
            [map endEncoding];
        }
        id<MTLRenderCommandEncoder> encoder=[buffer renderCommandEncoderWithDescriptor:pass];
        if (!encoder) { job->error="Metal encoder unavailable";notify(job); return; }
        if (job->bytes) {
            float size[]={(float)target.width,(float)target.height};
            [encoder setRenderPipelineState:points[p[2]]];
            [encoder setVertexBuffer:job->slot->instances offset:0 atIndex:0];
            [encoder setVertexBytes:p length:job->bytes atIndex:1];
            [encoder setVertexBytes:size length:sizeof(size) atIndex:2];
            [encoder drawPrimitives:MTLPrimitiveTypePoint vertexStart:0 vertexCount:p[0]];
        } else if (job->count>1) {
            float size[]={(float)target.width,(float)target.height};
            size_t bytes=(job->count-1)*sizeof(Draw);
            [encoder setRenderPipelineState:pipeline];
            [encoder setVertexBytes:job->commands+1 length:bytes atIndex:0];
            [encoder setVertexBytes:size length:sizeof(size) atIndex:1];
            [encoder setFragmentBytes:job->commands+1 length:bytes atIndex:0];
            [encoder drawPrimitives:MTLPrimitiveTypeTriangleStrip vertexStart:0 vertexCount:4 instanceCount:job->count-1];
        }
        [encoder endEncoding];
        [buffer addCompletedHandler:^(id<MTLCommandBuffer> done){
            job->milliseconds=(done.GPUEndTime-done.GPUStartTime)*1000;
            if(done.status!=MTLCommandBufferStatusCompleted)job->error="Metal submission failed";
            notify(job);
        }];
        [buffer commit];
    }
}

static void complete(napi_env env,napi_value,void*,void *data) {
    Job *job=static_cast<Job*>(data);
    napi_value value;
    if(!env){delete job;return;}
    if (job->error.empty() &&
        napi_create_buffer_copy(env,sizeof(IOSurfaceRef),&job->slot->surface,nullptr,&value)==napi_ok) {
        if (job->bytes) {
            napi_value duration;
            napi_create_double(env,job->milliseconds,&duration);
            napi_set_named_property(env,value,"gpuMs",duration);
            if (getenv("HUSHC_GPU_PROBE")) {
                // Diagnostic readback only after command-buffer completion.
                float *stream=static_cast<float *>(job->slot->instances.contents);
                napi_value last;
                napi_create_buffer_copy(env,16,stream+4*(job->program[0]-1),nullptr,&last);
                napi_set_named_property(env,value,"lastVertex",last);
            }
        }
        napi_resolve_deferred(env,job->promise,value);
    } else {
        napi_create_string_utf8(env,job->error.empty()?"Metal frame cancelled":job->error.c_str(),NAPI_AUTO_LENGTH,&value);
        napi_reject_deferred(env,job->promise,value);
    }
    napi_delete_reference(env,job->owner);

    delete job;
}

static napi_value render(napi_env env,napi_callback_info info) {
    napi_value args[5], promise,label;
    bool dispatch=false,particles=false;
    size_t n=5,len;
    void *slot,*src;
    napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
    if (n<2 || (n>=4 && napi_get_value_bool(env,args[3],&particles)!=napi_ok) || (n>=3 && napi_get_value_bool(env,args[2],&dispatch)!=napi_ok) ||
        napi_get_value_external(env,args[0],&slot)!=napi_ok ||
        napi_get_buffer_info(env,args[1],&src,&len)!=napi_ok ||
        !len || (particles ? (!dispatch || len<48) : dispatch ? len>sizeof(Job::program) : (len%sizeof(Draw) || len>34*sizeof(Draw)))) return fail(env,"Invalid Metal draw buffer");
    Job *job=new Job();
    job->slot=static_cast<Slot*>(slot);
    if (particles) {
        auto p=job->program;
        memcpy(p,src,48);
        int32_t fd=-1;
        if(n==5 && napi_get_value_int32(env,args[4],&fd)!=napi_ok){delete job;return fail(env,"Bad surface");}
        if (p[0]<2 || p[0]>250000 || len!=(fd>=0?48:48+p[0]*16) || (p[1]!=2 && p[1]!=4) || p[2]!=0 || p[8]!=0) {
            delete job;
            return fail(env,"Invalid particle stream");
        }
        if(fd>=0) {
            if(!job->slot->bind(fd,p[0]*16)){delete job;return fail(env,"Metal mapping unavailable");}
        } else {
            if(job->slot->instances==job->slot->mapped) job->slot->instances=nil;
            if (job->slot->instances.length!=len-48)
                job->slot->instances=[device newBufferWithLength:len-48 options:MTLResourceStorageModeShared];
            if (!job->slot->instances) {delete job;return fail(env,"Metal vertex buffer unavailable");}
            memcpy(job->slot->instances.contents,static_cast<uint8_t *>(src)+48,len-48);
        }
        job->bytes=48;
    } else if (dispatch) {
        memcpy(job->program,src,len);
        if (!validProgram(job->program,len)) { delete job; return fail(env,"Invalid compute program"); }
        job->bytes=len;
    } else {
        job->count=len/sizeof(Draw);
        memcpy(job->commands,src,len);
    }
    for (size_t i=0;i<job->count;i++) {
        Draw d=job->commands[i];
        bool valid=i==0 ? d.op==0 :
            (d.op==1 && d.x>=0 && d.y>=0 && d.x<d.a && d.y<d.b && d.a<=4096 && d.b<=4096) ||
            (d.op==2 && d.a>=0 && d.a<=64 && d.x>=-64 && d.x<4160 && d.y>=-64 && d.y<4160);
        if (!valid) { delete job; return fail(env,"Invalid Metal primitive"); }
    }
    napi_create_string_utf8(env,"Hush Metal",NAPI_AUTO_LENGTH,&label);
    if (napi_create_reference(env,args[0],1,&job->owner)!=napi_ok ||
        napi_create_promise(env,&job->promise,&promise)!=napi_ok ||
        napi_create_threadsafe_function(env,nullptr,nullptr,label,1,1,nullptr,nullptr,nullptr,complete,&job->callback)!=napi_ok) {
        if (job->owner) napi_delete_reference(env,job->owner);

        delete job;
        return fail(env,"Metal work queue unavailable");
    }
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INITIATED,0),^{encode(job);});
    return promise;
}

// Keep fractional presentation deadlines off Electron's main thread.
// At most one sleep is outstanding per presenter. No busy polling.
static void wake(napi_env env, napi_value, void *context, void *) {
    if (!env) return;
    napi_value value;
    napi_get_undefined(env, &value);
    napi_resolve_deferred(env, static_cast<napi_deferred>(context), value);
}

static napi_value waitFrame(napi_env env, napi_callback_info info) {
    napi_value arg, label, promise;
    size_t argc = 1;
    double ms;
    napi_get_cb_info(env, info, &argc, &arg, nullptr, nullptr);
    if (!argc || napi_get_value_double(env, arg, &ms) != napi_ok || !(ms > 0 && ms <= 50))
        return fail(env, "Invalid frame delay");
    mach_timebase_info_data_t scale;
    mach_timebase_info(&scale);
    const uint64_t until = mach_absolute_time() + uint64_t(ms * 1e6 * scale.denom / scale.numer);
    napi_deferred deferred;
    napi_threadsafe_function callback;
    napi_create_string_utf8(env, "Hush frame timer", NAPI_AUTO_LENGTH, &label);
    if (napi_create_promise(env, &deferred, &promise) != napi_ok ||
        napi_create_threadsafe_function(env, nullptr, nullptr, label, 1, 1, nullptr,
                                        nullptr, deferred, wake, &callback) != napi_ok)
        return fail(env, "Frame timer unavailable");
    dispatch_async(dispatch_get_global_queue(QOS_CLASS_USER_INTERACTIVE, 0), ^{
        mach_wait_until(until);
        napi_call_threadsafe_function(callback, nullptr, napi_tsfn_nonblocking);
        napi_release_threadsafe_function(callback, napi_tsfn_release);
    });
    return promise;
}

#include "vulkan_surface.h"
#include "presentation.h"
NAPI_MODULE_INIT() {
    napi_property_descriptor props[]={
        {"openPanel",nullptr,presentation::open,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"panelBounds",nullptr,presentation::bounds,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"queueFrame",nullptr,presentation::push,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"uploadDelay",nullptr,presentation::uploadDelay,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"readPanel",nullptr,presentation::read,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"waitFrame",nullptr,waitFrame,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"channel",nullptr,channel,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"receive",nullptr,receive,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"allocate",nullptr,allocate,nullptr,nullptr,nullptr,napi_default,nullptr},
        {"render",nullptr,render,nullptr,nullptr,nullptr,napi_default,nullptr}
    };
    napi_define_properties(env,exports,sizeof(props)/sizeof(props[0]),props);
    return exports;
}
