//! Vulkan compute and render worker. The parent supplies a trusted lowering
//! and binary seed stream, then requests one completed frame at a time.
#[path = "../disks.rs"]
mod disks;
#[cfg(target_arch = "aarch64")]
#[path = "../gravity.rs"]
mod gravity;
#[path = "../mixed.rs"]
mod mixed;
#[derive(serde::Deserialize)]
struct Mixed {
    cuts: Vec<(usize, u32)>,
    limits: Vec<usize>,
    offsets: Vec<usize>,
    code: Vec<Vec<[u32; 4]>>,
}
#[cfg(target_os = "macos")]
#[path = "../iosurface.rs"]
mod iosurface;
use serde::Deserialize;

#[derive(Deserialize)]
struct CpuSimulation {
    #[serde(default)]
    program: Vec<Vec<[u32; 4]>>,
    radius: f32,
    restitution: f32,
}
fn decode_disks(raw: &[u8]) -> Vec<[f32; 4]> {
    raw.chunks_exact(16)
        .map(|p| {
            std::array::from_fn(|i| f32::from_le_bytes(p[4 * i..4 * i + 4].try_into().unwrap()))
        })
        .collect()
}
use std::io::{self, Read, Write};
use wgpu::*;

#[derive(Deserialize)]
struct CpuIndex {
    tile_width: u32,
    tile_height: u32,
    column_major: bool,
    cell: u32,
}
impl CpuIndex {
    fn build(&self, plan: &Plan, state: &[u8], heads: &mut [u8], links: &mut [u8]) {
        let (w, h, cell) = (self.tile_width, self.tile_height, self.cell);
        assert!(
            matches!(w, 2 | 4 | 8 | 16) && matches!(h, 2 | 4 | 8 | 16) && (2..=8).contains(&cell)
        );
        let tiles = (plan.width.div_ceil(cell) + 2).div_ceil(w);
        heads.fill(0);
        for (i, p) in state.chunks_exact(16).enumerate() {
            let px = f32::from_le_bytes(p[..4].try_into().unwrap());
            let py = f32::from_le_bytes(p[4..8].try_into().unwrap());
            assert!(
                (0.0..plan.width as f32).contains(&px) && (0.0..plan.height as f32).contains(&py)
            );
            let (x, y) = (px as u32 / cell + 1, py as u32 / cell + 1);
            let key = (y / h * tiles + x / w) * w * h
                + if self.column_major {
                    (x % w) * h + y % h
                } else {
                    (y % h) * w + x % w
                };
            let head = &mut heads[4 * key as usize..][..4];
            links[4 * i..4 * i + 4].copy_from_slice(head);
            head.copy_from_slice(&(i as u32 + 1).to_le_bytes());
        }
    }
}

#[derive(Deserialize)]
struct Plan {
    mixed: Option<Mixed>,
    cpu_index: Option<CpuIndex>,
    cpu_simulation: Option<CpuSimulation>,
    width: u32,
    height: u32,
    count: u32,
    cells: u32,
    extra: u32,
    #[serde(default)]
    tree_nodes: u32,
    clear: [f64; 3],
    additive: bool,
    #[serde(default)]
    shapes: bool,
    #[serde(default)]
    shared: bool,
    channel: Option<String>,
    surface_count: Option<i32>,
    #[serde(default)]
    tick: u32,
    #[serde(default)]
    restored: bool,
    #[serde(default)]
    expandable: bool,
    shader: String,
    stages: Vec<(String, u32)>,
}
fn main() -> Result<(), Box<dyn std::error::Error>> {
    let mut input = io::stdin().lock();
    let mut output = io::BufWriter::new(io::stdout().lock());
    let mut size = [0u8; 4];
    input.read_exact(&mut size)?;
    let size = u32::from_le_bytes(size) as usize;
    assert!(size <= 4_194_304);
    let mut header = vec![0; size];
    input.read_exact(&mut header)?;
    let plan: Plan = serde_json::from_slice(&header)?;
    let Plan {
        width,
        height,
        count,
        cells,
        extra,
        ..
    } = plan;
    assert!(
        (1..=250000).contains(&count)
            && width <= 4096
            && height <= 4096
            && cells <= 2 * 2050 * 2050
            && extra <= 128 << 20
    );
    // The parent owns fd 3 and only reads after the status fence.
    let mut surface = if plan.shared {
        let file = std::fs::OpenOptions::new().write(true).open("/dev/fd/3")?;
        let info = file.metadata()?;
        assert!(info.is_file() && info.len() == u64::from(width * height * 4));
        Some(file)
    } else {
        None
    };
    let instance = Instance::new(&InstanceDescriptor {
        backends: Backends::VULKAN,
        ..Default::default()
    });
    let adapter = pollster::block_on(instance.request_adapter(&Default::default()))
        .ok_or("Vulkan unavailable")?;
    let info = adapter.get_info();
    eprintln!(
        "Vulkan {} {} {:?}",
        info.name, info.driver, info.device_type
    );
    if info.device_type == DeviceType::Cpu {
        return Err("hardware Vulkan adapter required".into());
    }
    let mut desc = DeviceDescriptor::default();
    desc.required_features = adapter.features() & Features::TIMESTAMP_QUERY;
    let native = plan.channel.is_some();
    let standard = || pollster::block_on(adapter.request_device(&desc, None));
    #[cfg(target_os = "macos")]
    let (device, queue) = if native {
        iosurface::open(&adapter, &desc)?
    } else {
        standard()?
    };
    #[cfg(not(target_os = "macos"))]
    let (device, queue) = standard()?;
    let limits = device.limits();
    let caps = adapter.limits();
    eprintln!(
        "dispatch {} {} {}",
        caps.min_subgroup_size,
        caps.max_subgroup_size,
        limits
            .max_compute_invocations_per_workgroup
            .min(limits.max_compute_workgroup_size_x)
    );
    let shader = device.create_shader_module(ShaderModuleDescriptor {
        label: None,
        source: ShaderSource::Wgsl(plan.shader.as_str().into()),
    });
    let buffer = |size: u32, usage| {
        device.create_buffer(&BufferDescriptor {
            label: None,
            size: size.into(),
            usage,
            mapped_at_creation: false,
        })
    };
    let storage = BufferUsages::STORAGE | BufferUsages::COPY_DST | BufferUsages::COPY_SRC;
    let state = storage | BufferUsages::VERTEX;
    assert!(plan.tree_nodes <= 87381);
    let scratch = count.max(plan.tree_nodes * 4);
    let buffers = [
        buffer(16, BufferUsages::UNIFORM | BufferUsages::COPY_DST),
        buffer(count * 16, state),
        buffer(count * 16, state),
        buffer(cells * 4, storage),
        buffer(count * 4, storage),
        buffer(scratch * 4, storage),
        buffer(scratch * 8, storage),
        buffer(16, storage),
        buffer(extra, storage),
    ];
    let mut initial = vec![0; count as usize * 16];
    input.read_exact(&mut initial)?;
    queue.write_buffer(&buffers[1 + (plan.tick % 2) as usize], 0, &initial);
    if plan.restored {
        let mut heap = vec![0; extra as usize];
        input.read_exact(&mut heap)?;
        queue.write_buffer(&buffers[8], 0, &heap);
    }
    let entries = (0..9)
        .map(|binding| BindGroupLayoutEntry {
            binding,
            visibility: ShaderStages::COMPUTE,
            ty: BindingType::Buffer {
                ty: if binding == 0 {
                    BufferBindingType::Uniform
                } else {
                    BufferBindingType::Storage {
                        read_only: binding == 1,
                    }
                },
                has_dynamic_offset: false,
                min_binding_size: None,
            },
            count: None,
        })
        .collect::<Vec<_>>();
    let layout = device.create_bind_group_layout(&BindGroupLayoutDescriptor {
        label: None,
        entries: &entries,
    });
    let groups = [false, true].map(|flip| {
        let entries = (0..9)
            .map(|index| BindGroupEntry {
                binding: index as u32,
                resource: buffers[if flip && (index == 1 || index == 2) {
                    3 - index
                } else {
                    index
                }]
                .as_entire_binding(),
            })
            .collect::<Vec<_>>();
        device.create_bind_group(&BindGroupDescriptor {
            label: None,
            layout: &layout,
            entries: &entries,
        })
    });
    let pipeline_layout = device.create_pipeline_layout(&PipelineLayoutDescriptor {
        label: None,
        bind_group_layouts: &[&layout],
        push_constant_ranges: &[],
    });
    let stages = plan
        .stages
        .iter()
        .map(|(name, n)| {
            let pipeline = device.create_compute_pipeline(&ComputePipelineDescriptor {
                label: Some(name),
                layout: Some(&pipeline_layout),
                module: &shader,
                entry_point: Some(name),
                compilation_options: Default::default(),
                cache: None,
            });
            (pipeline, *n)
        })
        .collect::<Vec<_>>();
    let extent = Extent3d {
        width,
        height,
        depth_or_array_layers: 1,
    };
    let format = if native {
        TextureFormat::Bgra8Unorm
    } else {
        TextureFormat::Rgba8Unorm
    };
    let mut targets: Vec<TextureView> = Vec::new();
    #[cfg(target_os = "macos")]
    if let Some(name) = &plan.channel {
        let slots = plan.surface_count.unwrap_or(3);
        if !matches!(slots, 3 | 5) {
            return Err("Invalid IOSurface count".into());
        }
        for i in 0..slots {
            targets.push(
                iosurface::target(&device, extent, name, i)?.create_view(&Default::default()),
            );
        }
        eprintln!("IOSurface");
    }
    let queries = desc
        .required_features
        .contains(Features::TIMESTAMP_QUERY)
        .then(|| {
            device.create_query_set(&QuerySetDescriptor {
                label: None,
                ty: QueryType::Timestamp,
                count: 4,
            })
        });
    let resolve = buffer(32, BufferUsages::QUERY_RESOLVE | BufferUsages::COPY_SRC);
    let texture = device.create_texture(&TextureDescriptor {
        label: None,
        size: extent,
        mip_level_count: 1,
        sample_count: 1,
        dimension: TextureDimension::D2,
        format,
        usage: TextureUsages::RENDER_ATTACHMENT | TextureUsages::COPY_SRC,
        view_formats: &[],
    });
    let view = texture.create_view(&Default::default());
    let add = BlendComponent {
        src_factor: BlendFactor::One,
        dst_factor: BlendFactor::One,
        operation: BlendOperation::Add,
    };
    let attrs = vertex_attr_array![0=>Float32x4,1=>Float32x4];
    let render = device.create_render_pipeline(&RenderPipelineDescriptor {
        label: None,
        layout: None,
        vertex: VertexState {
            module: &shader,
            entry_point: Some("vertex"),
            compilation_options: Default::default(),
            buffers: &[VertexBufferLayout {
                array_stride: if plan.shapes { 32 } else { 16 },
                step_mode: VertexStepMode::Instance,
                attributes: if plan.shapes { &attrs } else { &attrs[..1] },
            }],
        },
        fragment: Some(FragmentState {
            module: &shader,
            entry_point: Some("fragment"),
            compilation_options: Default::default(),
            targets: &[Some(ColorTargetState {
                format,
                blend: plan.additive.then_some(BlendState {
                    color: add,
                    alpha: add,
                }),
                write_mask: ColorWrites::ALL,
            })],
        }),
        primitive: PrimitiveState {
            topology: PrimitiveTopology::TriangleStrip,
            ..Default::default()
        },
        depth_stencil: None,
        multisample: Default::default(),
        multiview: None,
        cache: None,
    });
    let pitch = (4 * width).next_multiple_of(256);
    let read = buffer(
        pitch * height + 256 + 16 * count,
        BufferUsages::COPY_DST | BufferUsages::MAP_READ,
    );
    let [r, g, b] = plan.clear;
    let mut tick = plan.tick;
    let transfer = plan.mixed.as_ref().map(|_| {
        buffer(
            16 * count + extra + 16,
            BufferUsages::COPY_DST | BufferUsages::MAP_READ,
        )
    });
    // State is immutable between cuts. Index-only spans use just its length.
    let mut particles = plan.mixed.as_ref().map(|_| vec![[0f32; 4]; count as usize]);
    let mut shadow = None;
    let mut cmd = [0u8];
    let mut cpu = plan.cpu_simulation.as_ref().map(|spec| {
        assert!(plan.cpu_index.is_none() && plan.stages.is_empty() && !plan.expandable);
        (
            disks::Disks::<false>::new(
                count as usize,
                width,
                height,
                spec.radius,
                spec.restitution,
            )
            .configure(&spec.program.iter().map(Vec::as_slice).collect::<Vec<_>>()),
            decode_disks(&initial),
            vec![[0.; 4]; count as usize],
        )
    });
    let mut scratch_index = plan.cpu_index.as_ref().map(|spec| {
        (
            spec,
            vec![0; cells as usize * 4],
            vec![0; count as usize * 4],
        )
    });
    while input.read_exact(&mut cmd).is_ok() {
        // Only a private warmed candidate receives a fresh bank. Its
        // first visible frame still requires a reversible trial.
        if cmd[0] == 9 {
            let mut stamp = [0; 4];
            input.read_exact(&mut stamp)?;
            tick = u32::from_le_bytes(stamp);
            input.read_exact(&mut initial)?;
            if let Some((_, src, _)) = &mut cpu {
                *src = decode_disks(&initial);
            }
            let mut heap = vec![0; extra as usize];
            input.read_exact(&mut heap)?;
            queue.write_buffer(&buffers[1 + (tick % 2) as usize], 0, &initial);
            queue.write_buffer(&buffers[8], 0, &heap);
            output.write_all(&[0; 16])?;
            output.flush()?;
            continue;
        }
        let trial = matches!(cmd[0], 4 | 8);
        let slot = match cmd[0] {
            8 => Some(0),
            5..=7 => Some((cmd[0] - 5) as usize),
            10..=11 if targets.len() == 5 => Some((cmd[0] - 10) as usize + 3),
            1..=4 => None,
            _ => return Err("Unknown worker command".into()),
        };
        if slot.is_some() != native && !matches!(cmd[0], 2 | 3) {
            return Err("Incompatible Vulkan output".into());
        }
        if cmd[0] == 3 {
            let state_size = 16 * u64::from(count);
            let checkpoint = buffer(
                16 * count + extra,
                BufferUsages::MAP_READ | BufferUsages::COPY_DST,
            );
            let mut enc = device.create_command_encoder(&Default::default());
            enc.copy_buffer_to_buffer(
                &buffers[1 + (tick % 2) as usize],
                0,
                &checkpoint,
                0,
                state_size,
            );
            enc.copy_buffer_to_buffer(&buffers[8], 0, &checkpoint, state_size, extra.into());
            queue.submit([enc.finish()]);
            let slice = checkpoint.slice(..);
            slice.map_async(MapMode::Read, |r| r.unwrap());
            device.poll(Maintain::Wait);
            output.write_all(&[0; 16])?;
            output.write_all(&slice.get_mapped_range())?;
            output.flush()?;
            continue;
        }
        if plan.shapes {
            let mut commands = [0; 34 * 24];
            input.read_exact(&mut commands)?;
            queue.write_buffer(&buffers[8], 0, &commands);
        }
        let flip = (tick % 2) as usize;
        let next = &buffers[2 - flip];
        let mut host_ms = 0.;
        if let Some((simulation, src, dst)) = &mut cpu {
            let start = std::time::Instant::now();
            let impulses = simulation.step(src, dst, false, tick.into())?;
            for (raw, value) in initial.chunks_exact_mut(4).zip(dst.iter().flatten()) {
                raw.copy_from_slice(&value.to_le_bytes());
            }
            queue.write_buffer(next, 0, &initial);
            queue.write_buffer(&buffers[7], 4, &impulses.to_le_bytes());
            device.poll(Maintain::WaitForSubmissionIndex(queue.submit([])));
            host_ms = start.elapsed().as_secs_f32() * 1000.;
        }
        let mut cursor = 0;
        if let Some((spec, read)) = plan.mixed.as_ref().zip(transfer.as_ref()) {
            queue.write_buffer(&buffers[0], 0, &tick.to_le_bytes());
            let start = std::time::Instant::now();
            let bytes = 16 * count as u64;
            let blocks = spec.code.iter().map(Vec::as_slice).collect::<Vec<_>>();
            let src = particles.as_mut().unwrap();
            let mut loaded = false;
            for (cut, &(end, mask)) in spec.cuts.iter().enumerate() {
                let mut copy = device.create_command_encoder(&Default::default());
                if cut == 0 {
                    if trial || plan.expandable {
                        let backup = shadow.get_or_insert_with(|| {
                            buffer(extra, BufferUsages::COPY_SRC | BufferUsages::COPY_DST)
                        });
                        copy.copy_buffer_to_buffer(&buffers[8], 0, backup, 0, extra.into());
                    }
                    copy.clear_buffer(&buffers[7], 0, None);
                }
                if cursor < end {
                    let mut pass = copy.begin_compute_pass(&ComputePassDescriptor::default());
                    pass.set_bind_group(0, &groups[flip], &[]);
                    for (stage, n) in &stages[cursor..end] {
                        pass.set_pipeline(stage);
                        pass.dispatch_workgroups(*n, 1, 1);
                    }
                    cursor = end;
                }
                let fetch = !loaded
                    && blocks[1..]
                        .iter()
                        .enumerate()
                        .any(|(i, b)| mask & (1 << i) != 0 && !matches!(b[0][0], 2 | 5 | 7));
                if fetch {
                    copy.copy_buffer_to_buffer(&buffers[1 + flip], 0, read, 0, bytes);
                }
                // Pack only live inputs. Keep the status fence last so even a
                // span with no external reads has a nonempty mapping.
                let mut used = if fetch { bytes } else { 0 };
                let mut ranges = vec![0..0; spec.offsets.len()];
                let reads = mixed::needed(&blocks, mask);
                for (i, b) in blocks[1..].iter().enumerate() {
                    if reads & (1 << i) != 0 || (mask & (1 << i) != 0 && b[0][0] == 6) {
                        let at = 4 * spec.offsets[i] as u64;
                        let size = 4 * (spec.limits[i] - spec.offsets[i]) as u64;
                        copy.copy_buffer_to_buffer(&buffers[8], at, read, used, size);
                        ranges[i] = used as usize..(used + size) as usize;
                        used += size;
                    }
                }
                copy.copy_buffer_to_buffer(&buffers[7], 0, read, used, 16);
                let fence = queue.submit([copy.finish()]);
                let slice = read.slice(..used + 16);
                slice.map_async(MapMode::Read, |r| r.unwrap());
                device.poll(Maintain::WaitForSubmissionIndex(fence));
                let raw = slice.get_mapped_range();
                let flags = &raw[used as usize..];
                if flags[..4] != [0; 4] || flags[8..] != [0; 8] {
                    drop(raw);
                    read.unmap();
                    cursor = stages.len();
                    break;
                }
                if fetch {
                    for (p, raw) in src.iter_mut().zip(raw[..bytes as usize].chunks_exact(16)) {
                        *p = std::array::from_fn(|i| {
                            f32::from_le_bytes(raw[4 * i..4 * i + 4].try_into().unwrap())
                        });
                    }
                    loaded = true;
                }
                let mut old = vec![vec![]; spec.offsets.len()];
                let mut inputs = vec![std::borrow::Cow::default(); spec.offsets.len()];
                for (i, b) in blocks[1..].iter().enumerate() {
                    let data = || {
                        raw[ranges[i].clone()]
                            .chunks_exact(4)
                            .map(|v| u32::from_le_bytes(v.try_into().unwrap()))
                            .collect::<Vec<_>>()
                    };
                    if reads & (1 << i) != 0 {
                        inputs[i] = std::borrow::Cow::Owned(data());
                    }
                    if mask & (1 << i) != 0 && b[0][0] == 6 {
                        old[i] = data();
                    }
                }
                drop(raw);
                read.unmap();
                let out = mixed::execute::<false>(
                    &blocks,
                    mask,
                    &src,
                    width.max(height) as f32,
                    tick as f32 / 60.,
                    &old,
                    inputs,
                    &mut [0; 5],
                )?;
                for (i, v) in out.iter().enumerate() {
                    if v.is_empty() {
                        continue;
                    }
                    if v.len() > spec.limits[i] - spec.offsets[i] {
                        return Err("invalid pass extent".into());
                    }
                    let mut upload = queue
                        .write_buffer_with(
                            &buffers[8],
                            4 * spec.offsets[i] as u64,
                            BufferSize::new(4 * v.len() as u64).unwrap(),
                        )
                        .ok_or("buffer upload failed")?;
                    for (dst, word) in upload.chunks_exact_mut(4).zip(v) {
                        dst.copy_from_slice(&word.to_le_bytes());
                    }
                }
            }
            device.poll(Maintain::WaitForSubmissionIndex(queue.submit([])));
            host_ms = start.elapsed().as_secs_f32() * 1000.;
        }
        if let Some((spec, heads, links)) = &mut scratch_index {
            let start = std::time::Instant::now();
            let mut copy = device.create_command_encoder(&Default::default());
            let bytes = count as u64 * 16;
            copy.copy_buffer_to_buffer(&buffers[1 + flip], 0, &read, 0, bytes);
            let submission = queue.submit([copy.finish()]);
            let slice = read.slice(..bytes);
            slice.map_async(MapMode::Read, |r| r.unwrap());
            device.poll(Maintain::WaitForSubmissionIndex(submission));
            spec.build(&plan, &slice.get_mapped_range(), heads, links);
            read.unmap();
            queue.write_buffer(&buffers[3], 0, heads);
            queue.write_buffer(&buffers[4], 0, links);
            device.poll(Maintain::WaitForSubmissionIndex(queue.submit([])));
            host_ms = start.elapsed().as_secs_f32() * 1000.;
        }
        queue.write_buffer(&buffers[0], 0, &tick.to_le_bytes());
        let mut enc = device.create_command_encoder(&Default::default());
        if (trial || plan.expandable) && plan.mixed.is_none() {
            let backup = shadow.get_or_insert_with(|| {
                buffer(extra, BufferUsages::COPY_SRC | BufferUsages::COPY_DST)
            });
            enc.copy_buffer_to_buffer(&buffers[8], 0, backup, 0, extra.into());
        }
        if cpu.is_none() && scratch_index.is_none() {
            enc.clear_buffer(&buffers[3], 0, None);
        }
        if cpu.is_none() && plan.mixed.is_none() {
            enc.clear_buffer(&buffers[7], 0, None);
        }
        {
            let mut pass = enc.begin_compute_pass(&ComputePassDescriptor {
                label: None,
                timestamp_writes: queries
                    .as_ref()
                    .map(|query_set| ComputePassTimestampWrites {
                        query_set,
                        beginning_of_pass_write_index: Some(0),
                        end_of_pass_write_index: Some(1),
                    }),
            });
            pass.set_bind_group(0, &groups[flip], &[]);
            for (stage, n) in &stages[cursor..] {
                pass.set_pipeline(stage);
                pass.dispatch_workgroups(*n, 1, 1);
            }
        }
        {
            let mut pass = enc.begin_render_pass(&RenderPassDescriptor {
                color_attachments: &[Some(RenderPassColorAttachment {
                    view: slot.map_or(&view, |i| &targets[i]),
                    resolve_target: None,
                    ops: Operations {
                        load: LoadOp::Clear(Color { r, g, b, a: 1. }),
                        store: StoreOp::Store,
                    },
                })],
                timestamp_writes: queries.as_ref().map(|query_set| RenderPassTimestampWrites {
                    query_set,
                    beginning_of_pass_write_index: Some(2),
                    end_of_pass_write_index: Some(3),
                }),
                ..Default::default()
            });
            pass.set_pipeline(&render);
            pass.set_vertex_buffer(
                0,
                if trial {
                    buffers[1 + flip].slice(..)
                } else {
                    next.slice(..)
                },
            );
            pass.draw(0..4, 0..if plan.shapes { 33 } else { count });
        }
        enc.copy_buffer_to_buffer(&buffers[7], 0, &read, 0, 16);
        if let Some(q) = &queries {
            enc.resolve_query_set(q, 0..4, &resolve, 0);
            enc.copy_buffer_to_buffer(&resolve, 0, &read, 16, 32);
        }
        let snapshot = cmd[0] == 2;
        if snapshot {
            enc.copy_buffer_to_buffer(next, 0, &read, 256, 16 * count as u64);
        } else if slot.is_none() {
            enc.copy_texture_to_buffer(
                texture.as_image_copy(),
                TexelCopyBufferInfo {
                    buffer: &read,
                    layout: TexelCopyBufferLayout {
                        offset: 256,
                        bytes_per_row: Some(pitch),
                        rows_per_image: None,
                    },
                },
                extent,
            );
        }
        let submission = queue.submit([enc.finish()]);
        let rollback;
        let slice = if slot.is_some() {
            read.slice(..48)
        } else {
            read.slice(..)
        };
        slice.map_async(MapMode::Read, |r| r.unwrap());
        device.poll(Maintain::WaitForSubmissionIndex(submission));
        {
            let bytes = slice.get_mapped_range();
            let mut profile = [0u8; 8];
            if queries.is_some() {
                for (i, pair) in bytes[16..48].chunks_exact(16).enumerate() {
                    let a = u64::from_le_bytes(pair[..8].try_into()?);
                    let b = u64::from_le_bytes(pair[8..].try_into()?);
                    let ms = b.saturating_sub(a) as f32 * queue.get_timestamp_period() / 1e6;
                    let ms = if i == 0 && cpu.is_some() {
                        host_ms
                    } else if i == 0 && ms > 0. {
                        ms + host_ms
                    } else {
                        ms
                    };
                    profile[4 * i..4 * i + 4].copy_from_slice(&ms.to_le_bytes());
                }
            }
            if !plan.shared || snapshot {
                output.write_all(&bytes[..16])?;
            }
            rollback = trial || bytes[8..16] != [0; 8];
            if snapshot {
                output.write_all(&bytes[256..256 + 16 * count as usize])?;
            } else if slot.is_some() {
                // Only the small status and timestamps cross the pipe.
            } else {
                let target: &mut dyn Write = if let Some(file) = &mut surface {
                    use std::io::Seek;
                    file.rewind()?;
                    file
                } else {
                    &mut output
                };
                if pitch == width * 4 {
                    target.write_all(&bytes[256..256 + (pitch * height) as usize])?;
                } else {
                    for row in bytes[256..]
                        .chunks_exact(pitch as usize)
                        .take(height as usize)
                    {
                        target.write_all(&row[..4 * width as usize])?;
                    }
                }
            }
            if plan.shared && !snapshot {
                output.write_all(&bytes[..16])?;
            }
            if !trial && !snapshot {
                output.write_all(&profile)?;
            }
            output.flush()?;
            if !rollback && bytes[0..4] != [0; 4] {
                break;
            }
        }
        read.unmap();
        if rollback {
            if let Some(backup) = &shadow {
                let mut enc = device.create_command_encoder(&Default::default());
                enc.copy_buffer_to_buffer(backup, 0, &buffers[8], 0, extra.into());
                queue.submit([enc.finish()]);
            }
            if !plan.expandable {
                shadow = None;
            }
        } else {
            if let Some((_, src, dst)) = &mut cpu {
                std::mem::swap(src, dst);
            }
            tick = tick.wrapping_add(1);
        }
    }
    Ok(())
}
