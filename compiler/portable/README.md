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
MoltenVK renders directly into three or five private BGRA IOSurfaces imported
with `VK_EXT_metal_objects`. Hush receives their Mach send rights once
and passes completed frames to the selected presenter. Each slot stays
unavailable until the presenter releases it. WebGPU encodes compute and rendering in one
submission, validates the status and copies the GPU texture for presentation. The vertex stage reads the GPU output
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

## GPU plan selection

Enable **Auto** to watch the running particle preview or click **Optimize**
to compare immediately. Private devices replay a snapshot on the active
adapter while the original continues simulating and drawing. This temporarily
requires memory for seven to thirteen additional simulations depending on the
available candidates. Scans and indirect dispatch stay fixed.

- The linked grid uses 64, 128 or 256 threads per workgroup.
- The halo grid adds a border of empty cells. Without pair forces it
  walks nine lists in parallel. If the cell width is an exact multiple
  of the contact diameter, it subdivides each cell into diameter-sized
  bins. Every possible contact remains within the 3 × 3 neighborhood.
- The bucket grid interleaves two IDs per padded cell. An evicted ID
  heads a linked overflow chain so crowded cells retain all candidates.

The initial halo and bucket plans use 128 threads. They fuse the body and graph
velocity update into grid insertion when it does not need a neighbor
sum. With pair forces, both retain the logical cell size and apply the
kick after neighbor accumulation. Physical indexes are scratch data.
State comparisons still use stable owner order.

The first five plans profile the available layouts and widths. The median
of the last three warmup timestamps picks the faster spatial layout and
the faster of 64 and 256 linked threads. The compiler combines them in a
sixth WGSL plan, adjusting both dispatch counts and workgroup sizes.
If that plan is already active, its other width is tested. The new plan
catches up to the same warmup checkpoint before timing starts.

### Spatial plans

The [placement example](../examples/placement/Canvas.md) adds four
competitors to the nine described below. The model chooses independent
tile dimensions from 2, 4, 8 and 16, row or column order within a tile,
and a workgroup width of 64, 128 or 256 for velocity preparation. Tiles
cover the padded grid, including unused cells at the right and bottom.

- `tiled` inserts particles and computes velocities in one GPU kernel.
- `split` prepares velocities in a separate GPU dispatch before insertion.
- `cpu-index` constructs the same one-based chains from the committed
  particle bank on the host, then dispatches velocity preparation on the GPU.
- `cpu-simulation` keeps two host banks and runs the full disk
  step on the CPU. It rebuilds a padded grid with cells one diameter wide,
  uses the same stable-ID tie break and 512-visit bound, and uploads the
  new vertex bank. Trial steps leave the committed bank untouched.

The [weighted example](../examples/weighted/Canvas.md) adds three mixed
candidates and a full CPU candidate to the seven standard plans. The compiler lowers the same typed
collection ranges, body and pair force registers and indexed kernel passes
to `host_program` for all three backends. Mass ramps use the local particle
index. Pair forces retain the logical cutoff and use 1/4096 fixed-point
sums. Independent searches can refine coarse bins without changing contact
distance. See [supported operations](../REFERENCE.md#variable-masses-forces-and-compute-passes).

[Per-pass placement](../REFERENCE.md#per-pass-cpu-and-gpu-placement)
uses compiler-derived dependency masks. The portable lowerer records the
dispatch interval and output offset of each pass. A mixed plan omits the
selected dispatches, executes the selected register blocks against the
current frame and uploads their outputs before GPU consumers run.
GPU producers are fenced before each CPU segment. Queue
execution updates both the pending heap and the output vector field.
The four-target [SIMD walk](src/gravity.rs) uses NEON in native arm64
workers. WebGPU workers use the same Rust walk compiled to WebAssembly
SIMD128. They copy private inputs to a reusable linear memory bank.
The bundled `gravity.wasm` needs no local toolchain. To rebuild it from
the repository root, install `rustup target add wasm32-unknown-unknown`
and run `npm run build:gravity`. The scalar evaluator handles unmatched
programs, partial packets and platforms without the corresponding SIMD
support.

WebGPU packs producer status and the required input slices into one
reusable staging buffer per device. Scan, scatter and split need no
particle stream. A heap update still imports the previous owner rows.
Vulkan reuses immutable particle data across CPU spans in one frame and
writes outputs directly into queue staging. Full checkpoints are separate
from these transfers.

Traversal candidates must also pass a one-frame checkpoint and cost probe. Both include the transfer and synchronization time. Reversible
trials copy the original heap before any host writes.

CPU indexing includes state readback and index upload on WebGPU and
Vulkan. Full CPU simulation includes the vertex upload and completion
fence. Metal uses shared buffers. Rendering stays on the GPU and is timed
separately. All scratch data can be reconstructed from the checkpoint.

For this comparison, the portable shaders round products before sums and
use binary32 significand arithmetic for distance and normalization.
This prevents relaxed shader arithmetic from changing the trajectory.
The Metal CPU implementation uses fused multiply-add to match Metal.
The portable comparison checks six exact checkpoints per implementation
against the active plan on the same backend. Cross-backend trajectories
can still differ. Restoration verifies the saved tile, kernel and
processor choices before applying a winner.

### Model-generated collision searches

The optional [GPU candidates section](../REFERENCE.md#optimize-a-live-canvas)
adds `compact` and `wide` to the comparison. In each proposal the model
assigns priorities from 0 to 8 to the nine cells in row-major order.
Lower numbers run first. Equal priorities keep row-major order. The model
selects a batch width of 1–3 or 4–8 respectively. Each batch follows one
link per cell per iteration until every chain in that batch is exhausted.
The next batch then starts. The traversal shares one nearest-neighbor
result and the 512-visit limit across all batches.

The compiler verifies coverage and emits separate loops for each batch in
Metal and WGSL. Only typed indices enter the shader. Check `traversals` in
the graphics IR and comparison report for the exact batches. Each candidate
uses the padded grid and 128 threads. Both must pass the same replay checks
as the standard plans. If a model plan becomes the control, the linked
128-thread plan returns to the comparison in its place. Restoration checks
the schedules against the project before using a saved result.

### Hardware and occupancy

The seventh candidate uses the committed positions at the tuning tick.
Hush counts occupied cells, singletons, peak occupancy and particles in
cells with at least three occupants. When at least half the particles are
in those crowded cells it tries the halo grid. When at least 80% are
alone it tries linked lists. Otherwise it tries inline buckets.

For example, `halo-64x256` uses 64 threads for neighbor search and 256
for partitioning and collision updates. With a fixed subgroup size, the
compiler targets two subgroups for halo search or four for other layouts.
If the API reports a range or no subgroup size, the pilot chooses the
search width. The compiler filters widths by the device's workgroup
limits. Streaming stages favor large groups from 32,768 particles up,
and small groups below that, using a different width from search. If
this split is already active, the challenger reverses the widths.

The report records the measured profile and proposed plan. Hardware
and occupancy guide the search. Only a verified measured gain can win.

The [comparison](tuning.mjs) checks canonical particle, record and link
state after four warmup ticks and each of five 20-step rounds. It rotates
execution order. Alongside compute timings it records wall time through
render completion, including WebGPU pixel readback for native display.
Private trials do not put frames on screen. The median of the five
frame-ready p95s must fit 16.67 ms and stay within 0.25 ms of the control.
If the last live window had at least two gaps over 25 ms or a p95 over
100 ms from submission to display, a candidate must also cut frame-ready
p95 by 5%. The fastest
variant must beat the active plan in four rounds, reduce median round
mean by at least 5% and avoid increasing median p95. Missing timestamps,
a device failure, heap growth during replay or unequal state leave the
active device in place. A winner is warmed on the replay snapshot, then
updated to the current tick. It must pass a reversible trial and checkpoint
comparison before promotion.

Hush atomically saves the winning decision and round timings in the
project under `.hush/gpu-plan-vulkan.json` or `.hush/gpu-plan-webgpu.json`.
The next preview checks the graphics IR, schema, generated shader, host
and runtime versions, adapter and timing criteria. It regenerates the
winner locally and repeats the reversible trial at tick zero. A failed
trial, damaged file or mismatch leaves the default plan active. If a
write fails the preview reports a session-only promotion. Delete the
corresponding file to reset the preference while the preview is closed.

The plan survives checkpoint restore, heap growth and unchanged graphics
reloads. Opening a preview still starts from the seed. Use **Restore**
to resume simulation state from the separate particle checkpoint.

### Runtime adaptation

**Optimize** also enables [adaptive monitoring](adaptive.mjs) for the
preview. Restoring a saved plan enables it again. The controller uses
non-overlapping windows of 60 valid GPU simulation timings.

On native panels, Metal, Vulkan and WebGPU also sample the last 60
completed presentation intervals, leaving eight frames for in-flight work.
A sustained increase of two or more long gaps per window or over one
refresh of extra p95 queue latency for three windows triggers rollback
with a prior plan, otherwise a new comparison. Missing samples and pauses
of 250 ms or more are ignored. Without a prior display sample the long-gap
threshold is two. The compute controller reacts
after three consecutive window medians exceed a reference by both 30%
and 1 ms. A slowdown against the preceding plan's benchmark takes
priority and rolls back one promotion. Otherwise, drift from the first
live median triggers a fresh comparison. The controller also tracks
collision impulses per particle from the existing frame counters. A change
in either direction exceeding both 0.02 impulses per particle and 50% of
the reference rate for three windows triggers retuning even at constant
GPU cost. Full occupancy is sampled only when comparing plans. Before the first comparison, a scheduled review is due after 600
samples. A completed comparison or rollback starts the normal 3,600-sample
review period. Native WebGPU defers a new background benchmark while
p95 step time through readback exceeds 10.5 ms, leaving one quarter of
a 60 Hz frame for replay and 2 ms for handoff. The controller remembers
the trigger and checks again after each 60-sample window. Sustained high
load can defer a search indefinitely. Manual comparisons and automatic
rollback to a verified predecessor bypass this delay. Only one
comparison runs at a time. The preview drains queued frames for handoff,
copies the latest state into the warmed candidate, then tests a reversible
step and checks the restored bytes before switching. The benchmark
snapshot never replaces the current simulation. Reload or growth can
cancel an outstanding comparison. A rollback runs
the same device trial and byte comparison before committing and records
the previous plan as active for the next launch. WebGPU keeps one previous device after promotion. A subsequent
migration releases it. If the device is absent, Hush prepares a replacement
while the current plan keeps stepping. Heap-only rollbacks copy the particle
bank and the span containing the heap rows, omitting unrelated scratch space. On native
displays it submits the last validated frame once, overlapping its display
with the live checkpoint transfer and trial. A failed trial keeps the
original device. The native path stages checkpoint copies in the frame
commands and maps pixels alongside status. The trial retains the next
particle bank, heap and image privately. On fixed-size WebGPU plans,
the native preview overlaps up to five lead-in steps with delivery, allowing
one upload in flight to cover the checkpoint comparison. This can raise
request latency briefly. After commit, the next live
step consumes that result once. A snapshot or rebase discards it.
After rollback or a
comparison with no improvement, the controller waits 1,800 samples.
GPU contention can also raise these timings. A slowdown is a trigger,
not proof of its cause.

Set `HUSHC_OPTIMIZE=1` in the backend test to compare plans before
measuring frame delivery. The reports include the adapter, round times,
and a null winner when the baseline is retained.
With an actual WebGPU promotion and native presentation,
`HUSHC_LIVE_ROLLBACK=1` injects a slow compute sample for the first 180
paced frames. The test checks for a persisted rollback, uninterrupted ticks
and no skipped refreshes from detection through two post-switch frames.

## Frame pacing

### Native presentation on macOS

After `npm run build:metal`, particle previews use a [native display thread](../../desktop/presentation.h)
and two drawables. The native thread moves idle time before frame
sampling, up to 7.5 ms for Vulkan or 6 ms for Metal's independent fixed-step
clock. It shortens the wait when a frame arrives late. Queued work and shutdown interrupt the wait.
For fixed-size WebGPU particles, one validated upload may overlap the next
simulation. The native thread predicts the next start from the last
displayed serial and timestamp, falling back to the drawable acquisition
phase. The renderer deducts time spent on IPC before waiting. A slow
step brings the next request forward by up to 3 ms. This reserve decays
by 0.25 ms per fast frame. The renderer drains
outstanding delivery on pause, migration, or the last step of a run.
The normal pacing delay is suspended during rollback preparation. The IOSurface pools still allow five source
slots up to 1920 × 1080 and three above that size, independent of the
display queue limit.
A CAMetalLayer sits over the canvas and leaves
window controls and input in Electron. On displays reporting up to 60 Hz the layer uses ordinary synchronized
presentation. Faster or unknown rates also use Metal's minimum presentation
duration of one 60 Hz period. The actual
display refresh rate determines when it appears. A 59.94 Hz display takes
about 16.683 ms per refresh even when no refresh is missed.

Metal and Vulkan send IOSurfaces. Chromium WebGPU renders opaque velocity-colored
particles into an R8Uint texture with one index for the background and
two for the particle colors. It reads each row with 256-byte alignment.
Hush expands the indices into a reusable BGRA surface using the checked
graphics IR. At 1280 × 720 and 60 FPS, this reduces pixel traffic over
IPC from 221 to 55 MB/s. Other renderers including gradients and additive
blends keep full-color output. Each buffer remains leased until its blit
completes. Frames stay ordered across a plan switch. The verification
harness reports `requestToDisplayMs` by adding the producer interval to
the native queue-to-display interval. Metal starts at the preview frame
request, Vulkan and WebGPU at step submission. The end is the drawable's
presentation timestamp. This is not an input-to-photon measurement.
The preview FPS readout measures producer throughput.
Private Metal replays and live Vulkan and WebGPU comparisons use a soft
budget of one quarter of a 60 Hz period and at most six submissions per
window. Metal estimates the next step from the previous simulation timing
on its independent worker clock. The portable backends estimate compute
plus rendering cost, defer near the next expected live completion and
count these waits in `deferrals`. When live samples go stale, replay can
continue on independent windows. These delays are outside the GPU samples.
A single expensive dispatch can exceed the budget. Device setup, comparison
of checkpoints and plan handoff also take time.
If a full drawable pool cycles without a positive presentation timestamp
(for example, while the screen is locked), the native thread limits
offscreen submissions to 60 Hz until presentation resumes. Offscreen
completion times cannot establish visible cadence.

### Electron presentation

Set `HUSHC_NATIVE_PRESENT=0` to use the canvas path. This is also the
fallback when the native addon is unavailable. A [shared scheduler](pacing.mjs) holds completed work until the next
60 Hz presentation deadline, allowing time for the measured cost of
drawing. Particle previews can queue one validated frame ahead. Vulkan
uses separate slots while WebGPU orders the canvas copy before recycling
the render texture. A growing heap uses serial steps until expansion
finishes. The preview drains queued work before pause, save or reload
and bounds catch-up after a stall. Pause, visibility changes and build reloads reset
the clock. Background plan promotions retain the running clock. Native Metal uses the same timer before IOSurface handoff
for running particle previews. Its simulation keeps a separate fixed
clock and checks for pending frame requests between ticks. The presenter
uses an asynchronous Metal completion handler. Rebuilt native particle workers can blit
vertices directly to shared Metal memory. A completion fence protects
the transfer. Older builds retain the copied stream. Portable previews read back status and
optional GPU timestamps. Explicit snapshots also read simulation state.

A live promotion uses the time before the next deadline for a reversible
trial. The trial renders the current particle bank while testing the next
step. Vulkan queues its IOSurface for the normal presentation call. WebGPU
finishes the copy on a detached canvas before replacing the visible one.
A warmed Metal worker can immediately service the next tick when its
predecessor already presented the checkpoint. The scheduler reserves
2.5 ms for jitter on the switch and the following frame, then gradually
returns to the display phase. Simulation time still advances by one fixed
step per tick. OS scheduling and GPU contention can exceed this margin.

All three previews sample Chromium animation timestamps and steer their
60 Hz deadlines toward a refresh, leaving 2 ms for composition. Phase
correction is bounded to 0.35 ms per frame. Stale or absent callbacks
fall back to the monotonic timer. This is predictive scheduling.
Chromium and the OS still control scanout.

On macOS, Metal and Vulkan can use the native addon's asynchronous
Mach timer for fractional deadlines. WebGPU stays in Chromium and uses
the task scheduler when available. Each path measures timer overshoot
separately from presentation cost. Timers and the OS can still wake late.
Live tuning captures the drained tick before the presentation wait.
Checkpoint restoration validates the initialization parameters but skips
generating random starting positions that will be replaced by saved data.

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
