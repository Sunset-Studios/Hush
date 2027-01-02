// Each preview has one producer (Electron) and one native display thread.
// The producer owns the source until the presentation blit has completed.
#import <AppKit/AppKit.h>
#import <QuartzCore/QuartzCore.h>
#include <array>
#include <atomic>
#include <chrono>
#include <condition_variable>
#include <memory>
#include <mutex>
#include <thread>

@interface HushPreviewSurface : NSView
@end
@implementation HushPreviewSurface
- (NSView *)hitTest:(NSPoint)p { return nil; }
- (BOOL)acceptsFirstResponder { return NO; }
@end

namespace presentation {
constexpr unsigned depth = 5, drawableCount = 2;
struct Frame {
    id<MTLTexture> image;
    napi_threadsafe_function callback;
    napi_deferred promise;
    uint64_t serial;
    bool upload, fixedStep;
};
struct Stamp { double serial, seconds, queued, acquired, gpuEnd; };
struct Clock {
    std::mutex lock;
    std::condition_variable ready;
    CAMetalLayer *layer;
    id<MTLCommandQueue> queue;
    std::array<Frame, depth> frames{};
    MTLTextureDescriptor *descriptor;
    std::array<id<MTLTexture>, depth> uploads{};
    std::array<id<MTLTexture>, depth> sources{};
    unsigned nextSource = 0;
    id<MTLTexture> last;
    unsigned width, height;
    uint64_t written = 0, consumed = 0, displayed = 0;
    double uploadDeadline = 0;
    bool closed = false;
    std::atomic<bool> limitRefresh{true};
    std::array<Stamp, 16384> stamps{};

    static void complete(napi_env env, napi_value, void *context, void *error) {
        if (!env) return;
        napi_value value;
        napi_deferred promise = static_cast<napi_deferred>(context);
        if (error) {
            napi_create_string_utf8(env, static_cast<const char *>(error), NAPI_AUTO_LENGTH, &value);
            napi_reject_deferred(env, promise, value);
        } else {
            napi_get_undefined(env, &value);
            napi_resolve_deferred(env, promise, value);
        }
    }
    static void release(napi_threadsafe_function callback, const char *error) {
        napi_call_threadsafe_function(callback, const_cast<char *>(error), napi_tsfn_nonblocking);
        napi_release_threadsafe_function(callback, napi_tsfn_release);
    }
    void run(const std::shared_ptr<Clock> &self) {
        pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE, 0);
        constexpr double period = 1.0 / 60.0;
        using Timer = std::chrono::steady_clock;
        const auto interval = std::chrono::duration_cast<Timer::duration>(std::chrono::duration<double>(period));
        auto deadline = Timer::now();
        double phase = 0;
        for (;;) @autoreleasepool {
            Frame frame;
            bool cancel;
            {
                std::unique_lock guard(lock);
                ready.wait(guard, [&] { return closed || written > consumed; });
                if (written == consumed) return;
                // With a locked screen the compositor can recycle drawables
                // immediately without presenting them. Limit offscreen work
                // after one drawable pool has passed without a timestamp.
                auto visible = [&] { return consumed < displayed + drawableCount; };
                if (!closed && !visible())
                    ready.wait_until(guard, deadline, [&] { return closed || visible(); });
                const auto now = Timer::now();
                deadline = visible() || deadline + interval < now ? now + interval : deadline + interval;
                frame = frames[consumed % depth];
                cancel = closed;
            }
            const char *error = nullptr;
            id<MTLCommandBuffer> cmd = nil;
            double acquired = 0, gpuEnd = 0;
            if (!cancel) {
                // The drawable pool supplies backpressure. Let Metal use the
                // previous actual present time rather than drift against a
                // separate CPU clock (59.94 Hz and variable refresh displays).
                id<CAMetalDrawable> drawable = [layer nextDrawable];
                acquired = CACurrentMediaTime();
                cmd = [queue commandBuffer];
                if (!drawable || !cmd) {
                    error = "Native drawable unavailable";
                } else {
                    id<MTLBlitCommandEncoder> blit = [cmd blitCommandEncoder];
                    [blit copyFromTexture:frame.image toTexture:drawable.texture];
                    [blit endEncoding];
                    const uint64_t serial = frame.serial;
                    std::shared_ptr<Clock> trace = self;
                    [drawable addPresentedHandler:^(id<MTLDrawable> shown) {
                        std::lock_guard guard(trace->lock);
                        auto &stamp = trace->stamps[serial % trace->stamps.size()];
                        if (stamp.serial == serial) stamp.seconds = shown.presentedTime;
                        if (shown.presentedTime > 0 && serial > trace->displayed) {
                            trace->displayed = serial;
                            trace->ready.notify_one();
                        }
                    }];
                    if (limitRefresh.load())
                        [cmd presentDrawable:drawable afterMinimumDuration:period];
                    else
                        [cmd presentDrawable:drawable];
                    // Only this dedicated thread waits. Return the source
                    // to its producer after the ordered blit fence.
                    [cmd commit];
                    [cmd waitUntilCompleted];
                    gpuEnd = cmd.GPUEndTime;
                    if (cmd.status != MTLCommandBufferStatusCompleted)
                        error = "Native presentation failed";
                }
            }
            {
                std::lock_guard guard(lock);
                if (!cancel && !error) {
                    last = frame.image;
                    auto &stamp = stamps[frame.serial % stamps.size()];
                    stamp.acquired = acquired;
                    stamp.gpuEnd = gpuEnd;
                }
                frames[consumed++ % depth].image = nil;
            }
            // Spend spare drawable wait time BEFORE sampling the next
            // frame. Keep a jitter reserve and give it all back on a stall.
            // Never depend on compositor callbacks to release a producer.
            if (!cancel && !error) {
                std::unique_lock guard(lock);
                const auto &stamp = stamps[frame.serial % stamps.size()];
                const double slack = acquired - stamp.queued;
                // A blocked acquisition gives us the refresh phase. If a
                // producer runs late, predict the next refresh and
                // shorten the wait by exactly the amount already spent.
                if (slack > 0.001)
                    phase = acquired;
                else if (phase && acquired - phase < period * 1.5)
                    phase = std::min(acquired, phase + period);
                else
                    phase = 0;
                // Chromium overlaps a single upload with the next step.
                // Predict the start of the step *after* that one from
                // actual scanout, even if acquisition no longer blocks.
                if (frame.upload) {
                    uploadDeadline = 0;
                    if (displayed && displayed <= frame.serial && frame.serial - displayed <= 4) {
                        const auto &shown = stamps[displayed % stamps.size()];
                        const double periods = double(frame.serial - displayed) - 1;
                        if (shown.serial == displayed && shown.seconds > acquired - 4 * period)
                            uploadDeadline = shown.seconds + periods * period + 0.007;
                    }
                    if (!uploadDeadline && phase) uploadDeadline = phase + period + 0.006;
                }
                // The Metal simulation ticks independently. Give its
                // graphics request extra margin to catch the next tick.
                const double offset = frame.upload ? 0 : (frame.fixedStep ? 0.006 : 0.0075);
                const double remaining = phase + offset - CACurrentMediaTime();
                if (remaining > 0)
                    ready.wait_for(guard, std::chrono::duration<double>(remaining),
                                   [&] { return closed || written != consumed; });
            }
            release(frame.callback, error);
        }
    }
};
struct Panel {
    HushPreviewSurface *view;
    std::shared_ptr<Clock> clock = std::make_shared<Clock>();
    void stop() {
        [view removeFromSuperview];
        view = nil;
        std::lock_guard guard(clock->lock);
        clock->closed = true;
        clock->ready.notify_one();
    }
    ~Panel() { stop(); }
};
static Panel *panel(napi_env env, napi_value arg) {
    void *p = nullptr;
    return napi_get_value_external(env,arg,&p) == napi_ok ? static_cast<Panel *>(p) : nullptr;
}
static napi_value open(napi_env env, napi_callback_info info) {
    napi_value args[3], result;
    size_t n = 3, bytes;
    uint32_t width, height;
    void *ptr;
    napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
    if (n!=3 || napi_get_buffer_info(env,args[0],&ptr,&bytes)!=napi_ok || bytes!=sizeof(void*) ||
        napi_get_value_uint32(env,args[1],&width)!=napi_ok || width<32 || width>4096 ||
        napi_get_value_uint32(env,args[2],&height)!=napi_ok || height<32 || height>4096)
        return fail(env,"Invalid native panel");
    NSView *host = (__bridge NSView *)(*static_cast<void **>(ptr));
    auto p = std::make_unique<Panel>();
    auto clock = p->clock;
    clock->width = width;
    clock->height = height;
    clock->descriptor = [MTLTextureDescriptor texture2DDescriptorWithPixelFormat:MTLPixelFormatBGRA8Unorm
                                                       width:width height:height mipmapped:NO];
    clock->descriptor.storageMode = MTLStorageModeShared;
    CAMetalLayer *layer = [CAMetalLayer layer];
    layer.device = MTLCreateSystemDefaultDevice();
    layer.pixelFormat = MTLPixelFormatBGRA8Unorm;
    layer.framebufferOnly = NO;
    layer.displaySyncEnabled = YES;
    layer.maximumDrawableCount = drawableCount;
    layer.drawableSize = CGSizeMake(width,height);
    clock->layer = layer;
    clock->queue = [layer.device newCommandQueue];
    if (!clock->queue || !host) return fail(env,"No native display device");
    p->view = [[HushPreviewSurface alloc] initWithFrame:NSZeroRect];
    p->view.layer = layer;
    p->view.wantsLayer = YES;
    [host addSubview:p->view positioned:NSWindowAbove relativeTo:nil];
    if (napi_create_external(env,p.get(),[](napi_env,void *data,void*) {
        delete static_cast<Panel *>(data);
    },nullptr,&result)!=napi_ok) return fail(env,"Could not create native panel");
    p.release();
    try {
        std::thread([clock] { clock->run(clock); }).detach();
    } catch (const std::system_error &) {
        panel(env,result)->stop();
        return fail(env,"Could not start presentation thread");
    }
    return result;
}
static napi_value bounds(napi_env env,napi_callback_info info) {
    size_t n=5;
    napi_value a[5];
    napi_get_cb_info(env,info,&n,a,nullptr,nullptr);
    auto p = n==5 ? panel(env,a[0]) : nullptr;
    if (!p) return fail(env,"Invalid bounds");
    double v[4];
    for (unsigned i=0;i<4;i++)
        if (napi_get_value_double(env,a[i+1],&v[i])!=napi_ok || !(v[i]>=0 && v[i]<=1))
            return fail(env,"Invalid viewport");
    NSView *host = p->view.superview;
    CGSize s = host.bounds.size;
    double w=s.width*v[2], h=s.height*v[3];
    auto c=p->clock;
    double fit=std::min(w/c->width,h/c->height);
    double x=s.width*v[0]+(w-fit*c->width)/2;
    double y=s.height*v[1]+(h-fit*c->height)/2;
    if (!host.isFlipped) y=s.height-y-fit*c->height;
    [CATransaction begin];
    [CATransaction setDisableActions:YES];
    p->view.frame=NSMakeRect(x,y,fit*c->width,fit*c->height);
    c->layer.drawableSize=CGSizeMake(c->width,c->height);
    if (@available(macOS 12.0, *)) {
        NSInteger rate = host.window.screen.maximumFramesPerSecond;
        c->limitRefresh.store(rate <= 0 || rate > 60);
    }
    [CATransaction commit];
    return nullptr;
}
static napi_value push(napi_env env,napi_callback_info info) {
    size_t n=4, bytes;
    napi_value args[4],label,promise;
    napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
    auto p=n>=3 ? panel(env,args[0]) : nullptr;
    void *src;
    bool upload, fixedStep=false;
    if (!p || (n==4 && napi_get_value_bool(env,args[3],&fixedStep)!=napi_ok) ||
        napi_get_buffer_info(env,args[1],&src,&bytes)!=napi_ok ||
        napi_get_value_bool(env,args[2],&upload)!=napi_ok) return fail(env,"Invalid native frame");
    auto c=p->clock;
    std::lock_guard guard(c->lock);
    if (c->closed || c->written-c->consumed>=depth) return fail(env,"Native frame queue unavailable");
    unsigned i=c->written%depth;
    auto &frame=c->frames[i];
    frame.image = nil;
    if (upload) {
        NSUInteger stride=(4*c->width+255)&~255u;
        if (bytes!=stride*c->height) return fail(env,"Invalid WebGPU frame size");
        if (!c->uploads[i]) c->uploads[i]=[c->layer.device newTextureWithDescriptor:c->descriptor];
        frame.image=c->uploads[i];
        [frame.image replaceRegion:MTLRegionMake2D(0,0,c->width,c->height) mipmapLevel:0
                     withBytes:src bytesPerRow:stride];
    } else {
        // Only the main process can supply trusted local IOSurface handles.
        if (bytes!=sizeof(IOSurfaceRef)) return fail(env,"Invalid surface");
        auto surface=*static_cast<IOSurfaceRef *>(src);
        // The producer cycles a fixed IOSurface pool. Cache its Metal
        // views by surface identity, including across worker replacement.
        for (auto texture : c->sources) {
            if (texture && texture.iosurface == surface) {
                frame.image = texture;
                break;
            }
        }
        if (!frame.image) {
            frame.image = [c->layer.device newTextureWithDescriptor:c->descriptor
                                                          iosurface:surface plane:0];
            c->sources[c->nextSource++ % depth] = frame.image;
        }
    }
    if (!frame.image) return fail(env,"Native texture unavailable");
    napi_create_string_utf8(env,"Hush display",NAPI_AUTO_LENGTH,&label);
    if (napi_create_promise(env,&frame.promise,&promise)!=napi_ok ||
        napi_create_threadsafe_function(env,nullptr,nullptr,label,1,1,nullptr,nullptr,
            frame.promise,Clock::complete,&frame.callback)!=napi_ok)
        return fail(env,"Native callback unavailable");
    frame.fixedStep=fixedStep;
    frame.upload=upload;
    frame.serial=++c->written;
    c->stamps[frame.serial % c->stamps.size()] = {double(frame.serial),0,CACurrentMediaTime(),0,0};
    c->ready.notify_one();
    return promise;
}
static napi_value uploadDelay(napi_env env, napi_callback_info info) {
    size_t n = 1;
    napi_value arg, result;
    napi_get_cb_info(env, info, &n, &arg, nullptr, nullptr);
    auto p = n == 1 ? panel(env, arg) : nullptr;
    if (!p) return fail(env, "Invalid panel request");
    auto c = p->clock;
    std::lock_guard guard(c->lock);
    napi_create_double(env, (c->uploadDeadline - CACurrentMediaTime()) * 1000, &result);
    return result;
}
static napi_value read(napi_env env,napi_callback_info info) {
    size_t n=2;
    napi_value a[2],result;
    uint32_t op;
    napi_get_cb_info(env,info,&n,a,nullptr,nullptr);
    auto p=n==2 ? panel(env,a[0]) : nullptr;
    if (!p || napi_get_value_uint32(env,a[1],&op)!=napi_ok) return fail(env,"Invalid panel request");
    if (op==0) { p->stop(); return nullptr; }
    auto c=p->clock;
    std::lock_guard guard(c->lock);
    if (op==1) {
        napi_create_buffer_copy(env,sizeof(c->stamps),c->stamps.data(),nullptr,&result);
        return result;
    }
    if (!c->last) return fail(env,"Missing native frame");
    void *dest;
    if (napi_create_buffer(env,c->width*c->height*4,&dest,&result)!=napi_ok)
        return fail(env,"Snapshot unavailable");
    // Prefer the newest leased source. The JS producer cannot recycle
    // the slot during this synchronous diagnostic snapshot.
    auto image = c->written > c->consumed ? c->frames[(c->written-1)%depth].image : c->last;
    [image getBytes:dest bytesPerRow:c->width*4 fromRegion:MTLRegionMake2D(0,0,c->width,c->height)
             mipmapLevel:0];
    return result;
}
} // namespace presentation
