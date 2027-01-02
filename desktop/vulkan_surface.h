// Receive private IOSurface send rights only from the worker we launched.
#include <mach/mach.h>
#include <servers/bootstrap.h>

struct Channel {
    mach_port_t port=MACH_PORT_NULL;
    char name[128]={};
    void close(){
        if(port){
            mach_port_mod_refs(mach_task_self(),port,MACH_PORT_RIGHT_RECEIVE,-1);
            mach_port_deallocate(mach_task_self(),port);
            port=MACH_PORT_NULL;
        }
    }
    ~Channel(){close();}
};

static napi_value channel(napi_env env,napi_callback_info info){
    size_t n=1,len;
    napi_value arg,result;
    napi_get_cb_info(env,info,&n,&arg,nullptr,nullptr);
    Channel *c=new Channel();
    if(n!=1 || napi_get_value_string_utf8(env,arg,c->name,sizeof(c->name),&len)!=napi_ok ||
       len>=sizeof(c->name)-1 || strncmp(c->name,"com.hush.gpu.",13) ||
       mach_port_allocate(mach_task_self(),MACH_PORT_RIGHT_RECEIVE,&c->port)!=KERN_SUCCESS ||
       mach_port_insert_right(mach_task_self(),c->port,c->port,MACH_MSG_TYPE_MAKE_SEND)!=KERN_SUCCESS ||
       bootstrap_register(bootstrap_port,c->name,c->port)!=KERN_SUCCESS ||
       napi_create_external(env,c,[](napi_env,void *p,void*){delete static_cast<Channel*>(p);},nullptr,&result)!=napi_ok){
        delete c;
        return fail(env,"Vulkan surface channel unavailable");
    }
    return result;
}

static napi_value receive(napi_env env,napi_callback_info info){
    size_t n=6;
    napi_value args[6],result;
    void *p;
    uint32_t pid,index,width,height,count;
    napi_get_cb_info(env,info,&n,args,nullptr,nullptr);
    if(n!=6 || napi_get_value_uint32(env,args[5],&count)!=napi_ok || (count!=3 && count!=5) ||
       napi_get_value_external(env,args[0],&p)!=napi_ok ||
       napi_get_value_uint32(env,args[1],&pid)!=napi_ok ||
       napi_get_value_uint32(env,args[2],&index)!=napi_ok ||index>=count||
       napi_get_value_uint32(env,args[3],&width)!=napi_ok ||
       napi_get_value_uint32(env,args[4],&height)!=napi_ok)
        return fail(env,"Invalid surface request");
    Channel *c=static_cast<Channel*>(p);
    struct Message {mach_msg_header_t header;mach_msg_body_t body;mach_msg_port_descriptor_t handle;};
    struct {Message msg;mach_msg_audit_trailer_t trailer;} data={};
    auto options=MACH_RCV_MSG|MACH_RCV_TIMEOUT|MACH_RCV_TRAILER_TYPE(MACH_MSG_TRAILER_FORMAT_0)|MACH_RCV_TRAILER_ELEMENTS(MACH_RCV_TRAILER_AUDIT);
    auto& m=data.msg;
    if(mach_msg(&m.header,options,0,sizeof(data),c->port,0,MACH_PORT_NULL)!=KERN_SUCCESS)
        return fail(env,"Missing Vulkan surface");
    IOSurfaceRef surface=nullptr;
    if(m.header.msgh_size==sizeof(Message) && (m.header.msgh_bits&MACH_MSGH_BITS_COMPLEX) &&
       m.header.msgh_id==(int)index && m.body.msgh_descriptor_count==1 &&
       m.handle.type==MACH_MSG_PORT_DESCRIPTOR && m.handle.disposition==MACH_MSG_TYPE_PORT_SEND &&
       data.trailer.msgh_trailer_size>=sizeof(mach_msg_audit_trailer_t) &&
       data.trailer.msgh_audit.val[5]==pid)
        surface=IOSurfaceLookupFromMachPort(m.handle.name);
    mach_msg_destroy(&m.header);
    if(index+1==count)c->close();
    if(!surface||IOSurfaceGetWidth(surface)!=width||IOSurfaceGetHeight(surface)!=height||
       IOSurfaceGetPixelFormat(surface)!='BGRA'||IOSurfaceGetBytesPerElement(surface)!=4||
       napi_create_buffer_copy(env,sizeof(surface),&surface,nullptr,&result)!=napi_ok||
       napi_add_finalizer(env,result,surface,[](napi_env,void *s,void*){CFRelease(s);},nullptr,nullptr)!=napi_ok){
        if(surface)CFRelease(surface);
        return fail(env,"Invalid Vulkan IOSurface");
    }
    return result;
}