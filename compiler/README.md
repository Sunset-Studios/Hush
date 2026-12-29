# hushc

Write a program in Markdown. Hush asks a model to translate the prose into
small typed functions. hushc checks their types, emits ARM64 assembly and
runs your examples before publishing a native Mac executable.

![A sailboat between mountains, reflected in the lagoon at sunset](examples/lagoon/preview.png)

*Last light on the lagoon* was rendered by the [Markdown CPU ray tracer](examples/lagoon/Project.md).
It uses 74 triangles, a perspective camera and a second ray for the reflection.

## Recursive planning

On Apple Silicon, install Rust 1.89+, Xcode Command Line Tools and Hush.
Run `cargo install --locked --path compiler --force` from the repository root.
Open `compiler/briefs/ember` as your Hush project, connect a model and send
`/hushc rebuild`. The only source is [Goal.md](briefs/ember/Goal.md).
Try `/hushc emit` on other hosts for assembly without execution.

The recursive planner starts with `int run()`. The model proposes a helper
interface, then writes the caller. hushc type-checks that caller before
asking the model to expand the helper. The model decides whether to solve
a task directly or delegate more work. If a child cannot be implemented,
its parent can change the interface. The search allows three proposals per
node, up to three attempts per body, 48 requests during planning and a
maximum of six edges below the root.

Write the goal first, then `## Examples` as in Task.md below. For programs
that process items, optionally insert `## Details` before the examples.
Its first paragraph describes one item. The planner uses that paragraph
to ask for a helper signature in the next planning step. The complete
details go to the model when it implements individual items. Keep the
overall behavior and output order in the overview. Numeric data and
acceptance cases stay out of the initial prompts.

Look in `.hush/hushc.lock` to see the resulting graph and repairs. Use
`/hushc build` to reuse a matching lock. To render Ember with a camera height
of 24, run this from the project directory after the native build.

```sh
./build/program --out ember.rgb '[24]'
```

The result is a 160 by 100 raw RGB image. The numeric example checks the
pixel count. The independent CI test checks every channel at five heights.

## Plan a program from Task.md

To try the general planner, put [Task.md](briefs/prism/Task.md) alone in an
empty folder. Select the folder and a model in Hush, then send `/hushc rebuild`
on Apple Silicon after the installation below. Use `/hushc emit` to stop at
assembly on other hosts. Inspect `.hush/hushc.lock` for the plan, function
bodies and repair history. Subsequent builds reuse the lock if the goal,
table header and prompts are unchanged.

Describe the behavior in prose, followed by `## Examples` with lines like
`[3, 4] gives [7]`. Optionally add a numeric Markdown table under `## Data`
or byte checks under `## Probes` such as `[] at 0 gives 42`. Planning sees
the goal and column names. The compiler supplies table values locally and
uses examples and probes to check native builds. Failed checks can send
diagnostics and generated code back to the model.

The model chooses the record fields, signatures, call graph and execution
order, including loops and recursion. hushc checks the plan before asking
for individual bodies, checks their signatures and calls, then compiles
them together. The entry point is numeric `run()`. The existing single-worker
backend supports integers, doubles and record pointers, up to 32 record
types and 32 functions with eight parameters each. See the
[planning prompt](prompts/task_plan.md) for the exact limits.

### Replay Prism on Apple Silicon

From the repository root with Rust and Xcode Command Line Tools installed, run

```sh
cargo install --locked --path compiler --force
hushc build compiler/briefs/prism
PRISM_PREVIEW=prism.ppm node tools/tests/hushc_prism.mjs compiler/briefs/prism/build/program
```

The CLI uses the checked-in lock captured from an interactive Codex session
through the Hush gateway bridge. Prism's nine functions implement the camera,
sphere tests, hard shadows, mirror floor and raw RGB output. The external test
compares three views with an independent renderer and saves the first as
`prism.ppm`. It checks this interpretation of the brief, including its chosen
sky and floor colors. Fresh generations can make different choices.
The brief's numeric examples by themselves check only the pixel count.

## Start with a brief

On Apple Silicon install Rust 1.89+, Xcode Command Line Tools and Hush,
then run `cargo install --locked --path compiler --force` from the repository
root. Connect a model in Hush and select `compiler/briefs/energy` as the
project. Its entire [Brief.md](briefs/energy/Brief.md) reads

```md
# Signal energy

Report the total energy of a list of signed integer signal readings.
Each reading contributes its square. Empty signals have zero energy.

## Examples

[] gives [0]
[-3, 4] gives [25]
```

Send `/hushc run run [-5, 12]` in Hush. Expect `[169]`. The executable
is `build/program`. Try `./build/program run '[2,3]'` from the project
folder. Send `/hushc rebuild` to discard cached answers for this build.

A standalone brief currently supports signed integer array reductions.
The model proposes one to four scalar transformations and a reduction.
Hush generates the entry point first, then generates the helpers it calls.
Each helper takes one integer and returns one integer. The compiler checks
signatures and types, links on the Mac and runs your examples before
publishing. Keep each input and expected result on a single line under
`## Examples`. These checks stay local. Look at the `@plan` entry in
`.hush/hushc.lock` to see the proposal and the other entries for generated
definitions. A proposal can contain unused helpers.

### Compose a renderer

For larger programs, supply a reusable Markdown library. From the repository
root, create a fresh folder with one of these commands.

```sh
node tools/hushc_scene.mjs lagoon ./my-lagoon
node tools/hushc_scene.mjs solstice ./my-solstice
node tools/hushc_scene.mjs tidepool ./my-tidepool
```

Select the new folder in Hush and send `/hushc export image.ppm`.
Open `build/image.ppm`. First builds can take tens of minutes with local
CPU inference. The setup script packages two files.

- `Brief.md` contains the [scene goal](briefs/tidepool/Brief.md), numeric
  acceptance cases and a local geometry table.
- `Library.md` is identical for all three projects. It groups the detailed
  prose already in the renderer examples by capability. No generated code
  or lockfile is imported. The library supplies the underlying algorithms,
  record layouts, function contracts and supported image sizes.

Each library option starts with `# role option - description` using
lowercase identifiers. Its body contains the usual Project.md sections.
The model sees the goal and option descriptions, chooses one option per
role and sets the worker count. The selected sections are translated
individually. Unknown options, duplicate definitions and incompatible
interfaces fail the build. The compiler has no built-in rendering roles.
Changing only geometry preserves the plan and generated definitions.
Changing the brief or option descriptions requests a new plan.

To run the live Apple Silicon checks below with the brief frontend, set
`export HUSHC_BRIEFS=1` first. Use `HUSHC_SCENE=energy` for the standalone
test. Without that flag, the scene tests use their original Project.md files.

## Generate a grid from scratch

Open [Moon](briefs/moon/Grid.md) in Hush by selecting `compiler/briefs/moon`.
Send `/hushc build`. From that folder run

```sh
./build/program --out moon.raw '[64,64,50]'
(printf 'P5\n128 128\n255\n'; cat moon.raw) > moon.pgm
```

Moon traces parallel rays at a sphere. Change its center and radius on the
command line. Give each raw export a fresh name. The executable writes
one byte per cell in row order. The shell command adds a PGM header.

The experimental `Grid.md` frontend accepts a single document. Describe the
scalar calculation and the ordered numeric inputs first. Put grid dimensions
and conversion to a byte in the last paragraph before `## Examples`. Each
example pairs an input array with the expected pixel count. Optional
`## Probes` lines like `[64,64,50] at 8256 gives 255` check individual
zero-based byte offsets during native builds.

The model names the record and its ordered double fields, the cell function
and its numerical dependency. hushc generates the input loader and traversal.
The cell and value functions share a record pointer and integer coordinates. Further helpers infer parameters from their callers. All return a double.
Calls to additional helpers trigger further generation up to five levels.
The compiler rejects cycles. Inspect the plan, call graph, definitions and
repair diagnostics in `.hush/hushc.lock`. Hush can retry a failed definition
up to three times using compiler diagnostics or a failed example. A passing
probe covers only that byte. Use independent tests for the full output.

For live validation on Apple Silicon with the Hush dependencies installed,
run `cargo build --locked --manifest-path compiler/Cargo.toml` from the
repository root, then `HUSHC_SCENE=moon bash tools/tests/hushc_live.sh`.
The test starts with Grid.md alone and checks six images against a separate
ray equation solver. No rendering library or previous lock enters the build.

## Render your first image

Use an Apple Silicon Mac with Rust 1.89 or newer and Xcode Command Line Tools.
From the Hush repository root on `experimental/hushc-phase1`, run

```sh
cargo install --locked --path compiler --force
hushc export compiler/examples/lagoon sunset.ppm
open compiler/examples/lagoon/build
```

Look for **`sunset.ppm`** in the folder that opens. It is a 384 × 240 RGB
image in binary PPM format. Use a PPM viewer or convert it to PNG with
ImageMagick if installed.

```sh
magick compiler/examples/lagoon/build/sunset.ppm sunset.png
```

The example ships with [hushc.lock](examples/lagoon/hushc.lock), the seven
definitions previously generated by Qwen through Hush. This path recompiles
them locally with the geometry from the Markdown table. No Hush setup, API key
or model download is needed. Cargo may download Rust dependencies on first use.
Exports create a new file. Pick a new name for each render.

**Try an edit.** In the Data table at the bottom of [Project.md](examples/lagoon/Project.md),
find the sail color `255 | 241 | 196` and change it to `80 | 220 | 240`.
Run the export again with `turquoise.ppm`. The geometry and colors are embedded
in the executable, so the sail and its reflection change together.

## Render Solstice on four threads

![Turquoise crystal casting a shadow on a stepped platform above a lake](examples/solstice/preview.png)

Run this from the repository root after installing hushc.

```sh
hushc export compiler/examples/solstice crystal.ppm
open compiler/examples/solstice/build
```

[Solstice](examples/solstice/Project.md) extends the lagoon renderer. Each
worker renders a band of scanlines using the same 3D bounding volume hierarchy (BVH). The builder scores candidate splits along all three axes
using the surface area heuristic (SAH). Primary rays, lake reflections and
shadow rays all traverse the same tree across all workers.

The Data table has one triangle per row. The first nine numbers specify
three vertices. The remaining columns hold RGB, a unit normal and an
emission flag. Change the flag from `0` to `1` to make a matte triangle
self-lit. Emissive surfaces keep their color and do not illuminate nearby
objects. Matte surfaces receive ambient light and a directional light
with hard shadows. The lake reflects the scene once.

To translate every section from scratch, add only `compiler/examples/solstice`
as a Hush project and send `/hushc export fresh.ppm`. The checked-in
lockfile is for offline CLI builds. Use `/hushc rebuild` to clear the effect
of any previous model generations in the Hush project cache.

**Check determinism.** Replay the same four bands on one thread with
the standalone binary. Use fresh output filenames.

```sh
cd compiler/examples/solstice/build
HUSHC_SERIAL=1 ./program --out serial.ppm '[]'
cmp crystal.ppm serial.ppm
```

## Render Tidepool

![Glass, copper and gold spheres on sunlit clay](examples/tidepool/preview.png)

[Tidepool](examples/tidepool/Project.md) traces 640 × 360 pixels with a
thin-lens camera, jittered samples, diffuse bounce lighting and up to
12 bounces. The eight workers read one shared tree of 44 spheres. For a
quick preview followed by the full 96-sample render, run from the repo root

```sh
hushc build compiler/examples/tidepool
cd compiler/examples/tidepool/build
./program --out quick.ppm '[1]'
./program --out tidepool.ppm '[]'
```

Any nonempty input selects one sample per pixel. The full render also
works directly with `hushc export compiler/examples/tidepool tidepool.ppm`
from the repository root. Pick new filenames for repeat renders.

| Material column | RGB in linear space | Parameter |
| --- | --- | --- |
| 0 · diffuse clay | Lambertian albedo | Unused |
| 1 · metal | Normal-incidence reflectance | GGX roughness, e.g. 0.16 |
| 2 · glass | Tint per crossing | Index of refraction, e.g. 1.51 |

The glass uses Snell refraction, Schlick reflectance and total internal
reflection. Diffuse surfaces sample a broad directional light. Shadow
rays treat blockers as opaque, including glass. This approximation misses
transmitted sunlight and focused caustics. The scene uses separate,
non-overlapping dielectric spheres in air.

### Verify a fresh Tidepool build

On Apple Silicon, install the Hush dependencies and Rust toolchain first.
From the repository root run

```sh
cargo build --locked --manifest-path compiler/Cargo.toml
export HUSHC_EVIDENCE="$(mktemp -d)"
HUSHC_SCENE=tidepool bash tools/tests/hushc_live.sh
open "$HUSHC_EVIDENCE"
```

The test starts the pinned local Qwen model and makes a new project for
each Hush route. Only `Project.md` enters the project. The text specifies
the algorithms, names, arguments and evaluation order in detail. The
numeric geometry table stays local. Each definition must match its own
model response. The test checks the ARM64 executable, the shared tree,
thread counts and SHA-256 digests of both images against a separate
brute-force renderer. It never uses the bundled offline lock as input.

The evidence folder contains the model responses, generated lock, assembly,
executable and images for each route. To try another model, select a new
folder containing only Tidepool's `Project.md` in Hush, send `/hushc rebuild`,
then `/hushc export fresh.ppm`. Different models may generate different
definitions or fail the image comparison.

## Compile the prose with a model

1. [Start Hush](../README.md#run-hush) and [connect a model](../README.md#connect-a-model).
2. In **Add project**, select only `compiler/examples/lagoon`.
3. Send `/hushc export fresh.ppm` as a project task. Open `build/fresh.ppm`.

The first Hush build translates the seven sections independently. The numeric
table stays local. Hush uses its own cache in `.hush/`, so the bundled
lockfile does not supply answers for this build. Later edits regenerate just
the changed sections. Use `/hushc rebuild` to request all definitions again.
Model requests may cost money and results can vary.

| What you want to inspect | Where to look in the project |
| --- | --- |
| Editable instructions and triangle data | `Project.md` |
| Generated definitions and example checks | `.hush/manifest.json` |
| ARM64 instructions | `.hush/run.s` |
| Definitions to keep for offline builds | `.hush/hushc.lock` |
| Standalone executable | `build/program` |

After checking a Hush build, copy `.hush/hushc.lock` to the project root as
`hushc.lock` to reproduce that translation offline. A changed prose section
requires a new translation. Edits to the Data table work offline.

You can run the finished binary without Hush or the compiler. From the
repository root, this writes a fresh image in your current directory.

```sh
compiler/examples/lagoon/build/program --out another.ppm '[]'
```

## Start your own project

```sh
hushc init my-first-project
```

This creates a new folder with one `Project.md`. Open that folder in Hush
and send `/hushc run run []`. Expect `[42]`. The first `run` is the command,
the second names the entry function, and `[]` means empty input.

Use one level-two heading per function or structure. The prose under each heading goes to
the model separately, so include the function name, parameter order, return
type and names of any helpers it calls. Write at least one example with the
input array and the expected single-value output array on the same line.
The title and introduction are for readers. Here is a complete alternative
project that writes a three-byte file with `/hushc export hello.txt`.

```markdown
# Greeting

## Write a greeting

Define the entry function named run returning an integer with no arguments.
Call byte with 72, then 105, then 10. Return three.
Empty input [] gives [3].
```

An optional `## Data` section takes a Markdown table of up to 16,384 finite
numbers. Each row must have the same width. The program sees one persistent
read-only array in row order, indexed from zero, and its length as `count`.
The ray tracer uses one row per triangle and reuses the same buffer for every
pixel. The compiler supplies checked reads and a byte stream. The Markdown
defines the intersection math, camera, shading, reflection and file format.

The output stream holds up to 16 MiB. Each call to `byte` truncates its argument
toward zero and requires the resulting integer to be in 0–255. The caller
chooses the output path. Normal builds check the return value without writing
an image. A program using byte output gets 67,108,864 combined loop checks
and calls. The lagoon example scans all triangles per ray and uses flat colors.
It is intended for small scenes.

### Parallel programs

An optional `## Workers` section contains one integer from 1 to 8. The
default is one. Each worker runs the same entry function with a zero-based
`worker` index and `lanes` total workers. Divide the work in the prose.
For example, the first row is the integer quotient of `worker * height`
and `lanes`. Stop before the first row belonging to the next worker.

### Share an allocation graph

For a shared tree, add a metadata section like the following and describe
the function `tree` under a separate heading such as `## Build the tree`.

```markdown
## Shared

tree
```

Name a zero-argument function returning a record pointer. hushc calls it
once before launching workers. It can allocate and link records, including
cycles. It must return a non-null root and cannot emit bytes. During worker
execution every call to that function reads the same root. Any attempt to
write a shared field fails, including through an alias. Allocate separate
scratch records for mutable traversal state. The graph lives through
the last join and is rebuilt for each new invocation.

Workers share immutable input and table data. Each gets its own zeroed
16,384-record arena, execution budget and equal share of the 16 MiB
output limit. The runtime adds integer return values with overflow checks
and joins byte streams in worker order. Emit a file header only on worker
zero. A worker failure prevents file creation. With `HUSHC_TRACE=1`, the
runtime reports thread IDs and function counts for every worker and dumps
the setup records for shared projects or worker zero’s records otherwise.

Solstice is a small-scene example. The exhaustive SAH search allocates
temporary boxes for each split candidate. Larger meshes can exhaust the
arena. Adding workers does not raise the per-tree capacity. Shared projects
with byte output allow 2,147,483,648 loop checks and calls per worker.

## More examples

| Goal | Tutorial |
| --- | --- |
| Learn the offline heading syntax | [Running totals](#1-try-it-offline) |
| Translate separate prose files | [Array operations](#2-compile-prose-with-hush) |
| Store records in a growing index | [Spatial grid](#3-build-a-spatial-grid) |
| Explore recursive pointers | [Point hierarchy](#4-build-a-bvh-from-prose) |
| Use double precision and multiple layouts | [Sphere BVH](#5-intersect-a-ray-with-a-3d-bvh) |

## 1. Try it offline

Use an ARM64 Mac with Rust 1.89+ and Apple's Command Line Tools. If
`xcrun --find clang` fails, run `xcode-select --install` first.

Run these commands from the **Hush repository root** on the
`experimental/hushc-phase1` branch.

```sh
cargo install --locked --path compiler --force
hushc build compiler/examples/totals
compiler/examples/totals/build/totals sum '[4,-2,7]'
```

You should see **`[4, 2, 9]`**. Each value is the sum so far. Quote the
array in your terminal so the shell passes it as one argument.

The [totals example](examples/totals/Program.md) also defines `pairs`.
Try the same input with both operations to see how they differ.

| Operation | What happens at the third value | Result |
| --- | --- | --- |
| `sum` | Add the running total 2 to 7 | `[4, 2, 9]` |
| `pairs` | Add the original neighbor −2 to 7 | `[4, 2, 5]` |

The offline compiler reads a small set of exact Markdown headings. It
supports `add`, `subtract`, `multiply`, `divide` and `modulus`, plus
`## name = scan helper` and `## name = adjacent helper`. For natural
language, use the Hush panel.

## 2. Compile prose with Hush

1. Install hushc with the Cargo command above. [Start Hush and connect a model](../README.md#run-hush).
2. In **Add project**, select just [compiler/examples/records](examples/records/).
   Hush sends eligible Markdown, previous specifications and relevant
   diagnostics to your chosen provider. Model calls may cost money.
3. Send `/hushc build` as a project task. Wait for **Verified**.
4. Send `/hushc run lows [7, 4, 6, -2, 8]` without shell quotes.

The expected result is **`[7, 4, 4, -2, -2]`**. The 6 leaves the running
low at 4. Once −2 appears, later values must be smaller to change it.

The entire source consists of [Compare.md](examples/records/Compare.md),
which defines the two-number minimum, and [Readings.md](examples/records/Readings.md),
which describes the running low. Hush asks a model to identify the operations,
choose the loop and generate the helper's ARM64 instructions. Rust emits
the scan loop, checked memory accesses and calls to that helper.

Run the finished program directly from the repository root.

```sh
compiler/examples/records/build/records lows '[9,3,8,1]'
# [9, 3, 3, 1]
```

### Write your own example

Copy the two Markdown files into an empty folder. Change the program and
operation names, explain what should happen, and give concrete examples.
Use one array operation per document. Put the input and expected output on
one line, for example `[3, 1, 5] becomes [3, 1, 1]`. The compiler uses
these written pairs in preference to model-suggested array tests.

Select that folder in Hush and send `/hushc build`. Check the inferred
operations and tests in `.hush/manifest.json` before relying on the result.

## 3. Build a spatial grid

After installing the compiler and connecting a model, select
[examples/spatial](examples/spatial) as your Hush project. The three files
describe a point, the cell calculation and a sample query in ordinary prose.
Send these two project tasks in order.

```text
/hushc build
/hushc run grid [1,0,0,42,1,3,7,9,2,1,1,2,4,0]
```

You should get **`[2, 42, 9, 0]`**. The first lookup finds two points in
the same 4 × 8 cell. The second lookup lands in the empty cell to its right.
The input is a sequence of commands, all within one invocation.

| Command | Effect |
| --- | --- |
| `1, x, y, id` | Insert a point. Keep duplicates in insertion order. |
| `2, x, y` | Append the match count and IDs for this cell to the output. |
| `3` | Release all buckets and start an empty grid. Keep earlier results. |

Try a negative coordinate directly from the repository root after building.

```sh
compiler/examples/spatial/build/atlas grid '[1,-1,-8,17,2,-4,-1]'
```

The result is `[1, 17]`. The model chooses the ordered fields, key functions
and result field, then writes the ARM64 for `column` and `row`. Inspect
`.hush/manifest.json`, `.hush/column.s` and `.hush/row.s` in the project.
The compiler generates a Rust record with C layout and uses a hash map of
growable record vectors. Storage lasts until clear or process exit.

For your own record index, describe the index and record together, name
each key function, and put a sample stream and expected output on one line.
Use one record type with up to 32 signed integer fields and one index per
prose project. Inserts follow field order and lookups follow key order.
Input and output each have a 16,384-integer limit. This supports exact
bucket lookups. Range queries and arbitrary heap objects are outside this version.

### Use records outside a grid

For an in-place array transform, describe the temporary record fields and
when the table should grow or shrink. The manifest names the type in
`structures` and selects it with the custom kernel’s `scratch` property.
Each kernel owns one initially empty table. Its generated instructions can
resize it at runtime and read or write individual fields.

| Instruction | Effect |
| --- | --- |
| `resize x9` | Set the record count to the value in x9, preserving the prefix and zeroing new fields. |
| `put x0, x9, weight` | Write x0 into the weight field of record x9. |
| `get x0, x9, weight` | Read that field into x0. |
| `resize xzr` | Release the table. Return from the kernel also frees it. |

The compiler resolves field offsets and checks every access. Negative sizes
and counts above 16,384 fail. Generated code cannot see heap addresses.

## 4. Build a BVH from prose

Select [examples/bvh](examples/bvh) as a dedicated Hush project. The four
documents describe a record, a recursive builder, a recursive point query
and the entry function. Send each task separately.

```text
/hushc build
/hushc run run [4,5,4,5,8,7,4,5]
```

The first `run` is the Hush command and the second names the entry function.
The first pair is the query. The remaining points are (4,5), (8,7) and
(4,5), so the expected output is **`[2]`**. Once built, try an empty query
result from the repository root.

```sh
HUSHC_TRACE=1 compiler/examples/bvh/build/program run '[9,9,0,0,2,2]'
```

The output is `[0]`. The optional trace on stderr shows three allocated
records and just one call to `count`. The root rejects the query before
either child is visited. Trace links are one-based allocation numbers
with zero for null. This is a 2D point hierarchy that halves the input
range in its original order. Unsorted points can produce overlapping bounds.

## 5. Intersect a ray with a 3D BVH

Select [examples/sah](examples/sah) in Hush. Send these tasks separately.

```text
/hushc build
/hushc run run [0,0,0,0,0,1,0,0,5,1.5]
```

Expect **`[3.5]`**. The ray starts at the origin and travels along positive
Z. It reaches the sphere centered at Z = 5 exactly 1.5 units before its center.

| Input positions | Meaning |
| --- | --- |
| 0–2 | Ray origin (x, y, z) |
| 3–5 | Direction (x, y, z) |
| Each subsequent group of four | Sphere center (x, y, z) and nonnegative radius |

The result is the nearest nonnegative parameter t on origin + t × direction.
It equals distance when the direction is normalized. A miss returns `[-1]`.
Each invocation builds a fresh hierarchy for one ray. Try two spheres
on the same ray with the farther sphere listed first.

```sh
compiler/examples/sah/build/program run '[0,0,0,0,0,1,0,0,10,1,0,0,3,0.5]'
```

The result is `[2.5]`. Set `HUSHC_TRACE=1` to inspect typed records and call
counts on stderr. Each record has a one-based allocation ID in print order.

The [score](examples/sah/09-Score.md) and [choose](examples/sah/10-Choose.md)
documents describe how to minimize the sum of each child's surface area
times its primitive count over centroid splits on all three axes. The
builder forces single-sphere leaves and separates one sphere when all centers
coincide. [Slab tests](examples/sah/14-Slabs.md) reject missed subtrees.
[Sphere tests](examples/sah/15-Sphere.md) resolve the actual intersections.

This example targets small scenes. It rescans candidates and allocates
temporary boxes while scoring. Those boxes share the fixed arena with the
tree, so the scene limit depends on the distribution of spheres. The example
uses 1e100 as the initial cost and far limit.

### Write a pointer project

Use “pointer” or “recursive structure” for integer projects and
“floating-point” for numeric projects. Put each record layout and function
in its own Markdown file. Name
the entry function `run`. Each request receives its own document, so name
the fields and functions it needs. Include a sample input array and a
single-number result array together on a line. Each build retains earlier
examples. Use `/hushc rebuild` to regenerate all definitions.

The model writes a small, typed C-like intermediate representation. Inspect
`.hush/manifest.json` for those definitions and `.hush/run.s` for the
ARM64 code emitted directly by hushc. The Rust wrapper parses input, owns
the arena and reports errors. The builder and traversal come from the model.
No external C compiler processes the model output.

- Define up to 32 named record types with up to 32 fields each. Fields
  can hold signed 64-bit integers, binary64 numbers or typed nullable
  pointers. Types may refer to one another in either declaration order.
- A floating-point definition switches the input array to binary64. Decimal
  and scientific notation work. Integers promote to floating point in mixed
  arithmetic. Division by zero and nonfinite inputs or results fail.
  The compiler supports square root, min, max and bounded `while` and `for` loops.
- Each invocation has a zeroed arena of 16,384 records. Addresses remain
  stable until the entire arena is released on exit. Pointer arithmetic,
  integer casts, manual frees and external calls are unavailable.
- Up to 32 functions can call one another with up to eight arguments.
  Execution stops at 128 active calls or 65,535 combined calls and loop checks. Invalid input
  indexes, null dereferences and arithmetic overflow return errors.
- The entry function reads the input array and returns one integer or double.
  A pointer project is separate from scalar, array and grid projects.

## Commands

| In the Hush panel | What it does |
| --- | --- |
| `/hushc export image.ppm` | Build, check, then write a new file under `build/`. |
| `/hushc build` | Generate, assemble, link and test. Publish to `build/NAME` only after success. |
| `/hushc run minimum 9 -3` | Build and run a scalar operation. |
| `/hushc run lows []` | Build and run an array operation on empty input. |
| `/hushc test` | Repeat the checked build, including tests for cached code. |
| `/hushc rebuild` | Regenerate with the current model and retain prior examples. |
| `/hushc emit` | Write assembly without compiling or running it. Also works on Linux. |

In a terminal, use `hushc inspect PROJECT` to view the latest manifest.
For offline projects, use `hushc run PROJECT -- OP ARGUMENTS` to rebuild
and run. For free-form projects, use Hush to rebuild or invoke the executable
directly.

## Limits and troubleshooting

- **Inputs** are two signed 64-bit integers or one array of 0–16,384 such
  integers. An array operation mutates its own input and preserves its length.
  Custom kernels and scalar functions can call multiple declared scalar
  helpers. The compiler resolves forward references and links transitive
  dependencies. Each scalar call tree permits 65,534 nested calls.
  Recursion is available in pointer projects only.
- **Loops** include inclusive prefix scans and adjacent pairs. Both preserve
  the first element. Custom loops can use checked `len`, `load`, `store`
  and `call` instructions. Each scalar or array function has a 256-line limit and a budget
  of 65,534 executed branches. Verification runs in a subprocess with a
  five-second timeout. Use trusted projects, as this provides no OS sandbox.
- **Compiler missing** means Hush could not launch `~/.cargo/bin/hushc`.
  Reinstall it or set `HUSHC_BIN` to an absolute path before starting Hush.
- **Unexpected files** can affect the result. Start with a dedicated folder
  of up to 64 UTF-8 Markdown files totaling 64 KiB. Hidden paths, symlinks,
  build, target, dist and node_modules are skipped.
- **Failed build** leaves the last executable in place. Check the task
  transcript for the failing input. Look in `.hush/` for the last published
  manifest, assembly, examples and history. Existing examples are retained by
  operation name. If behavior intentionally changes, back up and move
  `.hush` outside the project to reset expectations. Keep `.hush/` and
  `build/` out of version control.
- **Switching models** does not clear cached work. Use `/hushc rebuild`.
  Compiled objects are cached by assembly and toolchain in `~/.hushc-objects`.

## Developer tests

From the repository root, run the Rust and Hush gateway tests.

```sh
cargo test --locked --manifest-path compiler/Cargo.toml
cargo build --locked --manifest-path compiler/Cargo.toml
HUSHC_BIN="$PWD/compiler/target/debug/hushc" node --test tools/tests/hushc.test.js
```

For the **real model test**, install the Hush dependencies on an ARM64 Mac,
then run `bash tools/tests/hushc_live.sh`. This downloads checksum-pinned
llama.cpp and Qwen2.5-Coder 3B weights (about 2 GB), starts a local server on
port 18085 and runs fresh projects through Hush directly and through LiteLLM.
The lagoon test starts from Project.md alone and compares the image with an independent plane intersection renderer. For the 3D BVH project it compares ray hits with brute force, checks the bounds
and links of each node, enumerates candidate splits independently and checks
the traversal call counts. It also checks the executable architecture,
recursive record links and bounds,
subtree pruning, exact point counts, 49 scalar input pairs, 72 arrays,
cached runs and the spatial grid against a linear scan. The grid checks
include signed limits, growth, duplicates, resets and malformed streams. It uses no saved account and deletes the temporary projects
and model after the test.
