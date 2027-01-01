//! Optional wgpu adapter for the same typed heap layout as the native runtime.
use wgpu::util::DeviceExt;
use wgpu::{Buffer, BufferUsages, CommandEncoder, Device};
#[path = "../../src/application/heap_runtime.rs"]
pub mod heap_runtime;

pub const SHADER: &str = include_str!("relocate.wgsl");

/// Record a non-destructive resize and compaction. The caller keeps the old
/// bank until submission succeeds. Pass zero for dead owners in live_handles.
pub fn relocate(
    device: &Device,
    encoder: &mut CommandEncoder,
    source: &Buffer,
    stride: u32,
    old: u32,
    new: u32,
    live_handles: &[u32],
) -> Result<Buffer, &'static str> {
    let n = live_handles.len();
    if !(2..=17).contains(&stride)
        || n == 0
        || n > 1_000_000
        || old == 0
        || new == 0
        || old as usize > n
        || new as usize > n
    {
        return Err("invalid pool dimensions");
    }
    let prefix = |cap: u32| 4 * ((cap + 1) * stride + n as u32) as u64;
    let bytes = prefix(new) + 4 * (new as u64 + 3);
    let limit = device.limits().max_storage_buffer_binding_size as u64;
    if source.size() < prefix(old)
        || source.size() > limit
        || bytes > limit
        || !source.usage().contains(BufferUsages::STORAGE)
    {
        return Err("invalid storage binding");
    }
    let mut plan = Vec::with_capacity(4 * (n + 4));
    for word in [stride, old, new, n as u32] {
        plan.extend(word.to_le_bytes());
    }
    let mut slot = 0u32;
    for &h in live_handles {
        if h > old {
            return Err("invalid owner handle");
        }
        let next = if h == 0 {
            0
        } else {
            slot += 1;
            slot
        };
        plan.extend(next.to_le_bytes());
    }
    if slot > new {
        return Err("insufficient capacity");
    }
    let meta = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: Some("hushc relocation plan"),
        contents: &plan,
        usage: BufferUsages::STORAGE,
    });
    let dest = device.create_buffer(&wgpu::BufferDescriptor {
        label: Some("hushc pending pool"),
        size: bytes,
        usage: BufferUsages::STORAGE | BufferUsages::COPY_SRC | BufferUsages::COPY_DST,
        mapped_at_creation: false,
    });
    let module = device.create_shader_module(wgpu::ShaderModuleDescriptor {
        label: None,
        source: wgpu::ShaderSource::Wgsl(SHADER.into()),
    });
    let pipeline = device.create_compute_pipeline(&wgpu::ComputePipelineDescriptor {
        label: None,
        layout: None,
        module: &module,
        entry_point: Some("relocate"),
        compilation_options: Default::default(),
        cache: None,
    });
    let entries = [source, &meta, &dest]
        .into_iter()
        .enumerate()
        .map(|(i, b)| wgpu::BindGroupEntry {
            binding: i as u32,
            resource: b.as_entire_binding(),
        })
        .collect::<Vec<_>>();
    let bindings = device.create_bind_group(&wgpu::BindGroupDescriptor {
        label: None,
        layout: &pipeline.get_bind_group_layout(0),
        entries: &entries,
    });
    {
        let mut pass = encoder.begin_compute_pass(&Default::default());
        pass.set_pipeline(&pipeline);
        pass.set_bind_group(0, &bindings, &[]);
        pass.dispatch_workgroups((n as u32).div_ceil(64), 1, 1);
    }
    Ok(dest)
}
