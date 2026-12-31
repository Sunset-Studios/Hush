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
you run it without a model. The first build downloads SDL2. From the repository root, run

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
For nearby items, request a count, sum of another field or a directional
exchange within a distance. Specify which two fields give the coordinates.
For example, ask for the sum of all other stores’ sales within 20 pixels of
each store. Items are excluded from their own queries. Coincident items
contribute to counts and sums. They have no direction for a vector exchange.

### How collections run

Both application formats lower to the same fixed-size array of named records.
At initialization each numeric field can use the item index, a constant or a
seeded uniform distribution. Each tick runs spatial reductions, maps the
resulting records to their next values and then draws circles or rectangles.
A command can map all records between ticks. Up to eight radius queries share
a uniform grid. The runtime visits each candidate pair once and tests exact
squared distances, including the cutoff. It restores the original item order
after the grid traversal. Large grids distribute disjoint bands to workers.

Counts and sums reset every tick. Sums read fields that stay unchanged during
the traversal. Directional operations add a signed amount along the line
between the points to one vector and subtract it from the other. Overlapping
updates to vectors are sequential, so multi-item results can depend on visit
order. Reflect, wrap and clamp apply after the map. Queries use Euclidean
distance even when the map wraps. Dense neighborhoods can exceed the work
budget. This is a bounded collection model with no insertions or deletions
during a tick.

### Open a window or check a frame

```sh
cd compiler/examples/meters
./build/program --window
./build/program --state 3 boost
./build/program --frames 60 meters.ppm
./build/program --budget 240 60
```

Both application types support `--window` with bundled SDL2. Press Space to pause, type a command and press Enter, or press
Escape to exit. Live reload is terminal-only. Headless modes need no graphical session.

Canvas apps expose `--state` to print field names and rows as JSON. Here,
`boost` runs before three ticks, so the first height should be 23. Use
`--rgb 3 boost` for the same sequence as raw RGB frames. Build checks exercise
callbacks and rendering. Check the output against your intended behavior too.

Both app types support `--budget FRAMES FPS`. The command fails if the 95th
percentile update and rasterization time exceeds the frame budget (16.67 ms
at 60 FPS). The measurement excludes window presentation and file I/O.

## Run a 2D simulation

Fireflies uses the compact 2D vector planning format in `Application.md`.
The bundled version needs no model. The first build downloads the selected libraries. From the repository root, run

```sh
hushc run compiler/examples/fireflies
```

The live terminal view shows a scaled preview. Type a command and press Enter.
Use `pause` to toggle motion, `right` in the bundled plan to add rightward velocity, `reset` to
restart, `reload` to switch to a newly built executable or `quit` to exit.
The bundled app also supports [save, load and screenshot](#native-libraries-and-dependencies).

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

Reload transfers named fields and the tick over a pipe to the new process.
It keeps as many rows as fit and initializes any extras. Use the command
names shown in the terminal after each rebuild, since the model chooses them. The simulation
resumes unpaused. A failed build leaves the last verified executable available.

### Render and measure

```sh
./fireflies/build/program --frames 240 final.ppm
./fireflies/build/program --probe '[3,2,20,20,-1,-3,22,20]'
```

The first command advances 240 fixed steps of 1/60 second and rasterizes
each frame to an RGB buffer. It reports average throughput, mean and 95th
percentile frame times, and how many frames exceeded 16.67 ms. Saving the
last frame to a new file happens outside the timer. Terminal display, window
presentation and disk I/O are separate from this benchmark. To pipe all
frames to a video encoder, use `--rgb 240` for tightly packed RGB24 on stdout.

The second command supplies two records and prints their values after one
tick. `--probe` accepts complete rows in the same alphabetical field order
shown by `--state`. For this example the order is `vx, vy, x, y`. An optional
integer mask selects queries by bit position, starting with bit zero. For
example, append `2` to run only the second query. This replaces the old
`--pair` and `--isolated` options.

### What the model controls

The compact planner chooses the collection size, randomization, drawing
style, edge behavior, per-axis map, commands, continuous rate and instantaneous
exchange with their cutoffs. These expand to ordinary field assignments and
radius queries. The runtime projects vector differences onto the line of
centers and exposes the positive component to expressions. The model chooses
the formula. This example uses discrete steps, so fast items can tunnel.

## Native libraries and dependencies

To add native features, create `Features.md` next to `Application.md` or
`Canvas.md`. The bundled [Fireflies example](examples/fireflies/Features.md)
uses this paragraph.

> Show the simulation in a window. Let me save the current simulation in a local database and load it again after restarting the app. Let me take a PNG screenshot of the current frame.

For a single-file build, put the paragraph under `## Features` at the end of
the file instead. Build the folder with `/hushc build` in Hush or
`hushc build FOLDER --model NAME`. The model chooses operations from a
fixed catalog. The lock records that selection separately from the simulation
plan so you can change the feature request without regenerating the math.

| User request | Operation | Bundled library | How to use it |
| --- | --- | --- | --- |
| Window and keyboard | `sdl2.window` | SDL2 | Start with `--window` |
| Save current state | `sqlite.save` | SQLite 3 | `save state.sqlite` |
| Restore a save | `sqlite.load` | SQLite 3 | `load state.sqlite` |
| Capture the current frame | `libpng.screenshot` | libpng 1.6 | `screenshot frame.png` |

### Try Fireflies without a model

The first native app build needs network access and a C build toolchain
(`cc`, `ar`, `make`, a shell, `curl`, `shasum`, `tar` and `unzip`). On macOS
use the Xcode Command Line Tools. On Linux, the available display development
headers at build time determine which SDL video drivers are included.

From the repository root, build the bundled example and inspect the selected operations.

```sh
hushc build compiler/examples/fireflies
cd compiler/examples/fireflies
./build/program --bindings
./build/program --window
```

Type a command and press Enter in the window or the live terminal. Pause
before saving if you want to compare the same frame visually. File names
are relative to the process working directory. Without a name, the commands
use `state.sqlite` or `frame.png`. Saving replaces one slot in the database.
Screenshots require a new filename. Window input accepts lowercase ASCII
file names. For paths with spaces, pass the whole command as one argument.

For a repeatable headless run, use two separate processes. The first advances
60 ticks and saves. The second loads the same state and captures it before
advancing another 30 ticks. Each prints the final tick, fields and rows as JSON.

```sh
./build/program --do 'step 60' 'save demo.sqlite'
./build/program --do 'load demo.sqlite' 'screenshot demo.png' 'step 30'
```

A checkpoint stores the tick, all numeric values and the spatial ordering.
The loader checks the format version, dimensions, field names, count and grid
presence before replacing live state. Live reload can migrate fields across
edits. Disk saves require a compatible layout. A database holds state only.
The executable supplies the current update rules.

### How bindings work

The [catalog](libraries/catalog.json) documents each operation for the model
and declares its hooks, argument mappings, checks and resource cleanup.
The model selects IDs only. Applications without a feature request retain
the window by default. The lock stores the selection. Library versions and
SHA-256 digests are pinned by the compiler's [build recipes](libraries/build.sh).

On a cache miss, hushc checks the source archive digest and builds static
libraries under `~/.cache/hushc`. Later builds reuse them offline. The C
preprocessor expands the selected headers. hushc orders named arguments
by their declarations. A `doc:` key resolves a parameter by its Doxygen
description, such as “the width of the window” for SDL’s `w`. hushc emits calls into `.hush/native.c` and compiles them
against the real types and macros. Positional arguments cover unnamed
parameters and callbacks. The host runtime provides buffers, checkpoint
validation and input handling. The linker combines the generated object,
static archives, runtime and application assembly.

Copy `build/program` to a compatible OS and CPU. It includes the selected
libraries and their notices (`--licenses`). Platform frameworks, the system
runtime and display drivers remain OS dependencies.

To extend an existing hook, add a trusted catalog entry with its documentation
and call sequence. New packages also need a pinned build recipe. New data
or interaction types can require a new runtime hook. Project Markdown cannot
inject C expressions, SQL, downloads or build scripts.


### Discover an image codec

Create `Library.md` beside `Application.md` or `Canvas.md`. For example, add
this sentence to a copy of Fireflies.

> Use QOI for lossless snapshots of the current frame. Keep the colors exactly as displayed.

Send `/hushc build` in Hush. From the project folder, run

```sh
./build/program --bindings
./build/program --do 'step 4' 'export frame.qoi'
```

The export command requires a new filename. You can keep the window, PNG
and database requests in `Features.md` alongside it.

The [source inventory](libraries/headers.json) pins the upstream header and
license by URL and digest. There is no QOI entry in the operation catalog.
hushc extracts public declarations and documentation and asks the model to
identify the in-memory encoder, decoder, descriptor fields, parameter roles
and deallocator. It checks these against the preprocessed header and compiles
a probe that round-trips RGB images and tests output bounds. A failed proposal
can be repaired twice. Failed verification preserves the last published app.

Inspect `.hush/hushc.lock` for the mapping and `.hush/codec.c` for the generated
calls. Matching cached mappings go through the same checks again on build.
The finished executable includes the library and its license.

This first discovery interface supports one trusted single-header lossless
RGB codec per app. It expects an implementation guard, a flat integer image
descriptor and allocated buffers with integer lengths and `free` ownership.
QOI is the first pinned source. Other ABI shapes need additional compiler
support. Model responses cannot supply native source or package URLs.

### Discover C library operations

`Foreign.md` adds named commands to a Canvas or Application project. The
model reads the request and public header, then selects calls and cleanup
functions. The compiler checks their signatures, generates the calls and runs
your examples before publishing the executable. You supply the behavior you
want and a trusted source inventory. You do not need a binding file.

From the repository root, choose a source inventory and a new project folder.

```sh
export HUSHC_SOURCES="$PWD/tools/tests/hushc_live_sources.json"
mkdir my-app
cp compiler/examples/fireflies/Application.md my-app/
```

Create `my-app/Foreign.md` with one section per command. The examples use
an array of string arguments and a JSON result or `error`. hushc withholds
the examples from the model.

```md
## calculate
Use TinyExpr to compile the input expression without variables, then evaluate
the compiled expression and return the numeric result. Release all resources.
Do not use the one-shot shortcut.

- ["6*7"] => 42
- ["sqrt(81)+0.25"] => 9.25
- ["1+"] => error

## settings
Use inih to parse a zero-terminated INI string already in memory. Return all
rows from the callback with section, name and value, in order. No files or explicit length.

- ["[display]\nwidth=1600\nheight=900"] => [["display","width","1600"],["display","height","900"]]
- ["[broken"] => error
```

Build with a configured model. In Hush, start the app with the same environment
variable, select the project and send `/hushc build`. From a shell, run

```sh
hushc build my-app --model NAME
my-app/build/program --call calculate 'sqrt(144)+5'
my-app/build/program --call settings $'[display]\nwidth=1600'
```

The commands print `17` and `[["display","width","1600"]]`. Inspect
`.hush/foreign.c` for generated C and `.hush/hushc.lock` for proposals and
verified status conventions. Rebuilding rechecks cached proposals. After a successful build,
hushc retains each operation's examples across edits. Removing a verified
operation or changing the answer for an existing input fails the build.
Use `hushc verify my-app settings` to replay one command against the saved binary.

**Trust boundary.** Set `HUSHC_SOURCES` to an absolute path you control.
The [sample inventory](../tools/tests/hushc_live_sources.json) contains
package names, HTTPS bases, filenames and SHA-256 hashes. Add a package by
pinning one public header, its C sources and license. These sources are
compiled and executed locally with your permissions. Only use reviewed
packages with APIs appropriate for the application. Native tests have time
limits and run without inherited environment variables. They are not sandboxed.

**Current limits.** Each command uses one package. Discovery reads the first
4,500 characters of its header for model context and checks the preprocessed
declarations. It supports named C parameters, strings, common numeric types,
simple scalar chains, distinct typed handles with unary release functions,
and one synchronous integer callback with a context pointer and string or
numeric columns. Callback output is buffered up to 64 KiB. It assumes optional
pointer/count pairs may be empty and callback data is borrowed for the duration
of the call. Variadic calls, asynchronous callbacks, general struct passing and
arbitrary pointer ownership are outside this interface. All commands remain available
through `--call`.

### Use a function in a canvas

With the same inventory, start a separate folder called `bars`. Put this in
`bars/Foreign.md` to give a library function a local name.

```md
## curve
Use AHEasing to compute the quadratic ease-in curve of one progress value. Only ease in.

- ["0"] => 0
- ["1"] => 1
```

In `bars/Canvas.md`, describe where the result goes.

> Make a 320 by 180 black canvas with four cyan rectangles. Each item has
> progress initially 0.25*i and level initially 0. Every tick update only
> level to 16 * curve(progress). Use the supplied curve function by name.
> Draw each at x=40*i, y=20, width 20, height level. No actions.

```sh
hushc build bars --model NAME
bars/build/program --state 1
hushc verify bars curve
hushc inspect bars --graph
hushc inspect bars --ir
```

The expected levels are 0, 1, 4 and 9. Change “quadratic” to “cubic” and rebuild.
The levels should become 0, 0.25, 2 and 6.75. The graph links each callback to
`foreign/curve` when it uses that name. That operation depends on a public
declaration such as `extern/aheasing/CubicEaseIn` and its pinned package.
Changing the selected symbol changes the calling function's cache key.
The other callbacks can reuse their compiled code.

The IR lists public declarations for commands, including cleanup functions.
For direct calls, look for `ForeignCall` in the IR and the library symbol in
`hushc inspect bars --assembly`. Direct calls currently require a single
function with up to eight named floating-point arguments, a floating-point
result and no cleanup. Both `float` and `double` are supported on ARM64 and
x86-64. Choose functions appropriate for repeated calls on every item.
For other numeric operations, hushc generates a native adapter from the
same checked call sequence used by `--call`. A canvas expression can therefore
use an integer parameter or a chain that creates, uses and releases a handle.

### Foreign values and resource lifetimes

Each operation has a `ForeignScope` in `hushc inspect PROJECT --ir`. It records
typed inputs, call results, borrows, the output and releases. Use
`hushc inspect PROJECT --graph` to see which library declarations it depends on.
hushc reconstructs the scope from the approved header on every build.

By default each call owns its temporary handles. A later call in the same
operation can borrow a handle by matching its C type. hushc requires a matching
unary release function for every owned handle. It releases acquired handles
in reverse order on success or a checked error, including partial construction.
The compiler rejects ambiguous ownership such as two live handles of one type.

For a reusable native context, add `Lifetime: application` on its own line
inside the relevant section of `Foreign.md`. The first call must construct an
owned handle without arguments. A later call or field access must use it, and the operation
must have numeric inputs and output. The executable creates the handle on first
use, serializes calls to that operation and releases it on normal process exit.
Other handles remain local to each call. Each command process or live reload
starts fresh. Only opt in when the library permits reuse. An operation that
mutates its context must handle its own recovery after errors.

Numeric expressions accept up to eight inputs. The adapter checks `unsigned char`, `int`,
`unsigned int`, `size_t`, `float` and `double` before calling C. Integer inputs
must be integral and in range. The numeric interface limits `size_t` to
0 through 2⁵³ − 1. Nonfinite results fail the call.

Text, byte spans and synchronous callbacks are available through `--call`.
A borrowed string result can be printed or passed to the next call. For a
`const unsigned char *` followed by a `size_t` named `len`, `length` or `size`,
the adapter borrows the argument bytes and supplies their length. Command
arguments cannot contain embedded NULs. Native pointers never become numeric
canvas values. These checks rely on the library honoring its C contracts and
the selected cleanup functions having the intended semantics.

### Native records and buffers

Describe the operation in `Foreign.md`. For example, suppose an approved
package named `fixture` creates a table with two rows whose initial values
are 1 and 2. Its public header exposes a pointer to the rows and an element
count. The [native test](tests/foreign.rs) contains this small example library.

```md
## adjust
Use fixture to create a table, write the value field of the row at the
requested index in its rows array, then return the total of the updated
table. Free the table.
Lifetime: application

- ["0","4"] => 6
- ["1","5"] => 6
- ["2","4"] => error
```

Each verification example runs in a separate process with a fresh table.
Inside one running canvas, `adjust(i,4+i)` for items 0 and 1 produces totals
of 6 and 9 on the first tick and 9 and 9 on the second. Each operation has
its own owner. Separate commands do not share a table.

The model selects public names. The C compiler measures record size, alignment,
field offsets and element stride on the build host. Inspect the measurements in
`hushc inspect PROJECT --graph` under `scopes.adjust.memory.layout`. Each
selected field has a graph dependency such as `layout/fixture/Table/rows.value`.
The IR includes the owner, index and typed load or store. The native adapter
checks bounds before access and performs cleanup on checked failures.

- The owner must be a pointer to a public C typedef struct. A single-field operation can
  access one numeric field, an inline array, or a counted pointer. An element
  can itself be a record with a numeric member.
- A pointer needs a matching `size_t` field such as `rows_count`, `rows_len`
  or `rows_length`. A single pointer can also use `count`, `len` or `length`.
  Use only libraries where this value is the number of live elements.
  The compiler cannot independently verify the allocation behind a C pointer.
- After ordinary numeric arguments, arrays take a zero-based index and writes
  take the new value. A write returns the stored value or the result of a
  final numeric call that borrows the updated record. Indexes must be integral.
  Null buffers, invalid indexes and values outside the field type fail.
- Opaque handles remain callable. Direct access excludes bitfields, unions,
  flexible arrays, pointer chains and writes through const views. The compiler
  does not expose addresses to canvas expressions.

### Compute across native buffers

For a whole-buffer operation, describe what changes for each element and
what number to return. Using the same test package, add this to `Foreign.md`.

```md
## transform
Use fixture to create a table. For each row, set its byte tag to the
argument plus the zero-based row index. Replace its value with the result
of calling amplify on the old value plus its new tag. Return the sum of
the updated values. Keep the table for the next call.
Lifetime: application

- ["2"] => 16
- ["0"] => 8
- ["0.5"] => error
- ["255"] => error
```

Here `amplify` doubles its argument. Starting with 1 and 2, the first
`transform(2)` writes 6 and 10. A second call in the same process returns
42. Calling it in a per-item canvas update traverses the table once **per
item**. Use a single controller item for one traversal per tick.

The model selects a field to iterate over, up to eight numeric parameters,
ordered updates and a reduction. The accumulator starts at zero and takes
the result of each iteration after the writes. A scalar field spans one
iteration or supplies the same location across an array. An empty traversal
returns zero. Formulas support arithmetic, comparisons, conditional selection,
math functions and public floating-point calls from the selected header.

The native kernel borrows one record from a zero-argument constructor.
It checks that all arrays cover the requested range before the first write.
A kernel can touch up to 16 fields, perform up to 16 assignments per element
and visit up to one million elements. Integer stores require exact values in
range. Nonfinite arithmetic fails. Earlier writes remain visible if a later
operation fails on a retained record. Library calls must keep storage and
counts valid throughout the traversal.

Use `hushc inspect PROJECT --ir` to see `MemoryEntry`, `ForeignLoad`,
`ForeignStore` and `ForeignCall`. Each kernel compiles as a separate cached
unit. The C adapter handles construction, locking and release. The ARM64
and x86-64 backends generate the loop and field accesses.

### Discover a native session for a collection

The [sandbox](examples/sandbox/Canvas.md) starts from one English brief. The
trusted inventory pins upstream source and build options. The model reads
public declarations and chooses the lifecycle calls, record fields, commands,
rendering and persistence. From the repository root, run

```sh
export HUSHC_JSON_MODE=1  # requires a provider supporting JSON Schema
export HUSHC_SOURCES="$PWD/tools/tests/hushc_sandbox_sources.json"
hushc build compiler/examples/sandbox --model MODEL
cd compiler/examples/sandbox
./build/program --window
```

Type `twin` and press Enter to add two disks. Try `undo` to remove the last one, then `drop 320` to add another.
Use `save scene.sqlite`, `reset` and `load scene.sqlite`. Press Space to pause.
The build requires a running model provider. Only use reviewed libraries
whose lifecycle matches the requested operations.

For this mode name a trusted package directly in Canvas.md. hushc supports
a global session with zero-argument start, update and shutdown calls, numeric
configuration and constructors taking a two-component floating record followed
by floating parameters. The first update opens one global session. Each
occupied slot acquires a handle on its first update. The session keeps those
handles and library-internal state across frames. Removing an item uses a
separately discovered destructor. A reset, successful load, clear, native
failure or shutdown closes the session and releases its remaining objects.
The library must own its objects until individual release or shutdown.
Use `HUSHC_TRACE_NATIVE=1` to trace those transitions on stderr.

The collection holds up to 32 items plus an optional fixed instance. Respect
the library's capacity. Checkpoints and live reload preserve the tick and
selected numeric fields. Native addresses and internal solver state stay in
the process, so a restored simulation can diverge after complex contacts.

### Describe event handlers

Add an optional section after the main description in `Canvas.md` or
`Application.md`, before inline features. For example, a canvas with a
`boost` action can say

```md
## Behavior
Every 60 frames, boost the bars.
The command "double" boosts the bars twice.
```

Each event becomes a function in the semantic graph. The compiler lowers
conditions, arithmetic, loops and calls through the same register IR used for
numeric kernels. Use `hushc inspect PROJECT --ir` or `--assembly` to inspect
the result. Look for `app_frame`, the named command functions and, for a
discovered collection, `scene_draw`.

An event may call another command, pass a computed number, repeat an action
with a zero-based index, clear the world or skip a frame update. Timers run
before the normal update, starting at their first period. Conditions can read
the tick, input, capacity, current count and the number of highlighted objects
at event entry. Counts reflect insertions and removals earlier in the handler.
The runtime checks the full list of requested operations before changing a
native collection. It also supplies the library session, drawing primitives,
window and file services.

The compiler accepts up to 16 guarded blocks with 16 calls each and up to
256 operations per event after expanding loops and nested calls. Recursion
is rejected. A change to this section can reuse the base plan. The lock
records the event program and the semantic graph tracks `behavior/events`.

### Remember values across commands

Add a `## State` section before `## Behavior` in either app format. Describe
what needs to survive from one event to the next and give each value a
starting point. For example, append this to the Meters brief.

```md
## State
Keep a counter of taps, starting at zero.

## Behavior
The command "tap" adds one to the counter. Within that same command,
if the new count equals three, boost the bars and reset the counter to zero.
```

Build with a model, then try `build/program --state 1 tap tap tap` in the
project directory. Look for a first bar height of 21 and a counter of zero.
Try four taps before the same frame. The first bar should still be 21,
with one tap counted toward the next boost. This catches a reset that runs
once per frame instead of during the command. Use `--state` or `--do` to
inspect the values under `state` in the JSON output.

The model can define up to eight named records with eight fields each.
Fields can hold real numbers, integers from −(2⁵³−1) to 2⁵³−1 or Boolean
flags (stored as zero or one). Identify fixed settings as constants. The
compiler rejects writes to constants and asks the model to repair missing
updates to mutable fields. When one action reads a field that another
action writes, hushc can ask the model to check their order against your
brief. This review stays within a single block or consecutive unconditional
blocks of the same event and period. It only accepts a permutation of the
original actions with distinct names. Keep examples of expected results to
check the chosen order.

A handler can change fields, call other
handlers that share the same records, and call numeric operations discovered
from `Foreign.md`. The same expression checker handles canvas formulas,
conditions and assignments. A handler can also inspect the first and last
active rows as they were at event entry. Check for a nonempty collection
before reading either row.

Reset and clear restore the initial values. SQLite saves and live reload
preserve state when record names, field names, order and types match.
Native references are rebuilt for each event. In the semantic graph, look
for `type/AppState`, `type/Record_…` and the `fn/app_…` handlers. Collection
storage, library lifetimes and drawing still use host services.
