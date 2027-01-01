# Vulkan and WebGPU previews

In Hush, build [Two interacting gases](../examples/forces/Canvas.md).
Choose **Preview with Vulkan** or **Preview with WebGPU** from the Workbench
command palette. Chat accepts `/hushc preview vulkan` and
`/hushc preview webgpu`. Pause or close each window independently.

The default preview uses the native live session. Portable windows start
from the verified build's seed. Each particle window owns its own clock.
Use **Save** to atomically replace the project's `.hush/particles.snapshot`.
Use **Restore** in another backend to continue from that tick. Pause
first to inspect the exact restored frame. Map previews restart from seed.
Shape windows consume the live application's draw stream. Pausing a shape
window stops its display requests and leaves the application running.

## Particle sessions and live builds

- To move from Metal, **Save and stop** the native session, then choose
  **Export stopped session to GPU checkpoint** in Workbench. In the
  portable window click **Restore**.
- To return, click **Save**, stop any native session, then choose
  **Import GPU checkpoint to native session**. Start or resume opens
  the published build paused. Hush chat also accepts `/hushc gpu-export`
  and `/hushc gpu-import`. Each command replaces the destination. The
  native worker checks exact restoration and a scratch step before
  committing a session. Import and export require the native live lock.
- Build edits in Hush and click **Reload build**, or enable **Follow builds**
  for automatic reload after successful Hush builds. For external CLI builds
  use the button. Reload keeps the current tick and pause state. A separate
  Vulkan worker or WebGPU device tries the new pipelines and rolls back its
  trial step before taking over. Incompatible layouts or a failed trial
  leave the previous preview active. This does not revert project files.

The exchange file uses the native `--snapshot` format for the standard
single-row `seconds` particle canvas. The compiler emits one schema for
both runtimes. Records are stored by owner, references use logical IDs,
and transient workspaces are recreated. The file is a raw snapshot.
Only the native session wrapper carries a checksum. Portable ticks use
32 bits. Transfer requires compatible collections, fields and links.
Reload also requires matching canvas dimensions. Rendering can diverge
after transfer because GPU floating-point operations differ.

## Requirements

WebGPU uses Electron's hardware adapter. Vulkan uses the optional
`hushc-vulkan` worker, built with Cargo on first use. A Vulkan loader and
hardware driver are required. On Apple Silicon install them with
`brew install molten-vk vulkan-loader`. Hush detects the Homebrew driver
and respects an existing Vulkan driver selection. MoltenVK translates Vulkan
to Metal. Electron may use Metal underneath WebGPU on the same machine.
Native stateful compilation and verification still require macOS and Metal.

## Execution

Both paths read the checked pass emitted by `hushc inspect PROJECT --gpu-schema`.
[Lowering](lower.mjs) emits WGSL from typed operands and a dispatch schedule.
Vulkan uses wgpu and SPIR-V. On macOS with the Hush native bridge,
MoltenVK renders directly into three private BGRA IOSurfaces imported
with `VK_EXT_metal_objects`. Hush receives their Mach send rights once
and shares completed frames with Chromium. Each slot stays unavailable
until Chromium releases it. WebGPU encodes compute and rendering in one
submission, validates the status and copies the GPU texture to the canvas. The vertex stage reads the GPU output
buffer on both paths. A failed adapter or kernel stops the preview.

The kernels cover map dispatch, collection forces, grid collisions,
mesh transfer, Morton ordering, hierarchical gravity, indexed kernels,
arenas, queued updates, cyclic records, typed functions, convergence and
tracing collection. Rectangles and disks share an instanced quad renderer.
Dispatches are ordered. Portable graph passes use a bounded storage arena
of up to 128 MiB. Pools and links start at their declared initial extents.
While expansion is possible, a device copy protects the committed heap.
GPU counters report insufficient capacity, the host restores owner-ordered
state into a larger arena, and the same tick runs again. Growth can pause
presentation while pipelines are rebuilt. The limit applies per arena.
Shadow buffers and candidate devices need additional memory. Sparse traversal applies the split predicate to a dense
Morton hierarchy. Queue and indirect work use guarded dispatches.
Indirect scheduling remains backend specific.
Floating-point differences can accumulate after repeated collisions.

## Frame pacing

A [shared scheduler](pacing.mjs) holds completed work until the next
60 Hz presentation deadline, allowing time for the measured cost of
drawing. Particle previews can queue one validated frame ahead. Vulkan
uses separate slots while WebGPU orders the canvas copy before recycling
the render texture. A growing heap uses serial steps until expansion
finishes. The preview drains queued work before pause, save or reload
and bounds catch-up after a stall. Pause, visibility changes and transactional swaps reset
the clock. Native Metal uses the same timer before IOSurface handoff
for running particle previews. Its simulation keeps a separate fixed
clock and checks for pending frame requests between ticks. The presenter
uses an asynchronous Metal completion handler. Rebuilt native particle workers can blit
vertices directly to shared Metal memory. A completion fence protects
the transfer. Older builds retain the copied stream. Portable previews read back status and
optional GPU timestamps. Explicit snapshots also read simulation state.

All three previews sample Chromium animation timestamps and steer their
60 Hz deadlines toward a refresh, leaving 2 ms for composition. Phase
correction is bounded to 0.35 ms per frame. Stale or absent callbacks
fall back to the monotonic timer. This is predictive scheduling.
Chromium and the OS still control scanout.

The scheduler tracks recent GPU cost, variability and presentation
jitter. It can start presentation up to 2 ms earlier under pressure
while preserving simulation time and solver quality. When supported,
the preview shows a smoothed estimate of GPU milliseconds per frame.
Hover over the frame rate for timing details. For WebGPU the final
canvas copy is fenced by the next ordered status read or by an explicit
queue drain when the stream ends.
Timestamp precision varies by driver. A zero render duration on MoltenVK
does not establish that rendering was free. Use frame intervals for
comparisons across APIs.

Run `npm run build:metal` after changing the native addon. To compare
the macOS Vulkan pixel fallback, set `HUSHC_VULKAN_READBACK=1` before
starting Hush. This uses an unlinked file on fd 3. Other platforms
stream RGBA over stdout. Both paths incur readback and IPC costs.

For hierarchical forces, a compute pass prepares the first child and
next node after each subtree, along with its moments. Traversal follows
these indices in Morton order. The cache borrows the neighbor and
velocity buffers until collision processing starts. Those buffers are
sized for the largest tree or the particle count, whichever needs more
space. Checkpoints omit these temporary values.

## Standalone relocation

The optional Rust adapter and browser adapter also expose a separate
[WGSL relocation kernel](src/relocate.wgsl) for resizing standalone pools.

### Storage contract

Use the record stride from the flattened IR schema, including the age
word. The source begins with a zero row, then physical rows, then one
handle per logical owner. Each handle is a one-based slot or zero.
The destination also reserves scratch space for the allocator. The Rust
adapter shares [the tracing collector](../src/application/heap_runtime.rs)
with the generated runtime. Use synchronized views or staging buffers
when storage cannot be mapped directly.

Pass the original source buffer, old and requested row capacities and
a handle table with unreachable owners zeroed to `relocate`. Each live
owner receives a unique packed destination slot. References and edges
contain logical owners and require no rewriting. The command reads the
source and writes a fresh pending bank. Retain the old bank until command
completion and validation succeed. Recreate bindings for the new bank.

## Checks from the checkout root

```sh
CARGO_TARGET_DIR=compiler/target/portable cargo run --locked --manifest-path compiler/portable/Cargo.toml
node_modules/.bin/electron tools/tests/hushc_webgpu.mjs
```

The first check requires a Vulkan loader and driver and prints the adapter
type. Software Vulkan drivers exercise correctness only. The second
requires WebGPU in Electron. Both grow three rows to five, drop one
owner, relocate the tail, then read back every destination word.
The optional crate keeps wgpu out of the regular hushc installation.
