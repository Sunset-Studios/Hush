// Send a single right, never a global surface ID or a process-local pointer.
#import <Foundation/Foundation.h>
#import <IOSurface/IOSurface.h>
#import <mach/mach.h>
#import <servers/bootstrap.h>

void *hc_surface(const char *name,unsigned width,unsigned height,int index){
 @autoreleasepool {
    mach_port_t receiver;
    if(bootstrap_look_up(bootstrap_port,name,&receiver)!=KERN_SUCCESS)return NULL;
    IOSurfaceRef surface=IOSurfaceCreate((__bridge CFDictionaryRef)@{
        (id)kIOSurfaceWidth:@(width),(id)kIOSurfaceHeight:@(height),
        (id)kIOSurfaceBytesPerElement:@4,(id)kIOSurfacePixelFormat:@((uint32_t)'BGRA')
    });
    mach_port_t port=surface?IOSurfaceCreateMachPort(surface):MACH_PORT_NULL;
    struct {mach_msg_header_t header;mach_msg_body_t body;mach_msg_port_descriptor_t handle;} msg={0};
    msg.header.msgh_bits=MACH_MSGH_BITS_COMPLEX|MACH_MSGH_BITS(MACH_MSG_TYPE_COPY_SEND,0);
    msg.header.msgh_remote_port=receiver;
    msg.header.msgh_id=index;
    msg.body.msgh_descriptor_count=1;
    msg.handle.name=port;
    msg.handle.disposition=MACH_MSG_TYPE_COPY_SEND;
    msg.handle.type=MACH_MSG_PORT_DESCRIPTOR;
    bool ok=port && mach_msg(&msg.header,MACH_SEND_MSG|MACH_SEND_TIMEOUT,sizeof(msg),0,MACH_PORT_NULL,1000,MACH_PORT_NULL)==KERN_SUCCESS;
    if(port)mach_port_deallocate(mach_task_self(),port);
    mach_port_deallocate(mach_task_self(),receiver);
    if(!ok&&surface)CFRelease(surface);
    return ok?surface:NULL;
 }
}
void hc_release(void *surface){CFRelease(surface);}
