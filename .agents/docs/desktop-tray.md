# Desktop tray mode

Hush starts in the tray by default with `npm run devtop`, `npx electron .`
after a web build, and packaged releases. The setting lives in
[`desktop/config.js`](../../desktop/config.js). Smoke launches use their normal
test window, regardless of tray settings.

## Panel behavior

- The panel loads on first open, or hidden at startup when sessions need recovery. On Windows the panel does not get a taskbar button.
- Atlas and full session windows stay open when focus changes. On macOS, Hush
  appears in the Dock and Cmd-Tab while any of these windows are open, then
  returns to tray-only mode when the last one closes.
- On macOS and Windows, clicking the icon opens the panel near it, within that
  display's usable area. Right-click the icon for the native menu.
- On Linux, choose **Open panel** from the native tray menu. Linux needs a desktop
  tray host. Electron doesn't expose Linux tray-icon coordinates, so Sundown
  uses the pointer as an anchor on X11 and leaves placement to the compositor
  in a Wayland session.
- Clicking away or pressing Escape hides the panel without discarding its state.
  If the panel is closed, the tray stays active and the next open creates it again.
  The native menu's **Quit** action exits the app.

## hushc Workbench

The main panel footer opens **hushc Workbench** directly alongside model
usage and settings. The Projects footer shares its existing row between **Add project** and
**hushc Workbench**. Right-clicking the tray also opens the Workbench.
The frameless window follows Atlas with draggable header space and
minimize, maximize/restore and close buttons on the right. Closing uses the
normal unsaved-change prompt. The singleton window uses a sandboxed preload and a window-scoped IPC
handler. New folders join the existing project list without moving the
active chat. The renderer refreshes that list on opening Projects.
Both footer shortcuts use the terminal icon with the **Workbench** tooltip.
`npm run workbench` opens the window on launch. The desktop main process
starts one background Cargo install on macOS and Linux using Hush’s own
compiler sources. Packaged builds keep the target directory in user data.
Workbench and compiler commands await the same job. Set `HUSHC_BIN` to
skip automatic installation. Run
`npm run test:workbench` after building the compiler to test Tidepool and a custom brief,
edit conflicts, assembly inspection, history rollback and preview controls.

Workbench and Preview share `desktop/gateway_window.js` and
`desktop/gateway_window.css`. Each window handles its own controls through
its scoped IPC channel. Closing Preview leaves the session running.

## Live applications

The native **Live applications** submenu uses the selected checkout and
all active Gateway compiler sessions. It shows the verified artifact and
pause state. Menu actions use the same serialized supervisor requests as
chat and preview. macOS and Windows rebuild the menu on right-click.
Linux refreshes its installed menu after project and session changes.
Run `node_modules/.bin/electron tools/tests/hushc_preview.mjs` with a built
debug compiler to exercise native menu actions and compare restored pixels.

### Native surfaces and graphics integration

For a new desktop session, `LiveCompiler` creates a private file, unlinks
it and passes the open descriptor as fd 3 through `hushc live`. The file
is sized for the maximum canvas. Only the active worker writes to it,
using a shared mapping of the actual frame size. A `surface` request
produces tightly packed opaque RGBA8 in top-left row order. The supervisor
returns the artifact ID, dimensions, tick and pause state over the control
channel. The gateway finishes its positioned read before the next request
can overwrite the slot. Electron IPC copies the resulting frame to the
sandboxed canvas. There is one outstanding draw per visible panel.
GPU handles and pixel buffers stay outside application checkpoints.
The graph’s `surface_version` selects this path per artifact, including
after rollback. Preserve the legacy `frame` path for earlier workers.

To test the English sandbox, run a local Qwen server on port 18085, build
the debug compiler and run the following from the repo root. The FPS
threshold is opt-in because refresh rates and machine loads vary.

```sh
HUSHC_PREVIEW_MODEL=qwen2.5-coder-3b HUSHC_JSON_MODE=1 \
HUSHC_SOURCES="$PWD/tools/tests/hushc_sandbox_sources.json" \
HUSHC_PREVIEW_FIXTURE=compiler/examples/sandbox HUSHC_SURFACE_TEST=1 \
HUSHC_MIN_FPS=58 node_modules/.bin/electron tools/tests/hushc_preview.mjs
```

**Metal and IOSurface.** Run `npm run build:metal` on macOS and add
`HUSHC_METAL_TEST=1` to the sandbox command above. Without that flag
the test exercises CPU presentation. The Metal test requires the GPU path,
compares every paused RGBA byte with an independent CPU render, exercises
restart and reload, then downgrades to CPU without replacing the worker.

The compiler’s `ir::graphics::Pass` binds a BGRA8 target and an instance
buffer to a clear and an ordered sequence of rectangles and disks. Native
collections lower to `scene_draw` via the existing register IR. Ordinary
canvases reuse their checked row callbacks. The graph retains the pass as
`graphics/preview`. Bounds are 32 rows, 16 fields and 33 primitives. Larger
ordinary canvases remain on the CPU renderer. The worker writes a clear
and clipped draw records to fd 3. Each record is six little-endian i32s
(op, x, y, right or radius, bottom or zero, RGB). No worker-supplied shaders
or pointers cross the process boundary.

`desktop/metal_preview.mm` owns the fixed instanced pipeline and
[IOSurface-backed Metal targets](https://developer.apple.com/documentation/metal/mtldevice/maketexture%28descriptor%3Aiosurface%3Aplane%3A%29)
in Electron’s main process. A Metal completion handler resolves the frame promise via a Node-API thread-safe function.
`gateway_metal.js` imports the [process-local handle](https://www.electronjs.org/docs/latest/api/structures/shared-texture-handle)
using Electron’s experimental [sharedTexture API](https://www.electronjs.org/docs/latest/api/shared-texture).
The isolated preload draws the VideoFrame and releases both references.
The Electron presenter uses up to three slots. Reuse requires the all-references-released
callback. Closing drains transfers before destroying the window. Set
`HUSHC_CPU_PREVIEW=1` to bypass this path in normal desktop runs.

**Compute preview.** The graph binds `buffer/instances` to `compute/map`
and then `graphics/preview`. The native clock publishes a `compute` header
with a word count. The first 12 little-endian u32s encode instance count,
size, blend, two RGB endpoints, three register bindings, instruction count,
clear RGB, workgroup width and f32 time bits. Three words per instruction
carry the opcode and two operands. Bits 4 and 5 mark f32 immediates.
Both the compiler and the Node-API bridge check register bounds before
dispatch. Each slot reuses its own output buffer. The compute and point
encoders run in order in one command buffer. Running compute previews
keep one request pending against the worker's fixed clock.

With the same local model server and Metal build as above, run

```sh
HUSHC_PARTICLES=1 HUSHC_METAL_TEST=1 HUSHC_PREVIEW_MODEL=qwen2.5-coder-3b \
HUSHC_PREVIEW_FIXTURE=compiler/examples/particles HUSHC_JSON_MODE=1 \
node_modules/.bin/electron tools/tests/hushc_preview.mjs
```

The test enables a 16-byte last-vertex readback after GPU completion,
checks the orbit against an independent calculation, samples completed
canvas draws over ten seconds and compares a paused frame to CPU output.
The threshold is 59 distinct draws per second on a 60 Hz target. These
measurements include Electron transfer and exclude physical display scanout.

**Stateful particle preview.** The native executable links the Metal
worker in `compiler/src/application/particles.mm`. The graph connects
`buffer/ping_pong`, `compute/partition`, `compute/collide` and
`graphics/preview`. The worker clears cell heads, builds linked lists,
selects mutual contacts and writes the other state buffer. Only a successful
command buffer swaps generations. Reload validation copies the restored
stream into a separate simulation for its trial step.

A `particles` response carries the record count. fd 3 holds a 48-byte
little-endian header and count × 16 bytes of float4 position/velocity data.
Header words 5–7 carry the impulse count, simulation GPU milliseconds and
active slot. Word 8 is zero. This is the compatibility layout.
With `HUSHC_VERTEX_BUFFER=shared-v1` the new worker can reply `vertices`.
It blits the committed bank into a separate page-aligned mapping on fd 3
at offset 16384. Both processes wrap the pages with Metal buffers.
Only the header goes through JS. LiveCompiler holds the request queue
until GPU consumption finishes. Regular graphics callers without a
consumer still get the full stream for inspection. The addon caches
the binding by device, inode and rounded length. Set `HUSHC_REQUIRE_MAPPED=1`
in the collision test to reject a fallback. Set `HUSHC_VERTEX_BUFFER=copy`
before launch to exercise the older path.

The supervisor takes a coherent snapshot at the worker command boundary
and moves checksum generation and atomic replacement to one writer.
It drains that writer before explicit saves, switches and shutdown.
A non-pausing save retains the elapsed time on the fixed-step clock.
With the same model and debug compiler as above, run

```sh
HUSHC_COLLISIONS=1 HUSHC_METAL_TEST=1 HUSHC_PREVIEW_MODEL=qwen2.5-coder-3b \
HUSHC_PREVIEW_FIXTURE=compiler/examples/collisions HUSHC_JSON_MODE=1 \
node_modules/.bin/electron tools/tests/hushc_preview.mjs
```

The test checks actual impulse counts, buffer parity, total kinetic energy,
restart and reload state, and CPU/Metal raster agreement. The compiler
also exercises a cross-cell elastic pair on the GPU during verification.

**Force kernel verification.** The compiler resolves the model's named
steps to float32 registers and generates Metal expressions from validated
operands. The `compute/forces` graph node depends on the spatial partition
and named collections. The neighbor pass accumulates directed forces and
stores updated velocities in a private buffer. The collision pass consumes
those velocities. Header word 11 counts nonzero directed pair contributions.
The `gas2` checkpoint suffix binds names and counts in storage order.

Run the local Qwen test with the same server and debug build as above.

```sh
HUSHC_FORCES=1 HUSHC_METAL_TEST=1 HUSHC_PREVIEW_MODEL=qwen2.5-coder-3b \
HUSHC_PREVIEW_FIXTURE=compiler/examples/forces HUSHC_JSON_MODE=1 \
node_modules/.bin/electron tools/tests/hushc_preview.mjs
```

The test uses a controlled native checkpoint to check both directions of
attraction, same-collection exclusion, drag, mass endpoints and a collision
between unequal masses. The frame-rate test uses the original seeded field.
Kinetic energy can change under external forces. The unforced gas test
retains the conservation check.

**Multi-pass gravity verification.** The compiler lowers the graph in
`compiler/src/ir/gpu.rs` to generated Metal kernels and a binding schedule.
Each `gpu/<name>` node records its producer dependencies. Passes use
separate encoders and tracked buffers at slots 8–19. One bit per
pass per destination detects conflicting scatter stores. The last
acceleration stream feeds the velocity update before contact resolution.
The surface presenter waits up to 500 ms for Chromium to release a full
pool before falling back to CPU presentation.

With the same local Qwen server and Metal bridge, run

```sh
HUSHC_GRAPH=1 HUSHC_METAL_TEST=1 HUSHC_PREVIEW_MODEL=qwen2.5-coder-3b \
HUSHC_PREVIEW_FIXTURE=compiler/examples/mesh HUSHC_JSON_MODE=1 \
node_modules/.bin/electron tools/tests/hushc_preview.mjs
```

The test compares three isolated probes with CPU direct summation over
100,000 particles, then benchmarks the original seeded field. The separate
`gpu_graph` integration test checks atomic reduction, dynamic addressing and
conflicting writes on Metal.

**Hierarchical gravity verification**

With the same server and bridge, run

```sh
HUSHC_TREE=1 HUSHC_METAL_TEST=1 HUSHC_PREVIEW_MODEL=qwen2.5-coder-3b \
HUSHC_PREVIEW_FIXTURE=compiler/examples/tree HUSHC_JSON_MODE=1 \
node_modules/.bin/electron tools/tests/hushc_preview.mjs
```

The harness checks the generated graph and compares 32 seeded samples and
three distant probes against direct CPU sums before timing the live preview.
Set `HUSHC_SCREEN` to an existing output directory to retain the measurements.
The dispatch planner lives in `compiler/src/ir/hierarchy.rs`. Keep its 128
lanes in sync with the Metal workgroup size and `tree.metal`. The native
`gpu_graph` test exercises partial blocks across three levels.

**Programmable sparse trees**

For the same Metal preview test, replace `HUSHC_TREE=1` with
`HUSHC_SPARSE=1` and use `HUSHC_PREVIEW_FIXTURE=compiler/examples/sparse`.
The harness checks the six generated passes, active node count, accuracy,
frame rate and paused pixels across reload. The `gpu_graph` test also checks
directional pruning and a non-gravity force driven by a maximum reduction.
Keep `compiler/src/ir/sparse.rs` and the split, aggregate and traverse Metal
templates in sync. A topology has eight level counts, eight 16-byte
indirect argument slots and four words per occupied node. Escape links let each target skip an entire subtree.

**Record allocation and indirect dispatch**

Use the same Qwen and Metal setup with `HUSHC_DYNAMIC=1` and
`HUSHC_PREVIEW_FIXTURE=compiler/examples/dynamic`. The eight-pass fixture
checks the sparse solver, the job schema and the final indirect kernel.
The seeded field should allocate 100,000 records and execute 782 record
workgroups. Set `HUSHC_MEASURE_MS=30000` for a 30-second preview sample.
The test rejects samples if the panel becomes hidden. For a foreground
benchmark, `HUSHC_PIN_PREVIEW=1` keeps the test window above other windows.
Run `cargo test --locked --manifest-path compiler/Cargo.toml --test gpu_graph`
for variable lengths, lookups, empty dispatch, reset and overflow cases.

The arena header contains three indirect dimensions followed by the cursor.
Keep the group width of 128 consistent across `arena.metal`, `split.metal`
and `particles.mm`. The schedule encodes argument buffer slots plus one
so that zero always selects direct dispatch.

**Persistent GPU graph verification**

Using the same local Qwen server, run the foreground test with

```sh
HUSHC_HEAP=1 HUSHC_METAL_TEST=1 HUSHC_PREVIEW_MODEL=qwen2.5-coder-3b \
HUSHC_PREVIEW_FIXTURE=compiler/examples/heap HUSHC_JSON_MODE=1 \
HUSHC_MEASURE_MS=30000 HUSHC_PIN_PREVIEW=1 \
node_modules/.bin/electron tools/tests/hushc_preview.mjs
```

The harness compares 200,000 history components against a CPU ring update,
checks five-tick replay and compares heap bytes after restart and reload.
The fixture seeds all vertices, so three rounds process 300,000 visits.
`worklist.rs` schedules seed, separate gather and commit encoders per round,
then projection. Keep the 33-phase limit and 12 pass slots synchronized
with `particles.mm`. Pending heap banks are cleared at tick start. Only the
published bank is accessible to checkpoint and live migration code.

**Typed records and convergence**

Use the persistent graph command above with `HUSHC_TYPED=1` in place
of `HUSHC_HEAP=1` and `HUSHC_PREVIEW_FIXTURE=compiler/examples/typed`.
The test independently solves the ring on the CPU and checks all records,
edge slots and the stopping round. It exercises deletion and recovery,
compares replay output, then compares the checkpoint bytes for both pools
and links across a paused restart and reload. Set `HUSHC_SCREEN` to an
existing output folder to retain `solve.json` and preview measurements.

Keep `typed.rs`, `records.metal`, `links.metal`, `solve.metal` and the
particle checkpoint reader in sync. Live records start with an age word.
Zero is the null slot. Each link uses a one-based endpoint and weight bits.
The solver stores indirect arguments after its output array. Its last
argument slot signals a capped solve. The Metal integration tests include
corrupt checkpoints, signed and unsigned values, rewiring and cap behavior.

**Vulkan and WebGPU**

Workbench and the gateway call `preview_gpu` in `desktop/gateway_gpu.js`.
It requests `inspect --gpu-schema`, then loads the shared WGSL plan into
a sandboxed renderer or a native Vulkan worker. See the
[backend guide](../../compiler/portable/README.md) for dependencies.

With a local Qwen server on port 18085, run the following from the checkout.

```sh
cargo build --locked --manifest-path compiler/Cargo.toml
export HUSHC_SCREEN="$(mktemp -d)"
HUSHC_FORCES=1 HUSHC_PIN_PREVIEW=1 HUSHC_MEASURE_MS=30000 HUSHC_METAL_TEST=1 \
HUSHC_PREVIEW_MODEL=qwen2.5-coder-3b HUSHC_JSON_MODE=1 \
HUSHC_PREVIEW_FIXTURE=compiler/examples/forces node_modules/.bin/electron tools/tests/hushc_preview.mjs
node_modules/.bin/electron tools/tests/hushc_backends.mjs
node_modules/.bin/electron tools/tests/hushc_transfer.mjs "$HUSHC_SCREEN"
HUSHC_TEST_GPU_APIS=1 npm run test:workbench
```

The second test rebuilds offline from the saved lock, compares the pass
with the original Qwen build, launches both Hush commands and compares
every component at ticks 1 and 10. It times 1,800 paced frames per
backend. On macOS, the Vulkan test asserts IOSurface delivery unless
`HUSHC_VULKAN_READBACK=1` explicitly selects RGBA. Run
`npm run build:metal` first. The main process registers a random
rendezvous name, checks the sending worker PID and validates three or five
BGRA surface descriptors. Native particle presentation uses five source slots
at or below 1920 × 1080 pixels for Metal and Vulkan and three for WebGPU.
Larger surfaces use three slots on every backend. Normal frames return 16 bytes of status
and two f32 timestamp durations. The worker waits for its submission
fence before the main process transfers a slot. The preload must
acknowledge delivery. Browser release gates reuse independently.
WebGPU includes a small status and timestamp readback after rendering. These are completed
application frames, not a physical display scanout counter. Compare
`stats.json`, `vulkan.json` and `webgpu.json` separately.

The [coarse gas](../../compiler/examples/coarse/Canvas.md) exercises subcell
contacts. Set `HUSHC_PREVIEW_FIXTURE=compiler/examples/coarse`,
`HUSHC_COLLISIONS=1` and `HUSHC_CELL=8` with the Metal harness. To
require a hardware winner, use `HUSHC_REQUIRE_PROMOTION=1` when running
the optimizer. This adds an assertion and does not force a choice. The
portable benchmark checks the active plan and compares a saved snapshot
before and after tuning. Seven plans require seven private scratch devices. Use
`compiler/examples/competition` as the Metal fixture for nine plans.
Set `HUSHC_JSON_MODE=1` and allow 65 seconds for the live Metal measurement.
Check the two schedules in the Qwen reply and the compiled batches in the
graphics IR. After replay, compare `traversals` against the locked program.
Check for nine distinct competitors even when the current winner is a model
plan. A built-in winner is a valid result.

For weighted placement, set `HUSHC_PREVIEW_FIXTURE=compiler/examples/weighted`,
`HUSHC_WEIGHTED=1`, `HUSHC_COLLISIONS=1` and `HUSHC_CELL=8` in the
continuous Metal harness. Check the two mass ranges, drag and dependent
kernel passes in the model response. Expect eleven plans including
`passes-1`, `passes-2`, `passes-3` and `cpu-simulation`. Replay the same lock and device snapshots on both
portable backends. Check that the selected simulation processor survives
an independent restart.

For mixed graph placement use `HUSHC_PREVIEW_FIXTURE=compiler/examples/heap`,
`HUSHC_CELL=3`, `HUSHC_COLLISIONS=1`, `HUSHC_HEAP=1` and `HUSHC_PASS_TRIAL=1`
with native presentation and the Metal test flag. Leave `HUSHC_CONTINUOUS`
unset. The nine-pass scene has elastic collisions and does not rely on
a cooling trigger. Check the independent scan, scatter, split, walk and queue
plans (2, 4, 8, 32 and 256) and combined plan 335. A rejected traversal
probe must carry a reason and remain ineligible for promotion.
For deterministic replays, set `HUSHC_REPLAY_RESPONSE` to a previously
saved model response and keep the same model name and specification.
On the portable harness use `HUSHC_OPTIMIZE=1` with the saved project.
A retained control is valid when no challenger clears both timing gates.

For thirteen plans, use `compiler/examples/placement` with the same flags.
Check the third Qwen response against `traversals.spatial` in the graphics
IR. Verify that the first race includes `tiled`, `split`, `cpu-index`
and `cpu-simulation`. Check both `index_processor` and `simulation_processor`
against the selected plan. Run Vulkan and
WebGPU against the same output directory. Inspect the promotion history
as well as the native display timestamps. A working preview can continue
to present frames even if an individual background comparison fails.

For continuous optimization use the [cooling gas](../../compiler/examples/cooling/Canvas.md)
in a fresh output directory. Use the Metal settings above with
`HUSHC_PREVIEW_FIXTURE=compiler/examples/cooling`, `HUSHC_MEASURE_MS=45000`,
`HUSHC_CONTINUOUS=1` and `HUSHC_OPTIMIZE=1`. Run the portable harness on
the resulting project with `HUSHC_CONTINUOUS=1` and `HUSHC_FRAMES=1800`,
leaving `HUSHC_OPTIMIZE` unset. The live runs include the comparison and
handoff in the measurement. Check the contact trigger, promotion tick,
frame interval at the switch and worst interval across the full run.
Set `HUSHC_SWITCH_BUDGET=1` alongside `HUSHC_CONTINUOUS=1` on both
harnesses to require that every recorded promotion and its following
frame each complete within 16.67 ms. Inspect `changes[].gap` and
`changes[].following` in the JSON output. Run the backends serially.

Run `npm run build:metal` before testing the native presentation thread.
Set `HUSHC_NATIVE_PRESENT=1` on both continuous harnesses to require a
native layer. The renderer supplies viewport coordinates only. Native
window and IOSurface handles must stay in the main process. Use a fresh
output directory and record at most 16,384 frames per trace. The PNG
samples the native source texture. `native.stamps` stores each drawable's
presented time in seconds. `native.missedRefreshes` estimates additional
refreshes from gaps relative to the median. Missing, zero or unordered
timestamps fail verification. `pacing` measures producer completion,
including waits for queue capacity, and `native.pacing` measures drawable
intervals. Both are checked independently. Keep the Mac unlocked and the
preview visible. Each row in `native.stages` gives queue entry, drawable
acquisition and GPU completion in seconds on the host clock. For each
multi-refresh interval, `native.gaps` gives the same stages in milliseconds
relative to the expected next refresh. Negative values indicate early work.
The expected refresh uses the median interval and approximates the scanout
time. The compositor can require submission earlier than that.
For live Vulkan and WebGPU comparisons, inspect `history[].report.deferrals`
for the number of waits requested by the replay budget. One submission
can wait more than once. Metal uses a separate worker clock.

Use `HUSHC_FRAME_BUDGET=1` for the stricter sustained check. A single
interval over 16.67 ms sets a failing exit code while allowing the next
backend to run. Reports include the unrounded completion intervals in
`pacing.intervals`, the count over budget, the longest consecutive run
and the worst tick. Metal measures between delivered frames. Portable
runs include the first paced frame after warmup. The average FPS and
switch assertions are independent of this check.

For one-shot particle plan comparisons, use `HUSHC_OPTIMIZE=1` on both harnesses.
Add `HUSHC_TUNE_FIRST=1` to the native particle run to measure after
the daemon decision and restart. Keep the optimization report with the
frame statistics. Check that `winner` agrees with the live worker or
preview width. The portable test replays a captured tick on isolated
devices. It must return to that tick before normal stepping resumes.
The native comparison retains the supervisor's guarded artifact promotion.

To test persistence, run `tools/tests/hushc_backends.mjs` under Electron
twice with the same `HUSHC_SCREEN` directory containing the Metal outputs.
Set `HUSHC_PLAN_PHASE=promote` and `HUSHC_OPTIMIZE=1` first. This creates
a fresh `restart-project` under the evidence directory and requires saved
winners. Then unset `HUSHC_OPTIMIZE` and set `HUSHC_PLAN_PHASE=restart`.
The new process checks each plan at tick zero, restores and reloads at
tick ten, and measures presentation without retuning. Set the phase to
`fallback` for a third launch to test mismatched adapter records in a
scratch copy of the project.

With `HUSHC_TEST_REGRESSION=1` the native tuned preview and portable
restart test inject slow timings after measurement. The workers and
checkpoint swaps are real. After that portable run, use phase `retune`
to reopen the rolled-back plans and inject a collision-rate change at tick ten with fixed GPU cost. This
exercises a new hardware comparison and may replace the saved decisions.

Portable benchmarks call the preview scheduler after warmup.
During lookahead the test attributes submission-to-ready time and
presentation time to the same frame even if work overlaps adjacent
frames. The last frame disables lookahead. The
`late` count and `p95Ms` exclude time deliberately spent waiting to
present. Elapsed FPS and `intervalP95Ms`, `intervalP99Ms` and
`longIntervals` include those waits. Long intervals exceed 25 ms.
The `synced` count measures frames scheduled with a fresh animation
timestamp. The Metal presenter resets its phase after discontinuities. For recent
preview clients the worker can hold one unseen tick for up to five
extra periods, bounded by the accumulated simulation time. Input, pause
and preview requests wake the worker immediately.
Native Metal reports intervals between completed tick notifications
and skipped ticks. Keep GPU benchmarks sequential. A second benchmark
on the same machine competes for GPU time.

Keep Qwen available for the forces transfer test. Its paused windows
follow new English builds that change the drag coefficient. The transfer
test copies the fixture to a temporary project, recompiles
changed typed plans and checks session import, export and rollback. Run
it with both the forces and managed fixtures. For managed, replace
`HUSHC_FORCES=1` with `HUSHC_GC=1` and select the managed example.

For other checked graphics passes, pass one or more graph.json paths to
`node_modules/.bin/electron tools/tests/hushc_graph_backends.mjs`.
Set `HUSHC_STEPS=123` to cross the first collection in Managed gravity.

**Managed GPU heaps**

Use `HUSHC_GC=1` and `HUSHC_PREVIEW_FIXTURE=compiler/examples/managed`
for the foreground run. The harness requires one physical record expansion,
one link expansion and a collection at tick 122. It checks 199,998 packed
records and the return to 200,000 at tick 123 following checkpoint replay.
Use [portable tests](../../compiler/portable/README.md) to verify storage
relocation separately on Vulkan and WebGPU.

**Cyclic GPU records**

Use `HUSHC_CYCLES=1` and `HUSHC_PREVIEW_FIXTURE=compiler/examples/cycles`
with the same 30-second foreground test. Check `budget.txt` for the
1,800-frame native step and software draw benchmark. Report `windowFps`
from `stats.json` separately for the Metal preview. The test checks the
three-hop solve and typed function against the CPU, GPU heap growth
from 4,096 to 100,000 slots, and 5,600,008 unchanged bytes across reload.

**Nested records and graph growth**

For the same 30-second foreground run, use `HUSHC_NESTED=1` and
`HUSHC_PREVIEW_FIXTURE=compiler/examples/nested`. Check `solve.json`
for 200,000 records, one growth, 200,000 links and convergence against the
CPU reference. The test checks the initial and expanded widths, every
driver's loop result, references and nested velocity components. It
compares 5,200,004 bytes of pool and dynamic link data across reload.

`schema.rs` flattens paths in canonical order. References use one-based
owner IDs in storage. `control.rs` emits checked branch and loop bodies.
The dynamic link width is passed to graph kernels at buffer 3. Slots
14–25 of the statistics array report growth requests. Keep these bounds
in sync with the twelve-pass limit. Reallocation happens after completion
and before the worker swaps banks. Checkpoints include a width word only
for links with an explicit initial degree.

**Future backend work**

1. For [Vulkan](https://docs.vulkan.org/guide/latest/extensions/external.html),
   negotiate external memory types and synchronization support independently.
   On Linux, check DMA-BUF format, plane layout and modifiers before import.
2. For [WebGPU](https://www.w3.org/TR/webgpu/), try a renderer-side backend
   that consumes validated draw commands and WGSL shaders. A native worker
   can also target a WebGPU implementation with a platform-specific surface
   bridge. Do not assume portable cross-process texture handles.
3. Validate each candidate against the CPU renderer at fixed ticks, with
   explicit tolerances for floating-point shaders. Benchmark end-to-end
   frame latency and dropped frames. On reload, create resources for the
   new generation before switching and drain old consumers before freeing
   them. Device loss must leave the checkpoint and CPU path usable.

## Application integration

The panel loads the same application entry point as a regular desktop window,
with `?tray=1` to fill the popup. Width and height in `desktop/config.js` are
device-independent pixels. Set `icon` to an app-relative image path (if you
change the path, include the new file in `build.files` in `package.json`).
`open_label` and `quit_label` set the text of the native tray menu.
macOS uses the monochrome `robotTemplate.png` for menu bar contrast. Other trays
use `hush.png`. The dropdown header starts with the project and branch selectors;
the full-session header uses `desktop/icons/robot.svg`.
The panel sends `hush:session-status` through the preload for both chat and
project runs. `running` and `ready` show an amber clock and a green checkmark
at the upper right. macOS selects `Light` and `Dark` variants via `nativeTheme`
because template rendering strips badge colors.
Showing or hiding the panel clears only the ready state.
The main process sends notifications directly from session execution, independent
of panel status IPC. Replaying saved results does not notify again. Regardless of panel focus,
Electron sends a silent native notification for a
reply, task completion, new question, blocker, pause, failure or unresolved Git
index conflict at project turn end. Clicking opens the panel. Snapshots and
repeated question IDs do not trigger new prompts. Verify with OS notifications
enabled on macOS, Windows and Linux. On macOS devtop signs a local Electron
copy as Hush Dev; allow banners for that app under System Settings > Notifications.
Notifications preview the turn summary or reply, or a pending question. Transient
sessions omit the preview.
Verify a hidden successful turn chimes once and shows the check,
then verify Stop clears the clock without a chime.

The project dropdown always lists **Home** (`app.getPath("home")`) first,
then folders from `projects.json` in Electron's user data directory, most recent
first. Home is the initial selection and never switches worktrees. The first
entry in the main process list remains the active project regardless of display order. Only **Add project** opens a native dialog.
Saved entries contain `folder` and optional `selected` worktree paths. The loader
also accepts legacy strings. On startup and project-list refresh, Hush removes missing
or non-directory roots from the registry, retaining Home and entries with permission
or I/O errors. A missing selected checkout resets to its project root; removing the
active root puts Home first in the registry. No session history is deleted. `workspace.folder` identifies the project while
`workspace.path` scopes sessions, file suggestions and agent tools to the checkout.
Starting a session uses the active checkout. The branch dropdown lists local
branches and live remote heads (cached refs when unreachable). Selecting a
branch uses `git switch` in the active checkout or opens the registered checkout
that already holds it. **+ Branch** creates and switches in place.
Only **+ Experiment** creates a linked checkout. Existing worktrees, including
those created outside Hush, remain selectable by branch.
The pull icon fast-forwards a local branch without changing selection. Legacy
worktrees with a source in `branch.<name>.hushBase` pull its upstream
into the worktree. Older managed worktrees without an upstream use the primary
checkout's branch. Untracked branches use the same name on `origin` or the sole
remote. Busy checkouts and divergent histories block updates.
Linked worktree rows use a layers icon and a **Worktree** label. Their trash
icon confirms removal by checkout path and branch with `git worktree remove`
(never forced). Return to `folder` only for active removal. After removal,
run `git branch -d` only if the generated name matches the checkout directory
suffix (including legacy eight-digit hex names). Report failures without losing the new selection. Unchecked local
branches also offer confirmed deletion via `git branch -d`.
`desktop/gateway_git.js` retains project subfolder scope and validates paths against Git.
The main process validates agent paths at launch. Each run keeps its original
checkout. Selection can change during a run, but `select_branch` protects busy
checkouts from in-place switches and worktree removal.

**+ Experiment** uses the same selection lock and checkout-scoped sessions. The
`experiment` choice routes through `desktop/gateway_experiments.js`. A named
`hush/exp-*` worktree starts from committed HEAD. Local branch config records
its base, original branch and checkout, and acceptance commit. Review uses a
private Git index and compares against first-parent checkpoints or live sibling
experiments from the same base. Only checkpoints are restore targets. Mutations
revalidate the reviewed HEAD, index and working tree. Partial staging gets its
own commit before a full snapshot. Restore, acceptance and undo advance clean
checkouts with fast-forward-only commits, never a forced reset or clean.
Closing removes the worktree and metadata but leaves the checkpoint branch.
Atlas **Discard all changes** remains a separate destructive operation, not rollback.

`app/build_run.js` adds a header play icon for the active project when a model
is available. Shift-click to configure; click the terminal icon to reopen progress.
Pass `workspace.folder` to the gateway and track jobs by `workspace.path`. The main process resolves the saved folder's selected checkout
without changing the current project. The `build` gateway action tracks setup
and execution in `gateway.runs` for checkout protection and cancellation.
`desktop/gateway_build.js` validates linked checkouts, scopes approvals to the
folder, real path and branch (commit for detached HEAD), and stores reviewed
commands in `gateway/builds` under user data. Discovery only exposes directory
listing and file reads. Test a first launch, reconfiguration, a failing build,
and stopping a server after hiding and reopening the panel.

The main panel contains the editable composer, scrollable Sessions and Quick Actions, in that order.
Both sections start collapsed. Click either header to toggle it independently.
`hush:panel-sections` resizes the panel around its original tray anchor. Menus and
`@` suggestions use the full configured height without changing either toggle.
`app/quick_actions.js` pages six buttons at a time. The single `?quick-action=1`
editor uses `app/action_editor.js` and can only read the workspace through the
bridge. Saving writes `hush.quickActions` in local storage; the panel listens for
storage changes and shows the newest page for additions. Each pencil button opens
the editor with `&edit=<index>` and saves in place without changing pages.
Editing also offers confirmed deletion. Both operations check that the stored
entry still matches the original action. Project pins store the project folder,
not the worktree. Launch through `selectProject` before running a pinned action
in another project. Action sessions persist `system` separately from turns;
the agent combines it with its own instructions in one system message.
Actions with `transient` set appear through `runs` only. Publish the final turn
but skip summary generation, history writes and session naming, including on interruption.
Verify saving seven actions, paging back, prompting for details, and resuming
an action session after switching projects.
The footer chart toggles the same 30-day model usage breakdown as
**Settings → Model usage**. Both fetch fresh gateway data on open.
`subscriptionUsage()` independently reads the active LiteLLM ChatGPT session in the gateway and fetches Codex limits. Only normalized plan details reach the panel. Check that local totals remain available if the usage endpoint fails.
`spend()` runs `desktop/gateway_usage.py` with the gateway runtime for a
read-only aggregate of LiteLLM spend logs, including zero-cost requests.
`desktop/gateway_usage.js` estimates standard API token costs from the proxy's
catalog. Unpriced rows retain their counts and spend with a null estimate.
On each idle row, **Follow Up** loads the conversation into the composer and
**Archive** deletes it from local project history. Both preserve unsent drafts.
Selecting a row shows the live transcript, with a collapsible summary at the end of completed sessions.
The **Open full session** header icon sends a snapshot to a resizable, frameless window running
`app/session.js`. Drag the Hush header to move it or click **X** to close it.
Both views use the selectable HTML transcript in `app/transcript_view.js` below their canvas headers.
`app/session_markdown.js` renders only assistant text as Markdown, with raw
HTML and embedded images disabled. HTTP(S) links open in the default browser
without navigating the session window. Prompts and tool activity are
escaped plain text. Consecutive tool calls are grouped in a collapsed disclosure
between messages. Expand a group for color-coded states, tool names,
durations and UTF-8 result sizes. Arguments and failure reasons appear on separate lines.
`desktop/gateway_progress.js` applies the same events to checkpoint and panel turns.
Live timers use wall-clock start times locally, without polling the gateway.
The gateway still records attempt durations, including retries and summaries. Headers measure
when fetch resolves, not time to first token: completions use non-streaming JSON.
The main process routes turn updates by sending panel and session ID,
updates the snapshot even while the viewer loads, and releases it on close.
`readSession` subscribes the read-only viewer to the initial snapshot and
subsequent turn replacements on the same ordered IPC channel. Both chat and
agent runs send the final reply before summarization. Pending turns stay out
of saved history until completion or an interruption with activity. Intermediate assistant text accompanying tool calls is
stored in turn steps with state `response`, in order with tool labels. Older
sessions only have the activity and replies saved at the time. Sessions are stored
in renderer local storage by working folder. On first save, `sessionTitle` runs
in the background with the first configured free route or the initial turn's
model. Match the project history key and session ID when applying the title so
switching projects or archiving a session is safe. Untitled sessions display
the original prompt. Summaries stay outside conversation history. Replies up to
480 characters and follow-ups within a minute of completion use local text.
Otherwise the gateway sends bounded excerpts and the previous summary without tools.
The transcript's Turn usage includes completion attempts, including retries and summary
requests, but not background naming. Counts come from completion usage; category
shares are approximate character weights, not tokenizer measurements. Unreported
usage is marked incomplete. The 30-day proxy log remains separate.

`desktop/gateway_context.js` preserves all user messages and four recent exchanges.
At 32,000 history characters it excerpts earlier long replies, retaining decision
lines where possible. `recall_reply` reads originals from the current request only.
Chat has no project tools and retries with full history if tools are rejected.
Claude routes request ephemeral caching for long text prefixes. Other routes use
automatic provider caching where available. Cache writes may cost more than plain
input; check repeated requests rather than assuming a discount.

Each new project turn stores its objective, status, milestones and limits in `turn.task`.
The primary model can use `update_plan`, `ask_user`, `report_blocker` and `complete_task`.
Plain replies without a plan still finish directly. A planned task gets one completion
check if it ends with plain text; unconfirmed outstanding milestones then block it.
These are model reports, not independent verification. Worker and build tool lists stay read-only.

`ask_user` saves the tool result and question before waiting on an abortable promise.
The run retains its checkout lock without polling. On restart the loop waits again before
requesting another completion. `answerTask` requires the owning panel, session ID and
current question ID. It saves the answer as user input in the same activity before waking
the agent. Check Stop and stale answers as well as recovery. Transient tasks still skip disk.
The tray's `waiting` state takes priority over running sessions, reuses the check badge
and persists until answered or stopped. Notification previews can include project text.

**Settings → Task budgets** persists defaults in `hush.taskLimits`; the gateway validates
and snapshots them for each new task. `TaskBudget` counts model attempts, including retries,
research, completion checks and summaries. Request counts are informational only. Optional
token and USD thresholds default to zero (off). Metered tasks stop before another call if
usage is missing, including interrupted requests. Estimates use each route's catalog token
rates, not actual spend. Thresholds can overshoot by one completion. A summary hitting a
limit keeps the reply. Background naming is separate and skipped for metered or blocked tasks.

Project turns encourage milestone commentary alongside tools, rendered as **Hush · Progress**.
`delegate_research` resolves a worker only on demand for managed OpenAI, ChatGPT,
Anthropic and Gemini routes. `research_route` excludes explicit aliases; `research_model`
requires tool support and lower input and output rates in the proxy catalog. ChatGPT
uses equivalent OpenAI rates as estimates, not actual subscription limits. If unavailable,
the lead gets a tool error and can continue locally. Never switch providers implicitly.
The lead can delegate twice per turn, including attempts in checkpoint activity.
Each worker receives just the question, uses discovery tools only (six reads/listings,
four completions of up to 1,000 tokens each before retries), and returns bounded text.
Worker activity uses the parent signal, transcript and usage counters. Only the delegation
and result enter the lead's model history; interrupted research is not replayed.

Agent calls can batch independent tools in one completion; execution stays ordered
for checkpointing. `read_file` takes inclusive 1-based `start_line` and `end_line`.
Repeated calls still execute, but identical substantial output can be referenced
instead of repeated. `brief_tests` condenses successful command output only.
Every new
or follow-up project turn uses `hush:gateway`
with action `agent`; the main process checks the project against the current
selection. `desktop/gateway_agent.js` owns the tool loop and reports activity
through `hush:activity`. File tools use project-relative paths. The command
tool launches a local shell with the project as its working directory.
The gateway retries each chat completion up to three times on timeouts,
connection failures, or HTTP 408, 429 or 5xx, waiting 0.5, 1, then 2 seconds. Stop interrupts the wait. Only the
model request is repeated, not the tool loop or any completed commands.
The composer resets at launch. The panel tracks live turns by session ID and
history key. The main process owns the execution promise and original run ID. A
main-frame reload or lost renderer detaches its activity listener, not the run.
The next panel joins the same promise, receives a current turn snapshot, and can
stop the original run. Transient actions use memory only. Build & Run remains
bound to its window. Retry and recovery notices are transcript status entries.
On unexpected gateway failure, active sessions share a single restart. Each
turn can restart once; another failure leaves saved work for the next launch.
Tray Quit never starts a replacement gateway.

`desktop/gateway_sessions.js` writes one atomic checkpoint per active turn in
`pending` (`pending-dev` for the development origin) under Electron user data.
The panel requests pending sessions once the gateway and workspace are ready.
`resumeSession` accepts only an ID; the main process uses the saved model,
messages and original project, validating registered worktrees without changing
the current selection. Agent tool calls and results are checkpointed around
execution. Missing results are reported to the model as uncertain; never
replay a saved command directly. A saved reply skips straight to summarization.
Stop removes the checkpoint immediately. Results and terminal errors wait for
`savedSession` after the panel saves history or handles a failed draft.
Test both tray Quit and a forced process exit mid-turn. Relaunch without
opening the panel and verify the clock, then check the original history for
a single completed turn. A manually stopped session must not restart.
Verify overlapping actions and prompts across two checkouts, stop one from its
live transcript, and confirm replies land in the original histories without
replacing a new draft or another open transcript.

[`app/hush.js`](../../app/hush.js) draws with Sundown's immediate-mode 2D
widgets. Except for the shared transcript, keep panel UI in `#ui-canvas`, including inputs, icons, previews,
and the browser backdrop. Use `UI.input` with `text_edit: true` for editable
text. `immediate.js` stores named fields in `UIContext.input_field_state`
and manages focus, selection and idle caret redraws through `UIContext.text_input`.
`EditContext` supplies composition events without an HTML input. Attachments
use the desktop dialog or browser file picker. `app/file_picker.js` displays
`@` project file suggestions in place of Sessions and uses `UI.replace_input`
for undoable path insertion. Escape dismisses suggestions before hiding the panel.
The panel redraws on demand, without starting a scene or requesting a WebGPU device.
You can preview it in a browser with `npm run dev`. The sandboxed renderer uses
the gateway preload bridge for desktop-only features.

Run `npm run test:tray` for popup placement tests. To verify interactions on a
target desktop, open the panel from the tray, use its button, dismiss it with
Escape and by clicking away, reopen to confirm state is retained, then quit
through the tray's native menu.

## Atlas

The layers button launches `?atlas=1` in a frameless window scoped to the
checkout selected at launch. Repeated clicks restore and focus the same window.
Close Atlas before opening another checkout. Drag the header to move it. Click a folder
to toggle its children or a file to expand its editor, diff or preview below it.
The canvas and inline hosts share world coordinates. `app/atlas_panels.js` keeps
open state and drafts by path, with a separate editor and call surface per file.
Drag the lower-right grip to resize a panel in world coordinates (800 × 360 to
2160 × 1440, default 1240 × 600). Click the file again or press Escape to collapse it. Amber minimap rectangles
reveal open panels without closing them. Callers appear on the left and callees
on the right; click a reference to reveal its definition or + to expand alongside.
Back and Forward (Alt+Left and Alt+Right outside text inputs) restore the camera,
filter and expanded folders without rolling back open files or drafts.

The terminal button (Ctrl+backtick) toggles `app/atlas_terminal.js` below the workspace.
Each tab runs a local shell with the user's permissions, starting in the Atlas checkout.
Only the Atlas window can use `atlasTerminal`. `desktop/gateway_terminal.js` owns the
PTYs, pauses output until xterm catches up, and releases shells on tab close, navigation
or window teardown. Hiding the drawer leaves them running. Test by running commands
in two tabs, opening files, dragging the divider and hiding and reopening the drawer.

Atlas starts in Changes when a branch is available. The branch icon beside search
toggles local Git status filtering, not a comparison against another branch. Refresh it with the circular arrow. Git paths are scoped to the
selected folder; renames appear as deletions and additions. The code editor compares HEAD inline
with the working copy (including unsaved drafts) or the read-only staged version.
The graph follows the visible editor lines, resolving the displayed file revision against the
indexed checkout. Deleted files show the read-only HEAD source.
Regular UTF-8 text files up to 512 KiB are editable in Changes, including untracked
files. Saving writes the working tree only. Revert requires native confirmation,
rechecks the file and Git state, and discards staged, working and unsaved changes
for that path only. It deletes new files and restores deleted files.

`desktop/gateway_atlas.js` enumerates the checkout independently of Git, including
empty directories, hidden paths and ignored files. `atlasOpen` loads unindexed files on demand.
Regular, single-link UTF-8 files without NUL bytes open in the editor regardless of
extension or index size limits. Only a digest is retained for save checks. Links and
binary files remain read-only. `atlasPreview` pages inventoried files in 64 KiB
chunks without following links. Supported binary images up to 16 MiB open inline.

The source index covers up to 3,000 regular UTF-8 source files (512 KiB
each, about 24 million characters total). It excludes hidden paths, hard links
and symlinks. Atlas rejects saves if the branch or source contents have changed.
The editor reindexes after saving. Expansion state is keyed by path so it
survives reindexing.
Relative ES imports and unambiguous
same-name calls in a file or its imports form the static graph. These are not
runtime guarantees. Other supported source types open as file-level nodes.

Run `node --test tools/tests/atlas.test.js` to check indexing, graph layout,
save guards, previews and Git diffs.
