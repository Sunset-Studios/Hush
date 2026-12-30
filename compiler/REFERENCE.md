# hushc reference

Start with [your first program](README.md). This guide covers algorithm discovery,
incremental builds, verification, native targets and the Tidepool path tracer.

## Discover an algorithm

Create a folder containing only `Goal.md`. Give the model a result to achieve
and examples to test. Add an overview before **Discover** for larger tasks
that need recursive planning.

```md
## Discover

Return the squared distance between two points on a grid.
The four integers are x0, y0, x1 and y1, in that order.
Identical points have distance zero.

## Examples

[0,0,3,4] gives [25]
[2,7,2,7] gives [0]
[-2,3,1,2] gives [10]
```

Select that folder in Hush and send `/hushc build`. Try another input with
`/hushc run [1,2,4,6]`. The expected result is `[25]`.

For more control, create a fresh `Project.md` with a separate `##` heading
for each function or record.
You can also spread operations and invariants across
[several Markdown files](examples/calculator).

| In Hush | What happens |
| --- | --- |
| `/hushc build` | Compile and check the project, reusing saved work. |
| `/hushc rebuild` | Generate fresh definitions with the selected model. |
| `/hushc emit` | Inspect assembly on other hosts without executing it. |
| `/hushc export result.bin` | Write output to a new file under `build/`. |

Use `hushc test FOLDER` to build and check a saved project. Inspect the last
build with `hushc inspect FOLDER` or `hushc inspect FOLDER --assembly`.

## Test an algorithm in pieces

For a numeric result from 1–8 numbers, start a new `Goal.md` like this.

```md
## Decompose

Return the area of a rectangle given two opposite corners (x0, y0) and
(x1, y1). The answer must be nonnegative regardless of corner order.

## Examples

[0,0,3,4] gives [12]
[1,3,1,5] gives [0]
[3,4,-1,7] gives [12]
```

For a single-file CLI build, save that block as `Math.md` instead. In Hush, use a project folder with `Goal.md`
and send `/hushc build`. From a terminal with `curl` and a running
OpenAI-compatible server, use the model name served by your endpoint.

```sh
hushc build Math.md --model qwen2.5-coder:7b
hushc test Math.md
hushc run Math.md -- '[-2.5,1,1.5,1.5]'
hushc inspect Math.md --ir
hushc inspect Math.md --assembly
```

The default `HUSHC_BASE_URL` is `http://127.0.0.1:11434/v1`. Set
`HUSHC_API_KEY` if required. Only the selected Markdown file is read as
source. Its executable lives in `.Math.md.hushc/build/program`. Unchanged
builds reuse saved answers offline. Use `rebuild` with `--model` to start fresh.
For servers supporting JSON mode, set `HUSHC_JSON_MODE=1` to constrain
planning responses. hushc checks the plan and requests corrections when needed.

The model invents helper functions and their examples.
On a native build, hushc compiles and runs each helper before composing its
parent. A failing helper gets up to two repairs. Your examples check the
final program independently. Try `/hushc run [-2.5,1,1.5,1.5]` for `[2]`.

The planner can nest up to eight pure helpers across three levels. Helpers
use integers, floating point or three-component vectors. The standalone
entry point uses floating point. Model-written examples can share mistakes
with the implementation, so include edge cases in your own checks.

Functions can use fixed local arrays such as `int bins[8] = {1,2}`.
The compiler zeroes omitted elements, checks indices and exposes `bins.length`.
Each call has its own storage with a 4,080-byte limit across locals.
Arrays stay inside the function. Input buffers can still vary in length.

## Change a program safely

Build a directory to work across multiple Markdown files. Public operation names
are stable identities, so you can move an operation to another file. For a
section-based project, keep the title in `Project.md` and start each additional
file with a unique `## Section` heading. A single-file build has its own history.

Try adding a file called `Checks.md` to a copy of `examples/totals` after
building it once. The first line reserves the file for independent tests.
hushc excludes these examples from the planning prompt.

```md
# Verification
## add
- 20 22 -> 42
## sum
- [2, 4] -> [2, 6]
```

```sh
hushc build totals
hushc inspect totals --graph
hushc verify totals sum
```

In Hush, use `/hushc inspect --graph` for a summary and `/hushc verify sum` to
recheck one operation. Omit `sum` to run every check.

The graph shows dependencies, changed components and their callers (`affected`),
and which compiled units were reused (`reused`). Scalar and array operations
compile separately. The typed frontend still checks the whole program, then
optimizes and assembles one object per function plus a runtime entry object.
A caller can be affected and still reuse its object if its IR is unchanged.
Every native build links and runs the full suite.
`verify` runs all checks or one operation against the last verified binary
without rebuilding or contacting a model. Use `run` as the operation for
typed programs, including output byte probes.

Keep `.hush/` with your project. It stores the verified graph, previous
examples and history locally. Removing an example leaves its check in force.
Contradictory expected results, missing public operations, removed manifest
invariants and failed checks block publication. General manifest invariants
are compared as text. For an intentional
breaking change, start a new project directory with the revised specifications.
`emit` writes a preview and never advances the verified graph.

## Protect behavior across edits

Add a Markdown file starting with `# Properties` to test behavior beyond
individual examples. For the totals example, try the following.

```md
# Properties
## add
- Swapping the inputs must not change the result.
## sum
- Preserve length.
```

Binary integer operations support commutativity and idempotence
(`f(x, x) = x`). Arrays support length preservation, sorted output and
permutations. Use `The result must be at least 0.` or `The result must be at most 100.`
for inclusive integer bounds on successful results. Checks cover recorded
inputs, an 81-pair integer grid and five sample arrays where applicable.
Typed `run` and index bounds use recorded inputs only.

With a model, hushc can translate other wording into these checks. Inspect
`properties` in the graph to review that interpretation. Conflicting bounds
are rejected before linking. A counterexample blocks publication. These are
sampled tests, not proofs. Verified properties persist even if the file is removed.

### Keep exported files identical

For deterministic output, add this to a properties file before changing a
known-good program. The example protects Tidepool's one-sample preview.

```md
# Properties
## run
- Preserve the exact output bytes for [1].
```

The first successful native build records a BLAKE3 digest for that input.
Later builds and `verify run` regenerate the file in temporary storage and
compare every byte through its digest. A mismatch blocks publication even
when the return value still matches. Use up to eight inputs. Each export
has a 60-second timeout and runs separately from numeric checks.

### Rename, split or merge

For a public rename, change the operation in the specification and add a
separate Markdown file like this one.

```md
# Evolution
- sum -> prefix
```

The old command still works. Its examples and properties follow `prefix`.
For a split, use `- sum -> prefix, helper`. The first target owns the old
contract and both record their origins. For a merge, use `- left, right -> combined`.
Both contracts must pass. Apply one transition per build. After a successful
build the graph remembers aliases, so you can remove the migration file.

hushc automatically recognizes unique private function and record renames
when only the name changes. Use `fn/name` and `type/Name` for explicit
private mappings. Record layouts, call signatures, counters and compiler
settings can affect object reuse.

## Assembly targets

`hushc emit Math.md --target x86_64` generates assembly without linking or
running checks. Use `arm64` (the emit default) or `host` for other targets.
Inspect the result with `hushc inspect Math.md --assembly`. Native commands
require a matching host. Cross-linking and 32-bit x86 are unsupported.

Both frontends produce the same [intermediate representation](src/ir.rs)
(IR). It describes virtual registers, operations, branches, memory access
and function calls. `hushc inspect Math.md --ir` shows the last successful
build or emit. This diagnostic format can change between compiler versions.

The [ARM64](src/target/arm64.rs) and [x86-64](src/target/x86.rs) backends
each translate IR directly to native assembly. Each owns its calling convention,
frame layout and instruction selection. To add an ISA, implement the IR
operations in a new backend and register it in [Target](src/target.rs).
The [runtime and linker](src/native.rs) are shared.

## Compare optimized builds

Optimization is on by default. The shared pass folds integer constants,
removes overwritten values and replaces short stack round trips with copies
when safe. A control-flow graph and integer static single assignment (SSA)
analysis propagate constants through branches and loops when incoming values
agree. The x86-64 backend uses liveness to share registers among scratch slots,
spills excess values and tracks when comparisons need saving across branches. ARM64 keeps its existing register mapping.

Use `--no-opt` with `build`, `test`, `run` or `emit` to disable these passes.
Both paths run the same checks during native builds. Inspect each result
before the next build replaces it.

```sh
hushc emit Math.md --target x86_64 --no-opt
hushc inspect Math.md --ir > before.ir
hushc emit Math.md --target x86_64
hushc inspect Math.md --ir > after.ir
diff -u before.ir after.ir
```

## Render Tidepool

![Tidepool, glass and polished metal spheres on sunlit clay](examples/tidepool/preview.png)

Tidepool traces sunlight, shadows, diffuse bounces, glass and rough metal
with eight workers sharing a BVH. Its [Markdown](examples/tidepool/Project.md)
and saved `hushc.lock` let you render offline. From the repository root,

```sh
hushc build compiler/examples/tidepool
cd compiler/examples/tidepool/build
./program --out preview.ppm '[1]'
open preview.ppm
```

For the full 640 × 360 render at 96 samples per pixel, run
`./program --out tidepool.ppm '[]'` in the same folder.

## Try a new integrator

From the repository root with Node 22, prepare a fresh experiment.

```sh
node --input-type=module -e "import {prepare} from './tools/tests/hushc_live_transport.mjs'; await prepare('experiment')"
```

Edit the [visual brief](tests/fixtures/briefs/transport/Goal.md) in the new
folder. Select it in Hush and send `/hushc rebuild`, then `/hushc export test.ppm`.
The model gets the brief and scene API. It supplies the light transport
function and can invent tested helpers. Geometry, camera, sampling utilities and output stay fixed. Inspect
`.hush/hushc.lock` for the proposals. The checks test ray behavior, not physical accuracy.

## Build a canvas app

Start with [Meters](examples/meters/Canvas.md). Its saved model response lets
you run it offline from the repository root.

```sh
hushc run compiler/examples/meters
```

Type `reset` and then `boost`, pressing Enter after each command. The bars
reach their limit in just over two seconds. Use `pause` to freeze the display,
`reset` while paused to inspect the starting heights and `quit` to exit.

For your own app, put a single `Canvas.md` in a new folder. Describe the
canvas size, background, number of items, starting values, changes each tick,
commands and filled rectangles. Select the folder in Hush and send
`/hushc build` or run `hushc build FOLDER --model NAME`. Run `build/program`
inside the folder. After a successful rebuild, type `reload` in the live
terminal. Matching field names keep their values by item index. New fields
and items use their initial values. Removed data is discarded.

The model chooses up to 16 numeric fields per item in one fixed collection
of up to 250,000 items. Each update or command reads the previous values
of that item and assigns its fields together. Commands can take one number.
A tick represents 1/60 second. The runtime clips up to 16 rectangles per item
to the canvas and limits total rectangle coverage to 64 million pixels per frame.
Items cannot read each other. Use the spatial simulation below for neighbors.

### Open a window or check a frame

```sh
cd compiler/examples/meters
./build/program --window
./build/program --state 3 boost
./build/program --frames 60 meters.ppm
./build/program --budget 240 60
```

Both application types support `--window` with SDL2 installed (`brew install sdl2`
on macOS). Press Space to pause, type a command and press Enter, or press
Escape to exit. Live reload is terminal-only. SDL2 is optional for other modes.

Canvas apps expose `--state` to print field names and rows as JSON. Here,
`boost` runs before three ticks, so the first height should be 23. Use
`--rgb 3 boost` for the same sequence as raw RGB frames. Build checks exercise
callbacks and rendering. Check the output against your intended behavior too.

Both app types support `--budget FRAMES FPS`. The command fails if the 95th
percentile update and rasterization time exceeds the frame budget (16.67 ms
at 60 FPS). The measurement excludes window presentation and file I/O.

## Run a 2D simulation

Fireflies uses the spatial simulation profile of the 2D runtime.
Run the bundled version offline from the repository root.

```sh
hushc run compiler/examples/fireflies
```

The live terminal view shows particle density. Type a command and press Enter.
Use `pause` to toggle motion, `push` to add rightward velocity, `reset` to
restart, `reload` to switch to a newly built executable or `quit` to exit.

### Build it from a paragraph

Create a folder called `fireflies` and save just this text as `Application.md`.

```md
Make an interactive two-dimensional simulation of 256 gold particles (color FFD166).
Use a 1600 by 900 canvas. Scatter them with random velocities. Each particle has radius one pixel and unit mass.
They move at constant velocity and bounce off the walls. Let me pause, reset, or push them to the right.
```

Select the folder in Hush and send `/hushc build`, or use
`hushc build fireflies --model NAME`. Start `./fireflies/build/program`
in a terminal. Leave that session open and append this request to the file.

> Add gravitational attraction between particles within four pixels. The acceleration is 12 divided by the square of the distance. Particles still pass through one another.

Build again, then type `reload` in the running session. Repeat with this edit.

> Increase the population to 100000 particles. Replace pass-through behavior with perfectly elastic collisions between touching particles.

Reload transfers positions, velocities and the tick over a pipe to the new
process. It keeps as many bodies as fit and seeds any extras. The simulation
resumes unpaused. A failed build leaves the last verified executable available.

### Render and measure

```sh
./fireflies/build/program --frames 240 final.ppm
./fireflies/build/program --isolated '[20,20,3,2,22,20,-1,-3]'
```

The first command advances 240 fixed steps of 1/60 second and rasterizes
each frame to an RGB buffer. It reports average throughput, mean and 95th
percentile frame times, and how many frames exceeded 16.67 ms. Saving the
last frame to a new file happens outside the timer. Terminal display, window
presentation and disk I/O are separate from this benchmark. To pipe all
frames to a video encoder, use `--rgb 240` for tightly packed RGB24 on stdout.

The second command advances two bodies by one step. Each group of four
numbers gives x, y and the two velocity components. With elastic collisions,
the horizontal velocities swap and the vertical velocities stay the same.
Use `--pair` to enable attraction too.

### What the model controls

The model chooses the canvas, population, color, radius, interaction range
and equations for motion, radial acceleration and contact impulses. hushc
validates the plan and compiles the equations to native assembly. A build
runs a frame and checks the numeric rules before publishing the executable.

The runtime supplies equal masses, reflecting walls, seeded initial conditions,
input, a uniform grid, parallel processing of large populations and rendering.
Gravity in this example stops beyond four pixels. Inside one diameter, the
force uses the diameter as its minimum distance. Contacts are sampled at
discrete steps, so fast bodies can tunnel and dense clusters can exceed the
pair budget. This first application format targets 2D simulations with those
capabilities. General window layouts and arbitrary event handlers are outside
its current scope.
