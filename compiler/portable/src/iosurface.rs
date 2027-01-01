//! MoltenVK imports private IOSurfaces as BGRA render targets. Only this
//! module handles raw Vulkan objects. All submissions remain wgpu-owned.
use ash::vk;
use std::ffi::{c_void, CString};
use wgpu::{
    hal, Adapter, Device, DeviceDescriptor, Extent3d, Queue, Texture, TextureDescriptor,
    TextureDimension, TextureFormat, TextureUsages,
};
type Vk = hal::api::Vulkan;
type Result<T> = std::result::Result<T, Box<dyn std::error::Error>>;
extern "C" {
    fn hc_surface(name: *const i8, width: u32, height: u32, index: i32) -> *mut c_void;
    fn hc_release(surface: *mut c_void);
}

pub fn open(adapter: &Adapter, desc: &DeviceDescriptor) -> Result<(Device, Queue)> {
    // Mirror wgpu-hal's queue/feature selection and add one device extension.
    unsafe {
        let opened = adapter.as_hal::<Vk, _, _>(|a| -> Result<_> {
            let a = a.ok_or("Expected Vulkan")?;
            let mut extensions = a.required_device_extensions(desc.required_features);
            let ext = ash::ext::metal_objects::NAME;
            if !extensions.contains(&ext) {
                extensions.push(ext);
            }
            let mut features = a.physical_device_features(&extensions, desc.required_features);
            let names: Vec<_> = extensions.iter().map(|s| s.as_ptr()).collect();
            let queues = [vk::DeviceQueueCreateInfo::default()
                .queue_family_index(0)
                .queue_priorities(&[1.0])];
            let info = features.add_to_device_create(
                vk::DeviceCreateInfo::default()
                    .queue_create_infos(&queues)
                    .enabled_extension_names(&names),
            );
            let raw = a.shared_instance().raw_instance().create_device(
                a.raw_physical_device(),
                &info,
                None,
            )?;
            Ok(a.device_from_raw(
                raw,
                None,
                &extensions,
                desc.required_features,
                &desc.memory_hints,
                0,
                0,
            )?)
        })?;
        Ok(adapter.create_device_from_hal::<Vk>(opened, desc, None)?)
    }
}
struct Target {
    device: ash::Device,
    surface: usize,
    image: vk::Image,
    memory: vk::DeviceMemory,
}
impl Drop for Target {
    fn drop(&mut self) {
        unsafe {
            self.device.destroy_image(self.image, None);
            self.device.free_memory(self.memory, None);
            hc_release(self.surface as *mut c_void);
        }
    }
}
pub fn target(device: &Device, size: Extent3d, name: &str, index: i32) -> Result<Texture> {
    let name = CString::new(name)?;
    let format = TextureFormat::Bgra8Unorm;
    let dimension = TextureDimension::D2;
    // The callback owns the image, backing allocation and surface until
    // wgpu's last reference (including submitted commands) has retired.
    unsafe {
        let texture = device.as_hal::<Vk, _, _>(|d| -> Result<_> {
            let d = d.ok_or("Missing Vulkan device")?;
            let surface = hc_surface(name.as_ptr(), size.width, size.height, index);
            if surface.is_null() {
                return Err("IOSurface rendezvous failed".into());
            }
            let raw = d.raw_device();
            let mut target = Target {
                device: raw.clone(),
                surface: surface as usize,
                image: vk::Image::null(),
                memory: vk::DeviceMemory::null(),
            };
            let mut import = vk::ImportMetalIOSurfaceInfoEXT::default().io_surface(surface.cast());
            let info = vk::ImageCreateInfo::default()
                .image_type(vk::ImageType::TYPE_2D)
                .format(vk::Format::B8G8R8A8_UNORM)
                .extent(vk::Extent3D {
                    width: size.width,
                    height: size.height,
                    depth: 1,
                })
                .mip_levels(1)
                .array_layers(1)
                .samples(vk::SampleCountFlags::TYPE_1)
                .tiling(vk::ImageTiling::OPTIMAL)
                .usage(vk::ImageUsageFlags::COLOR_ATTACHMENT)
                .push_next(&mut import);
            target.image = raw.create_image(&info, None)?;
            let req = raw.get_image_memory_requirements(target.image);
            let props = d
                .shared_instance()
                .raw_instance()
                .get_physical_device_memory_properties(d.raw_physical_device());
            let ty = props
                .memory_types_as_slice()
                .iter()
                .enumerate()
                .position(|(i, t)| {
                    req.memory_type_bits & (1 << i) != 0
                        && t.property_flags
                            .contains(vk::MemoryPropertyFlags::DEVICE_LOCAL)
                })
                .ok_or("No surface memory")?;
            target.memory = raw.allocate_memory(
                &vk::MemoryAllocateInfo::default()
                    .allocation_size(req.size)
                    .memory_type_index(ty as u32),
                None,
            )?;
            raw.bind_image_memory(target.image, target.memory, 0)?;
            let desc = hal::TextureDescriptor {
                label: None,
                size,
                mip_level_count: 1,
                sample_count: 1,
                dimension,
                format,
                usage: hal::TextureUses::COLOR_TARGET,
                memory_flags: hal::MemoryFlags::empty(),
                view_formats: vec![],
            };
            Ok(hal::vulkan::Device::texture_from_raw(
                target.image,
                &desc,
                Some(Box::new(move || drop(target))),
            ))
        })?;
        Ok(device.create_texture_from_hal::<Vk>(
            texture,
            &TextureDescriptor {
                label: None,
                size,
                mip_level_count: 1,
                sample_count: 1,
                dimension,
                format,
                usage: TextureUsages::RENDER_ATTACHMENT,
                view_formats: &[],
            },
        ))
    }
}
