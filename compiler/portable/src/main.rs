use wgpu::{util::DeviceExt, BufferUsages};
fn main() {
    let instance = wgpu::Instance::new(&wgpu::InstanceDescriptor {
        backends: wgpu::Backends::VULKAN,
        ..Default::default()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))
        .expect("Vulkan adapter required");
    println!("{:?}", adapter.get_info());
    let (device, queue) =
        pollster::block_on(adapter.request_device(&Default::default(), None)).unwrap();
    let words = [0u32, 0, 1, 100, 2, 200, 3, 300, 3, 1, 2, 0, 0];
    let data = words
        .into_iter()
        .flat_map(u32::to_le_bytes)
        .collect::<Vec<_>>();
    let source = device.create_buffer_init(&wgpu::util::BufferInitDescriptor {
        label: None,
        contents: &data,
        usage: BufferUsages::STORAGE,
    });
    let mut enc = device.create_command_encoder(&Default::default());
    let dest = hushc_portable_heap::relocate(&device, &mut enc, &source, 2, 3, 5, &[3, 0, 2, 0, 0])
        .unwrap();
    let read = device.create_buffer(&wgpu::BufferDescriptor {
        label: None,
        size: dest.size(),
        mapped_at_creation: false,
        usage: BufferUsages::MAP_READ | BufferUsages::COPY_DST,
    });
    enc.copy_buffer_to_buffer(&dest, 0, &read, 0, dest.size());
    queue.submit([enc.finish()]);
    read.slice(..)
        .map_async(wgpu::MapMode::Read, |status| status.unwrap());
    device.poll(wgpu::Maintain::Wait);
    let bytes = read.slice(..).get_mapped_range();
    let mut expected = vec![0; bytes.len() / 4];
    expected[2..6].copy_from_slice(&[3, 300, 2, 200]);
    expected[12] = 1;
    expected[14] = 2;
    assert_eq!(
        bytes
            .chunks_exact(4)
            .map(|b| u32::from_le_bytes(b.try_into().unwrap()))
            .collect::<Vec<_>>(),
        expected
    );
    println!("PASS Vulkan growth, sweep and compaction");
}
