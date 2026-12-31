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

## Manage builds from Hush

Select a project in Hush agent chat and send `/hushc build`. Native builds
made by this version of hushc enter project-local history after passing their
checks. An assembly preview or a failed verification adds no entry. The
following commands use the local compiler without requesting a new plan.

| Hush command | Effect |
| --- | --- |
| `/hushc history` | List build IDs, publication state, executable name, type and archive time, newest first. |
| `/hushc live` | Resume the saved application or start the published build on first use. |
| `/hushc preview` | Open or focus the desktop panel for this project, starting the session if needed. |
| `/hushc checkpoint` | Save the worker state now and report its build and tick. |
| `/hushc optimize` | [Benchmark alternate renderers](#optimize-a-live-canvas) and promote a verified winner. |
| `/hushc optimization` | Report background progress or the latest result for this session. |
| `/hushc fresh` | Start the published application from scratch, replacing the saved session. Stop a running session first. |
| `/hushc status` | Show active ID, worker PID, simulation tick and pause state. |
| `/hushc input drop 310` | Send the sandbox's drop command. Substitute any declared canvas action with an optional number. |
| `/hushc pause` | Toggle pause and report the current state. |
| `/hushc reload` | Try the latest published application against the live checkpoint. |
| `/hushc rollback ID` | Restore the selected build. During a session, validate it against the running state before switching. |
| `/hushc stop` | End the managed session and release its native resources. |

Copy the ID from history. A unique prefix of 12–64 lowercase hexadecimal
digits also works. The published version is the disk selection. While you
edit and build, the live worker keeps running its previous version until
you request a reload. If the new worker rejects the checkpoint, the
supervisor resumes the original worker and republishes its saved files.
A rejected explicit rollback keeps the existing selection. Saved versions
passed their own tests and may still be incompatible with the current world.

Right-click Hush in the menu bar or system tray and choose **Live applications**.
The selected project can start or resume its verified application. Each active
checkout has its own submenu with the build ID, running or paused state,
preview, pause or resume, checkpoint, reload and save-and-stop controls.
Use **Reload published build** after a successful build. A failed migration
keeps the old worker. Use the preview to choose a specific rollback target.

Hush starts one `hushc daemon` per gateway on the first compile or optimization request.
Build, test, emit, rebuild, run and export share a private stdin/stdout pipe
and execute sequentially. Each request reloads project files and constructs
a fresh compiler context. Model requests go through the initiating Hush turn.
Verify, inspect, history and artifact restoration use independent CLI calls.
Live sessions remain available during model calls. Cancelling a queued build
leaves the active one alone. Cancelling the active build ends its daemon.
The next request starts a new one. Hush never automatically replays an
interrupted build. Quitting Hush releases the daemon and saves live sessions.
Update older installations with `cargo install --locked --path compiler`
and restart Hush after replacing the compiler.

The desktop panel displays RGB frames from the running native worker at up
to ten previews per second. Use its buttons to pause, resume, save, reload,
stop or roll back. Enter a command such as `drop 310` to send input. Closing
the panel leaves the worker running. Reopen it with `/hushc preview`.

Hush saves one session per project in `.hush/session` every five seconds,
after inputs and switches, and at orderly shutdown. On restart, use
`/hushc preview` or `/hushc live`. Hush checks the file checksum, revalidates
the saved executable and tests a step on scratch state. A newer published
build waits for an explicit reload. If recovery fails, keep a copy of the
session before using `/hushc fresh`. Abrupt termination can lose recent ticks.

Rebuilt applications preserve all typed rows, shared state, tick and pause
state on restart. Native contexts are recreated from typed data. Private
library memory and external resources are outside the snapshot. Older
workers save only migration fields and need a rebuild for graphical preview.

Offline rollback moves the last session to `.hush/session.previous` (one
backup) and selects the restored build for a new simulation. Rollback
restores the executable, graph, test suite, manifest, generated code,
assembly, IR and archived compiler plan. Editable Markdown and the
project-level lock stay unchanged.

The compiler keeps distinct bundles under `.hush/artifacts/` with no automatic
pruning. Keep this directory private along with the rest of the project cache.
Each graph records file digests. Restoration requires the matching verification
receipt in the local user's `~/.hushc-objects`, checks the archived bytes,
and reruns the saved checks on a private copy before publication. Keep enough
space for previous builds and temporary copies. Older builds without a bundle
need one rebuild to enter history.

For CLI use, run `hushc history PROJECT`, `hushc rollback PROJECT ID` or
`hushc live PROJECT`. The last command accepts one command per line, such as
`status`, `checkpoint`, `input drop 310`, `pause`, `reload`, `rollback ID` and `quit`.
Use `hushc live PROJECT --fresh` to replace a saved session.
It reports JSON replies on stdout and a terminal preview on stderr. Use
one managed session per project. Hush stops its workers on Gateway shutdown.
This workflow is separate from a standalone `build/program --live` process
and does not control an SDL window.

On Apple Silicon, build the checkout compiler and run
`HUSHC_EVIDENCE="$(mktemp -d)" HUSHC_EVOLUTION=history bash tools/tests/hushc_live.sh`
to exercise both English projects through Qwen, including a Gateway restart.

## Optimize a live canvas

Start the current verified build with `/hushc live` or `/hushc preview`.
Load a representative scene, then choose **Optimize in background** in the
project's tray submenu or send `/hushc optimize`. This opts into one comparison
and automatic promotion. The daemon runs one benchmark job at a time. Older
artifacts need a rebuild and reload to retain the linker inputs.

The daemon compiles two renderer variants from the verified runtime, object
files and static libraries. One paints disks and rectangles as horizontal
spans. The other also clears only the region touched on each row in the
previous frame. Both rerun the saved checks in private directories. A
benchmark replays the typed checkpoint from the session with no new input.
It compares full typed state and RGB bytes at frames 0, 1, 8 and 128.

Five rounds rotate the execution order. Each run measures 120 simulation
and drawing steps after eight warmups, excluding process startup, checkpoint
I/O, window presentation and IPC. A candidate must beat the baseline in at
least four rounds, lower the median of the mean frame times by at least 5%,
and keep the median p95 frame time at or below baseline. The fastest
qualifying variant wins. Results apply to the sampled scene. They cannot
guarantee performance or equivalence on every input.

Check **Optimization status** or `/hushc optimization` for the outcome.
`.hush/optimization.json` records the last completed measurements and any
winning candidate ID. A benchmark win alone does not confirm a live switch.
The supervisor rechecks the candidate, the running worker and published
build, then freezes the current world. It checks a byte-for-byte checkpoint
round trip and a scratch step before replacing the executable, graph and
session together. Incompatible changes leave the original worker running.
Use `/hushc status` to confirm the active ID or `/hushc rollback ID` to return
to a previous build. Optimized builds keep their selected renderer across
restarts. Rebuild the baseline before another comparison. Archived linker
inputs and winning bundles require additional project storage.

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
terminal. Without explicit IDs, matching field names keep their values by item index. New fields
and items use their initial values. Removed data is discarded.

For a single collection the model chooses up to 16 numeric fields per item in a fixed set
of up to 250,000 items. Each update or command reads the previous values
of that item and assigns its fields together. Commands can take one number.
A tick represents 1/60 second. The runtime clips up to 16 rectangles per item
to the canvas and limits total rectangle coverage to 64 million pixels per frame.
For nearby items, request a count, sum of another field or a directional
exchange within a distance. Specify which two fields give the coordinates.
For example, ask for the sum of all other stores’ sales within 20 pixels of
each store. Items are excluded from their own queries. Coincident items
contribute to counts and sums. They have no direction for a vector exchange.

### Read objects across collections

Try the [Markers brief](examples/markers/Canvas.md) and its saved Qwen plan offline.

```sh
hushc build compiler/examples/markers
compiler/examples/markers/build/program --state 1
```

The model names the collections, defines each one's fields and chooses how
to reference another item. For example, `anchors[targetId].x` looks up the
anchor selected by the current marker. At tick one, the anchors have moved
to 11 and 21. The two markers have read the previous values in reverse order,
so their y coordinates are 20 and 10. Drawing sees the completed tick.

An update, command or rectangle expression can read a field using a constant
index, the local index `i` or a local numeric field. Indices start at zero.
The compiler checks collection and field names and static bounds. A negative,
fractional or out-of-range dynamic index rejects the transition. Commands
apply to all collections defining that command. Each item writes only its own
fields. A second preallocated row buffer keeps reads consistent across a tick.

State rows are grouped by collection name in lexical order, with zeroes for
unused fields. The limits
are 16 collections, 250,000 total rows, 16 distinct field names, 16 commands,
16 shapes overall and 16 distinct object reads per collection. Spatial queries
and native batch sessions currently use the single-collection form.

### Reload a running application

Start the app with `build/program --live` or run the executable without
arguments. Rebuild the project in Hush with `/hushc build`, then type
`reload` in the terminal. A session started with an older supervisor needs
a one-time restart to gain transactional reload. SDL2 windows still need a
restart for each revision.

1. The supervisor freezes the current worker between ticks. The worker keeps
   its world, native handles and pause setting while sending a checkpoint
   over a local socket. Commands entered during the handoff stay queued.
2. A second process runs the newly published executable. It must consume
   the entire checkpoint, restore the original tick and draw the migrated
   frame. It also advances and draws a scratch world for one tick to catch
   failures that only occur with migrated data.
3. The supervisor waits for readiness and activation from that same process.
   Only then does it retire the previous worker. `Reload committed` reports
   the new process ID, original tick and pause setting. A paused app stays paused.
4. If the candidate fails to launch, rejects the state, fails the test step,
   exits early or stops responding during the handshake, the supervisor discards
   it and resumes the original worker. `Reload rolled back` reports the retained
   worker and reason. Fix the brief, rebuild and type `reload` again.

The checkpoint limit is 160 MiB. Socket operations have a 15-second inactivity
timeout. Allow memory for the original world, checkpoint, candidate and scratch
world during reload. For this standalone terminal mode, only the live handoff rolls back. The new build remains
on disk with its lock and graph. A clean launch starts that build. Validation
covers the first transition and cannot undo external effects of library calls
or recover later runtime failures. Use trusted libraries whose calls can run
in a separate candidate process.

To test on Apple Silicon after building the compiler, run this from the
repository root. Each project starts from an English brief. Hush asks Qwen
for a verified but incompatible edit, retries the failed reload and finally
builds a compatible revision. The Physac test also compares SQLite saves
made on either side of a rejection.

```sh
export HUSHC_EVIDENCE="$(mktemp -d)"
HUSHC_EVOLUTION=transaction bash tools/tests/hushc_live.sh
```

### Keep object identities across builds

Describe stable IDs in Canvas.md, for example “The lamps have stable IDs red
and blue, in that order.” Each collection can declare its own ordered list of
unique names. Use 1–32 ASCII letters, digits or underscores, starting with a
letter. The same name may appear in different collections. Rows without
explicit IDs use their original local index. Moving an unnamed row cannot
preserve its identity. Changing between positional and named rows in the same
collection requires a fresh start.

Replay two saved Qwen plans from the repository root without a model.

```sh
cargo build --locked --manifest-path compiler/Cargo.toml
base=compiler/examples/migration
compiler/target/debug/hushc build "$base/initial"
compiler/target/debug/hushc build "$base/revised"
"$base/initial/build/program" --snapshot 4 | "$base/revised/build/program" --resume 3
```

The [first brief](examples/migration/initial/Canvas.md) puts red at index 0.
The [revision](examples/migration/revised/Canvas.md) moves red to index 2,
inserts green and reverses the dots. At tick 7, west still reads red and has
y = 16. East reads blue and has y = 26. Green starts at 10 and advances three
ticks to 13. Use `--state 0` to inspect the new build's initial layout.

Each update reads the previous tick. For `lamps[choice].x`, the compiler
identifies choice as a reference to lamps. The transfer stores the selected
lamp's ID and restores its new index. A field cannot select two different
collections. A literal ID like `lamps[red].x` resolves at compile time unless
red names a local field. Numeric literals and `i` always denote positions.
By default a missing target for a surviving reference, a duplicate ID or an incompatible
reference type rejects the transfer.

Live reload, `--snapshot` and SQLite use the same identity format for named
collections, explicit IDs, physics scenes and native batch sessions. Matching
fields keep their values. Added fields and rows use the new initializers.
Deleted rows disappear. Physics obstacles and rods come from the new plan.
The loader validates a candidate before replacing state. Start a fresh scene
when upgrading an old positional canvas checkpoint to this format.

For a [native batch](#discover-a-native-session-for-a-collection), specify
stable slot IDs in capacity order. Spawning fills the first empty slot.
The runtime carries occupancy, axes, selected state and signal fields between
builds. It checks the pinned package, constructor and field mapping before
restoring. Native construction follows ID order to keep pair processing
consistent after a reorder. The default lifetime keeps handles for the world. Request tick lifetime to release them after each step.
Opaque handles, hidden solver state and arbitrary application-lifetime C
contexts are outside the transfer format.

On Apple Silicon, run both English revision pairs through the Hush gateway
with the repository's pinned Qwen model. The foreign test also reopens a
SQLite checkpoint saved by the first executable.

```sh
export HUSHC_EVIDENCE="$(mktemp -d)"
HUSHC_EVOLUTION=migration bash tools/tests/hushc_live.sh
```

### Evolve a schema

End Canvas.md with a separate `## Migration` heading and describe the changes
in English. The main brief describes only the destination. The compiler asks
the model for bounded rules, stores them in the lock and records their
dependencies in the graph. Review the `Migration` line in `hushc inspect PROJECT --ir`
before importing valuable state.

The [evolved Lamps brief](examples/migration/evolved/Canvas.md) replaces blue
with green and renames x to level. Replay the saved Qwen plans offline.

```sh
base=compiler/examples/migration
compiler/target/debug/hushc build "$base/initial"
compiler/target/debug/hushc build "$base/evolved"
"$base/initial/build/program" --snapshot 4 | "$base/evolved/build/program" --resume 3
```

At tick 4 red has x = 14. Multiplying by 2 and adding 5 gives level = 33.
At tick 7 red reaches 36. West reads the previous level of 35. East now
follows green and reads 12. A snapshot already containing level skips the
conversion. If both names occur, neither occurs in the source collection,
or the result overflows, import fails.

- Each rename maps a retired field to a current field in one keyed canvas
  collection. A plain rename uses scale 1 and offset 0. Use a new name for
  a unit change. Numeric conversions are affine. References must keep the
  same target collection and cannot be scaled. Native record layouts stay fixed.
- Choose a deletion policy per keyed collection. Drop removes missing rows
  and rejects dangling references. Reject forbids any removal, including an
  unused native slot. Redirect sends incoming references to a specified
  destination ID after checking that the removed object existed in the
  snapshot. Direct symbolic reads still require a valid ID at compile time.
  These policies govern restore, not live commands. Physics.md can protect
  moving bodies with a reject policy. Obstacles and rods are rebuilt.
- For a discovered batch session, append a migration section saying
  “Keep the native context for the entire world across ticks. Reject deletion
  of items.” The runtime opens one global session on first advance, creates
  each occupied handle once and adds newly spawned handles as needed.
  It closes the session on reset, successful world replacement, native error
  or normal shutdown. A new world reconstructs its session from exported
  state on the next step. No pointer or private solver data crosses a reload
  or SQLite restore. Only choose this lifetime for libraries that support it.
  Set `HUSHC_TRACE_CONTEXT=1` to log opens and closes.

Run both schema and world lifetime briefs on Apple Silicon with
`HUSHC_EVIDENCE="$(mktemp -d)" HUSHC_EVOLUTION=schema bash tools/tests/hushc_live.sh`
after building the compiler.

### Build a pendulum playground

The [English brief](examples/pendulum/Physics.md) and saved Qwen plan build a
double pendulum and a free disk that bounces off a fixed bumper. From the
repository root, use the checkout compiler to replay the plan without a model.
The first native build may download SDL2 and libpng.

```sh
cargo build --locked --manifest-path compiler/Cargo.toml
compiler/target/debug/hushc build compiler/examples/pendulum
compiler/examples/pendulum/build/program --window
```

Gold disks move, teal disks are fixed and pale lines are rigid rods. Press
Space to pause. Type `push 30` and press Enter to add 30 pixels per second
to the horizontal velocity of every movable disk. Try `reset` or
`screenshot frame.png`.

To compile from scratch, copy only Physics.md into an empty Hush project
and send `/hushc build`. Use the updated compiler in Hush. Run the resulting
`build/program --live` in a terminal. Move the ball to the top of the movable
disk list and add a fixed post at (40,260). Build again and type `reload`
in the running terminal. Reload is a terminal feature. Restart the SDL2
window to run the new executable.

Each disk and rod has a unique name of up to 32 letters, digits or underscores,
starting with a letter. The compiler resolves endpoints by disk name and
tracks their dependencies in the semantic graph. A rod cannot point at itself,
connect two fixed disks or silently change partners. Give a replacement rod
a new name. A failed build keeps the verified executable. A successful reload
preserves the tick and each surviving movable disk's position and velocity by
name. New disks use their initial values, deleted disks disappear and the new
build supplies fixed geometry and rod lengths. To inspect this transfer, run

```sh
build/program --snapshot 45 'push 3' > motion.txt
# Rebuild the project here.
build/program --resume 15 < motion.txt
```

The result includes the tick, row IDs, endpoint names and numeric state.
`--state 0` shows the initial scene. These commands use the same transfer
format as live reload and the named canvas collections above.

Physics.md lowers to named body, obstacle and constraint collections. The
runtime uses equal-mass disks with one shared integer radius, downward gravity
in pixels per second squared, wall and disk collisions with restitution 0.8,
and twelve iterations of distance and velocity correction per 1/60-second
tick. The solver is separate from the Physac adapter. It allows up to 128
disks and 256 rods. Contacts are discrete, so fast disks can tunnel and
incompatible constraints may remain unsatisfied.

On an Apple Silicon Mac, exercise both English revisions through Hush with
the repository's pinned Qwen server and a fresh temporary evidence folder.

```sh
export HUSHC_EVIDENCE="$(mktemp -d)"
HUSHC_EVOLUTION=physics bash tools/tests/hushc_live.sh
```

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

For an ordinary positional single collection, a checkpoint stores the tick,
numeric values and spatial ordering. Loading requires a compatible layout.
[Identity-based checkpoints](#keep-object-identities-across-builds) can move
rows and fields between builds. A database holds state only.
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
