# hushc

**hushc is an experimental, general-purpose agentic compiler that turns Markdown
into native executables.** You describe what the program should do and give
examples of correct behavior. You can build and revise the program in Hush or
from the command line without writing code yourself.

A coding model proposes an implementation. hushc type-checks it, generates
ARM64 or x86-64 assembly, links an executable and runs the checks on your
Mac or Linux machine. **The finished program runs without a model.**

## What you can build

A paragraph of plain English is enough for a program that takes numbers and
returns one number, like a scoreboard or a rental calculator. For larger
programs, you can ask the model to plan the functions or describe individual
components across several Markdown files.

hushc supports integer and floating-point math, arrays, records, pointers,
recursion, parallel workers and binary file output. [Tidepool](REFERENCE.md#render-tidepool)
uses these features to trace rays through a 3D scene and save the rendered image.

For a small image-processing example, [Grayscale](examples/grayscale/Goal.md)
converts RGB triples into raw luminance bytes. Its checked-in Qwen response
supports offline builds. The following writes three bytes to a new file
for red, green and blue. Each input channel should be an integer from 0 to 255.

```sh
hushc build compiler/examples/grayscale
compiler/examples/grayscale/build/program --out row.gray '[255,0,0,0,255,0,0,0,255]'
od -An -tu1 row.gray
# 77 149 29
```

For an interactive app, describe what changes each tick, what to draw and
which commands to accept in [Canvas.md](examples/meters/Canvas.md).
Use [State and Behavior](REFERENCE.md#remember-values-across-commands) to share
values between commands and frame updates.
[Try Meters](REFERENCE.md#build-a-canvas-app) without a model using `hushc run compiler/examples/meters`.

For a spatial simulation, [run Fireflies](REFERENCE.md#run-a-2d-simulation).
Its [Application.md](examples/fireflies/Application.md) describes a 2D particle
simulation in plain English. You can edit the rules, rebuild and reload the
new executable while keeping the particles in motion. Both apps use the
same [collection operations and spatial queries](REFERENCE.md#how-collections-run).
Fireflies also asks for a window, saved simulations and PNG screenshots in
[Features.md](examples/fireflies/Features.md). The model selects
[native bindings](REFERENCE.md#native-libraries-and-dependencies)
for SDL2, SQLite and libpng. hushc downloads and builds the selected
libraries once, then links them into the executable. You can copy the program
to another compatible machine without installing those libraries.

To [try binding discovery](REFERENCE.md#discover-an-image-codec), add
`Library.md` to an app and ask for lossless QOI snapshots. The model reads
the library header and documentation. hushc tests its proposed calls before
including them in the app.

For other [C library operations](REFERENCE.md#discover-c-library-operations),
add `Foreign.md` with a command description and examples. hushc can chain
calls, release owned handles and collect rows from synchronous callbacks.
[Resource lifetimes](REFERENCE.md#foreign-values-and-resource-lifetimes) default
to one call. An operation can reuse a native handle across frames and
[read or update fields in its buffers](REFERENCE.md#native-records-and-buffers).
It can also [combine fields and reduce an entire buffer](REFERENCE.md#compute-across-native-buffers) in one native loop.
hushc measures the layout from the C header and checks indexes at runtime.
In `Canvas.md`, you can also [use a discovered function](REFERENCE.md#use-a-function-in-a-canvas)
in an expression like `16 * curve(progress)`. Run `hushc verify my-app curve`
to recheck its examples independently.

Give each item a stable name to [keep state across collection changes](REFERENCE.md#keep-object-identities-across-builds).
The saved Lamps example reorders both collections and adds a new row while the original dots keep following the same lamps. The [next revision](examples/migration/evolved/Canvas.md) shows how to [convert a field and redirect a reference](REFERENCE.md#evolve-a-schema) when a lamp disappears.

For a [pendulum playground](REFERENCE.md#build-a-pendulum-playground), name disks and rigid rods in [Physics.md](examples/pendulum/Physics.md). Live reload keeps moving disks by name when their order changes.

Try the [sandbox brief](examples/sandbox/Canvas.md) to [discover a native library](REFERENCE.md#discover-a-native-session-for-a-collection) and keep objects alive across frames. In the optional [Behavior section](REFERENCE.md#describe-event-handlers), describe conditions, loops and commands in English. Try `row` in the window to create four objects at computed positions.

## How changes work

hushc tracks dependencies between functions and remembers verified examples
and [properties](REFERENCE.md#protect-behavior-across-edits). When you edit
the Markdown, it reuses unchanged compiled functions and reruns the checks.
If a change breaks a saved requirement, the last verified executable stays in place.
For a running terminal app, [reload](REFERENCE.md#reload-a-running-application)
also tests the new executable against the live checkpoint. A rejected migration
returns control to the original process at the same tick.

In Hush agent chat, use `/hushc history` and `/hushc rollback ID` to
[recover an archived build](REFERENCE.md#manage-builds-from-hush) after a
restart. Use `/hushc live` to start a managed session, `/hushc reload` to try
a new build, and `/hushc stop` to end it. A rejected managed reload also
restores the previous build on disk.

## Tutorial — Build a scoreboard

Start with a short description, then change a scoring rule and check that
earlier examples still work. Here’s the entire first version of `Project.md`.

```md
Add up the scores from all rounds of a game. A penalty is a negative score.
With no rounds the score is zero. Scores of 8, 5 and 2 give 15 points.
A score of 7 followed by a penalty of 3 gives 4 points.
```

### 1. Try the scoreboard

Install Rust 1.89+ and a native C toolchain on macOS or Linux (Xcode Command
Line Tools on macOS). From the Hush repository root, install hushc.

```sh
cargo install --locked --path compiler
```

Only build trusted projects. Builds execute generated code locally.
Choose one of the three ways to run the example below.

**With Hush and a model**, save the paragraph above as `Project.md` in a new
folder named `scores`. Select that folder and a coding model in Hush. Send
`/hushc run [8,5,2]`.

**With a terminal and a model**, save the same file in `scores`. Use a running
OpenAI-compatible server and `curl`. Replace `NAME` with your model ID.

```sh
hushc run scores '[8,5,2]' --model NAME
```

The default endpoint is `http://127.0.0.1:11434/v1`. Set `HUSHC_BASE_URL`
to change it and `HUSHC_API_KEY` if needed.

**To try it offline**, let hushc create the folder for you. This writes the
same paragraph and a saved model response (`hushc.lock`).

```sh
hushc init scores
hushc run scores '[8,5,2]'
```

All three paths should return **`[15]`**. Try a penalty by running the executable
directly. This command should return `[4]`.

```sh
./scores/build/program run '[7,-3]'
```

### 2. Change the rules

Suppose penalties can reduce the score, but the final score cannot be negative.
Append these sentences to `scores/Project.md`.

> If the final score is negative, report zero instead. Scores of -8 and 3 give zero points.

In Hush, send `/hushc run [-8,3]`. In a terminal, use the following commands.
New instructions require a model even if you started offline.

```sh
hushc run scores '[-8,3]' --model NAME
hushc verify scores
```

Expect `[0]`. The earlier examples must still pass. Try `[-8,10]` too.
The answer should be `[2]` because the minimum applies **after** all rounds.

### 3. Check the interpretation

For plain English, hushc asks the model to interpret examples separately from
writing the implementation. Review the examples it reports. A model can misunderstand a
sentence or invent a bad example. Give concrete numbers for important cases.
For precise expectations, you can write a separate line such as
`[-8,10] gives [2]` for each case. With explicit rows, hushc uses those rows
as the current tests and skips model interpretation of the prose examples.

To keep a test out of the model prompt entirely, add `scores/Checks.md`.

```md
# Verification
## run
- [12,-2] -> [10]
```

Run `/hushc build` in Hush or `hushc test scores` in your terminal. Try changing
`[10]` to `[11]` and building again. The conflict should block the change.
Use `/hushc verify` or `hushc verify scores` to check the last good binary,
then restore `[10]`. Keep `.hush/` with your project. Removing a verified
example from Markdown leaves its check in force.

### 4. Write your own program

Use a fresh folder with a `Project.md` or `Goal.md` file. Describe what the
numbers represent, the rule that connects them, and what should happen at
the boundaries. Include a typical example and one that rules out an easy
mistake. No headings are required. You can also pass a single file directly
with `hushc build MyIdea.md --model NAME`. That file has its own history and
ignores other files in its folder.

For larger programs, choose the level of detail you want to control.

- **Let the model plan functions.** Use `hushc init points --goal` and edit
  [Goal.md](templates/Goal.md). Try [algorithm discovery](REFERENCE.md#discover-an-algorithm)
  or [tested helpers](REFERENCE.md#test-an-algorithm-in-pieces).
- **Describe each piece yourself.** Give each function or record a `##`
  heading in `Project.md`. See [Tidepool](REFERENCE.md#render-tidepool)
  for a path tracer with shared memory, multiple workers and file output.
- **Preserve behavior.** Add [properties](REFERENCE.md#protect-behavior-across-edits)
  and review changes with `hushc inspect scores --graph`.

Use `hushc help spec` for examples or the [reference](REFERENCE.md) for
multi-file projects, native assembly and optimization.
