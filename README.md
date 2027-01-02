# Hush

Hush is a desktop AI assistant that lives in your menu bar or system tray.
Ask questions, run coding tasks in parallel, and review changes in Atlas, the
built-in code editor. Hide the panel while Hush works and come back when the
robot icon shows a green check.

[Run Hush](#run-hush) · [Connect a model](#connect-a-model) · [Explore Atlas](#explore-atlas) · [Develop Hush](#develop-hush) · [Build and package](#build-and-package)

![Hush panel with a sample code review prompt, recent sessions, and Quick Actions](screenshots/panel.png)

## Compile Markdown on ARM64 and x86-64

Click the **>_** icon at the bottom left of the Hush panel (tooltip **Workbench**).
You can also open it from **Projects**, the tray icon’s right-click menu or
`npm run workbench` in a development checkout. On macOS and Linux, Hush runs
`cargo install --locked --path compiler` in the background on startup.
Install Rust 1.89+ and a native C toolchain first. Set `HUSHC_BIN` to an
absolute path to use an existing compiler and skip installation.

Start with **Tidepool → Create project → Run** to test the path tracer offline,
or choose **Custom brief** to write your own project. Press **⌘K** (Ctrl+K)
to search [commands and tools](compiler/REFERENCE.md#use-the-hushc-workbench).

[hushc](compiler/README.md) is an experimental general-purpose agentic compiler.
Write a short paragraph in `Project.md` describing the inputs, the rule and
examples in plain English. A model
proposes the implementation. hushc generates native code and checks it against
your examples and saved requirements on every build.

Try [counting equal pairs](compiler/examples/pairs/Project.md) with `/hushc build`.
The [Synthesize section](compiler/REFERENCE.md#compare-native-algorithms) asks the model for competing algorithms and data structures. Hush checks each implementation on private examples, times the native code and saves the fastest verified choice.
In a larger program, [mark a function for competition](compiler/REFERENCE.md#compete-inside-a-typed-program) to optimize its implementation and private helpers while preserving the caller. Try the [tiered tariff example](compiler/examples/rates/Project.md) with `/hushc run [1.5, 2.5]` to get `[9]`.
For [automatic optimization](compiler/REFERENCE.md#optimize-from-real-runs), open the [automatic tariff project](compiler/examples/automatic/Project.md). With this opt-in setting, hushc saves three recent runs locally and uses them to find expensive calls, combine functions and benchmark a replacement on the next run or build.

You can also describe [interactive 2D apps](compiler/REFERENCE.md#build-a-canvas-app)
in `Canvas.md` or `Application.md`, query nearby records and run the result
in a terminal or SDL2 window. A canvas can [read objects by index across named collections](compiler/REFERENCE.md#read-objects-across-collections).
Describe [saving, loading and PNG export](compiler/REFERENCE.md#native-libraries-and-dependencies)
in `Features.md`. Use [Foreign.md](compiler/REFERENCE.md#discover-c-library-operations)
to add commands or call numeric operations from trusted C libraries in canvas expressions.
hushc can read and update [native records and buffers](compiler/REFERENCE.md#native-records-and-buffers)
in native loops and manage their owners for a single call or the life of the app.
hushc packages the selected libraries in the executable. The [Grayscale example](compiler/examples/grayscale/Goal.md) converts RGB rows to raw grayscale bytes and builds offline from a saved Qwen response.
[Stable row IDs](compiler/REFERENCE.md#keep-object-identities-across-builds) keep state and references attached to the right objects when collections or native session slots move. A [migration section](compiler/REFERENCE.md#evolve-a-schema) can rename and convert fields, handle deleted objects and keep a native session open across ticks.
A [transactional terminal reload](compiler/REFERENCE.md#reload-a-running-application) keeps the original process available if a new build cannot restore and advance the current state.
In Hush agent chat, use `/hushc history` to [restore a verified build](compiler/REFERENCE.md#manage-builds-from-hush) by ID. Open the [desktop preview](compiler/REFERENCE.md#manage-builds-from-hush) with `/hushc preview` or resume in the background with `/hushc live`. Hush saves the running build and simulation state across restarts. A persistent local compiler handles builds while applications keep running. Right-click the Hush tray icon and choose **Live applications** to open the preview, pause, save, reload or stop a project. Use [`/hushc optimize`](compiler/REFERENCE.md#optimize-a-live-canvas) to benchmark renderer variants or [particle grids](compiler/examples/coarse/Canvas.md), memory layouts and fused GPU operations in the background and automatically promote a verified improvement. For continuous optimization, enable **Auto** in a Metal, Vulkan or WebGPU particle preview. Try [Cooling gas](compiler/examples/cooling/Canvas.md) to watch the contact rate change. The [competing searches example](compiler/examples/competition/Canvas.md) also benchmarks two model-generated collision searches against the seven standard plans. The [spatial plans example](compiler/examples/placement/Canvas.md) adds a model-designed tiled grid and compares fused GPU indexing, split GPU kernels, CPU indexing and full CPU simulation on the same particle state. Rendering stays on the GPU. The [weighted gas example](compiler/examples/weighted/Canvas.md) compares CPU and GPU simulation with variable masses, drag and two dependent compute passes. The [persistent graph example](compiler/examples/heap/Canvas.md) also benchmarks [per-pass placement](compiler/REFERENCE.md#per-pass-cpu-and-gpu-placement) for spatial indexing, tree construction, traversal, history updates and iterative queues. CPU passes can read GPU outputs within the same frame. Hush [compares GPU plans](compiler/portable/README.md#runtime-adaptation) in the background and transfers the latest simulation state to a verified winner while keeping the [60 Hz preview clock](compiler/portable/README.md#frame-pacing) running. New Metal projects benchmark dispatch settings in private replays and compile only the winning plan. Vulkan and WebGPU also offer **Optimize** for an immediate comparison.
Run the [pendulum playground](compiler/REFERENCE.md#build-a-pendulum-playground) to see moving bodies, fixed obstacles and named constraints survive a live rebuild.
Describe [shared application state](compiler/REFERENCE.md#remember-values-across-commands) in English to keep counters, settings and flags across commands, frames and reloads.
The [native preview](compiler/REFERENCE.md#native-preview-and-input) targets 60 FPS at the application’s canvas resolution. On macOS, eligible 2D scenes use Metal and IOSurface. Other scenes use the CPU renderer. Hush builds the macOS bridge with Xcode Command Line Tools and Node-API headers. Run `npm run build:metal` to rebuild it separately.

Build [Two interacting gases](compiler/examples/forces/Canvas.md) in Workbench and choose **Preview with Vulkan** or **Preview with WebGPU** from All commands. The same previews are available through `/hushc preview vulkan` and `/hushc preview webgpu`. Particle previews remember verified **Optimize** winners across restarts for each backend and compatible GPU. They can follow successful Hush builds and exchange checkpoints across Metal, Vulkan and WebGPU. On Apple Silicon, particle previews use a buffered native presentation loop. Metal, Vulkan and WebGPU limit background GPU replay work to leave time for live frames. Metal and MoltenVK share IOSurfaces, while Chromium WebGPU copies its rendered pixels to the native layer. On Apple Silicon, rebuilt native simulations can hand vertices to Metal through a shared GPU buffer. Live sessions write automatic checkpoints in the background. The [backend guide](compiler/portable/README.md) covers setup, frame pacing, GPU timing and portability limits.

Try the [100,000-particle orbit field](compiler/examples/particles/Canvas.md) with `/hushc build` and `/hushc preview`. The [GPU compute path](compiler/REFERENCE.md#gpu-compute-canvases) maps a simulation clock and stable instance indices into a Metal vertex buffer. The same typed program supports CPU rendering.

On macOS, open the [100,000-disk gas](compiler/examples/collisions/Canvas.md) in Hush and run `/hushc build` followed by `/hushc preview`. [Stateful GPU compute](compiler/REFERENCE.md#stateful-gpu-compute) keeps positions and velocities in the compiled application, partitions space on Metal and saves the live particle state across restarts.

The [two-gas example](compiler/examples/forces/Canvas.md) uses [model-defined GPU force kernels](compiler/REFERENCE.md#force-kernels) for attraction between collections and drag on all particles. Mass can be constant or vary across a collection. Inspect the generated instructions in Workbench’s typed IR view.

Try the [gravitating gas](compiler/examples/mesh/Canvas.md) for a 100,000-particle [multi-pass GPU compute graph](compiler/REFERENCE.md#multi-pass-gpu-compute-graphs). Hush compiles the English brief into a particle-mesh gravity solver and two indexed buffer passes. Open the project in Workbench, build and preview on a Metal-capable Mac.

For adaptive gravity, open [Hierarchical gravity](compiler/examples/tree/Canvas.md) in Workbench. Its [five GPU passes](compiler/REFERENCE.md#hierarchical-gpu-compute) build a quadtree and combine nearby particle interactions with distant mass estimates.

Open [Sparse gravity](compiler/examples/sparse/Canvas.md) to define which cells split, what they aggregate and when traversal accepts a whole subtree. See [programmable sparse trees](compiler/REFERENCE.md#programmable-sparse-trees) for supported expressions and limits.

Try [GPU-driven gravity](compiler/examples/dynamic/Canvas.md) for 100,000 particles with GPU-allocated work lists. Open the project in Workbench on a Metal-capable Mac, build and preview. See [record arenas and indirect dispatch](compiler/REFERENCE.md#record-arenas-and-indirect-dispatch) for custom structures.

Open [Persistent graph gravity](compiler/examples/heap/Canvas.md) to combine gravity with velocity history shared along a ring of 100,000 particles. Hush checkpoints the [persistent GPU heaps](compiler/REFERENCE.md#persistent-gpu-heaps-and-graph-iteration) and runs the graph updates through device queues.

Try [Mutable graph gravity](compiler/examples/typed/Canvas.md) for [typed GPU records and convergence](compiler/REFERENCE.md#typed-records-and-mutable-graphs). The simulation removes and recreates a vertex while updating a persistent graph of 200,000 directed links.

Open [Managed gravity](compiler/examples/managed/Canvas.md) to grow physical Metal buffers on demand, trace unreachable records and compact live heaps. See [heap maintenance](compiler/REFERENCE.md#heap-maintenance) and the [Vulkan and WebGPU backends](compiler/portable/README.md).

Open [Cyclic gravity](compiler/examples/cycles/Canvas.md) in Workbench for multi-hop links between GPU collections, dynamic heap growth and reusable typed functions. See the [GPU reference](compiler/REFERENCE.md#cyclic-references-and-gpu-functions) for limits and checkpoint behavior.

Open [Coupled gravity](compiler/examples/nested/Canvas.md) in Workbench to build two linked GPU collections from English. It uses [nested records, graph growth and GPU control flow](compiler/REFERENCE.md#nested-records-and-gpu-control-flow) to simulate 100,000 particles on Metal.

Click the sandbox to drop a disk. With the canvas focused, press **Space** to drop another, **T** for twins, **R** for a row or **Z** to undo.

Try the [rigid-body sandbox brief](compiler/examples/sandbox/Canvas.md) to explore persistent native objects and English event handlers compiled to native loops, branches and calls.

Try the scoreboard offline from the repository root. You need Rust 1.89+
and a native C toolchain on macOS or Linux.

```sh
cargo install --locked --path compiler
hushc init scores
hushc run scores '[8,5,2]'  # [15]
```

[Write your first program](compiler/README.md) · [Run a 2D simulation](compiler/REFERENCE.md#run-a-2d-simulation) · [Protect behavior across edits](compiler/REFERENCE.md#protect-behavior-across-edits) · [Render the Tidepool path tracer](compiler/REFERENCE.md#render-tidepool)

## Run Hush

Install [Node.js](https://nodejs.org/) (22.12 or newer) with npm and [Git](https://git-scm.com/).
From the root of your Hush checkout, run:

```sh
npm install
npm run devtop
```

1. **Open the panel.** Click the robot in the menu bar or system tray. On Linux, use **Open panel** in the tray menu. Your desktop needs a tray host.
2. **Wait for first-time setup.** Hush needs internet access to install Python, LiteLLM, and Prisma. It reuses them on later launches. No Docker or system Python is required.
3. **Connect a model** using the steps below, then choose **Add project** from the project menu to select a checkout.

Press **Esc** or click away to hide the panel without stopping your work.
Choose **Quit** in the tray menu to stop Hush and its local services.

## Connect a model

Open **Auto → Add provider**. For coding tasks, choose a model that supports tool calls.

| Provider | How to connect |
| --- | --- |
| OpenRouter | [Create a free key](https://openrouter.ai/settings/keys), paste it, and click **Sync**. Select a **Free** model explicitly; **Auto** may use a paid model. |
| ChatGPT | Choose **OpenAI → Account → Continue with ChatGPT**. Open ChatGPT, enter the device code, then return to Hush. Requires device code login and a plan with Codex access. |
| OpenAI, Gemini, or Anthropic | Paste an API key from the provider (Google AI Studio for Gemini), click **Sync**, and select a model. |
| Local server | Choose **Custom or local model** and enter the model and endpoint details. |

> **Before sending a prompt:** The default **Home** project starts tools in your home directory. Select a trusted checkout first. Agents can edit files and run commands with your user permissions, without a sandbox or per-command approval. Tool output goes to the selected model.

## Work on a project

Try asking: *Where does this project handle keyboard shortcuts? Explain the flow without editing files.*

- **Compose:** Type `@` to insert a file path, or use the paperclip to attach contents. Press **Enter** to send or **Shift+Enter** for a new line.
- **Progress and delegation:** Look for **Hush · Progress** updates during substantial project work. Hush can assign read-only research to a lower-priced model on the same connected provider. The selected model handles changes and verification. Research appears in the transcript and counts toward turn usage. Lower API rates do not guarantee fewer tokens or lower subscription usage.
- **Follow a task:** Open a row in **Sessions** to inspect tool calls, follow up, or **Stop**. Panel reloads reconnect to live turns. Hush retries temporary model connection failures and resumes saved sessions after a gateway restart or relaunch. The transcript times the active tool or model wait and shows retries and interruptions. Expand tool calls for durations and output sizes. Stop prevents recovery but doesn't undo completed edits.
- **Answer a decision:** Multi-step tasks can show milestones and pause for input. Open **Needs input** in the project’s session list and reply in the panel. Saved tasks retain questions across relaunches. When the panel is unfocused, Hush sends native notifications for questions, blockers, failures and completion.
- **Set limits:** **Settings → Task budgets** sets optional total token and estimated USD limits for new project tasks, including research and summaries. There is no task request cap. Limits are checked between requests, so the last response can exceed a token or cost limit. These are not billing or subscription caps.
- **Work in parallel:** Choose **+ Branch** to switch to a new branch in place or **+ Experiment** to isolate concurrent edits. Select an existing checkout by its branch.
- **Reuse a prompt:** Choose **New action**, name it, and save its instructions. Click the resulting Quick Action to start a session.
- **Pull updates:** Click the down-arrow icon on a local branch or worktree to fast-forward it without switching checkouts. Legacy Hush worktrees pull from their base branch.
- **Launch your project:** Click the play icon (**Build & Run**). Review the suggested shell commands before choosing **Save & Run**. Hush remembers them per checkout and branch. Shift-click the icon to change them.

### Try an experiment

Open a Git repository root, choose **+ Experiment** in the branch menu and name it. Hush opens a sibling worktree at the current commit. Local edits stay behind. Sessions and builds use the selected checkout; worktrees share Git history and are not security sandboxes.

- Select the experiment row to review its diff, or use the arrow to open it. **Checkpoints** compares against the starting commit, a saved checkpoint or another experiment with the same base.
- **Checkpoint** saves tracked and non-ignored new files. **Roll back** saves pending edits first, then restores the selected checkpoint in a new commit. Close Atlas and finish active runs before changing a checkout.
- **Accept** from the starting-point comparison adds one commit to the original clean, unchanged branch. **Undo accept** adds a reversing commit while that acceptance is still its clean tip. Closing the experiment removes its checkout and keeps the branch but ends review and undo.

Git needs a configured commit identity. Submodules are not supported.

## Explore Atlas

Click the **layers** icon beside **Build & Run**. Git projects open in **Changes**.
Select a file to review its inline diff, or click the branch icon beside search
to browse the full filesystem. Click files to expand their editors and call graphs
on the same map. Drag the lower-right grip to resize each editor independently.
Open several, then zoom out to compare edits. Amber blocks on
the minimap mark open files; click one to bring it into view. Click the file
again or press **Esc** to collapse it without discarding its draft.

![Atlas showing the Hush panel source with its call graph open](screenshots/atlas.png)

| Task | Control |
| --- | --- |
| Navigate the file map | Drag the background to pan, scroll over it to zoom, or click the zoom percentage to reset. Scroll inside an editor to read code. |
| Manage files and folders | Right-click a map item to reveal it in Finder, Explorer, or your file manager, or confirm deletion. |
| Undo / redo a deletion | Right-click a map item or press **Ctrl/Cmd+Z** / **Ctrl/Cmd+Shift+Z** on the file map. Closing Atlas ends the history and sends deleted items to the system trash. |
| Find a file or symbol | **Ctrl/Cmd+K**. Prefix a definition with `@`, e.g. `@mount_hush`. |
| Trace a function | Click a caller (left) or callee (right) to jump to its definition. **Call graph** toggles those columns per file. |
| Save changes | **Ctrl/Cmd+S** saves the focused file. **Revert file** discards both staged and local changes after confirmation. |
| Discard uncommitted edits | In Git Changes, click the **Discard all changes** icon beside Refresh. Confirm to restore all changed files to HEAD and delete new files, including untracked files. Ignored files are left alone. |
| Toggle the terminal | **Ctrl + backtick**. Hiding it keeps shells running; closing Atlas ends them. |

<details>
<summary>Privacy, session history, and usage costs</summary>

Hush runs PostgreSQL 17 and a LiteLLM proxy on loopback. A local proxy doesn't
keep requests local if you choose a hosted provider. For session titles, Hush
sends up to 4,000 characters of the first prompt (without attachments) to free
OpenRouter models first, then falls back to the starting model. Short replies
and rapid follow-ups use local summaries. Longer replies can trigger a separate
summary request. These requests and retries can incur charges.

Hush budgets each model request at 32,768 estimated tokens by default, reserving
up to 4,096 for output and respecting smaller known catalog limits. Set
`HUSH_CONTEXT_TOKENS` (minimum 2048) before launching to change the total.
Counts are estimates, especially for images. Hush condenses older replies and
tool results, then drops whole older exchanges if needed. It won't silently
truncate your current prompt. Project agents can recall tool results during the
turn. Expand **Turn usage** to compare the last input estimate with reported
tokens, see compactions, cache hits and the input breakdown.

For architecture questions, Hush is prompted to start with the selected project's
`.agents/docs/INDEX.md`, then use short overviews, source outlines and targeted
reads. See the [architecture map](.agents/docs/INDEX.md) for the GI example and
how to maintain source fingerprints. Hush flags stale overviews when read;
it doesn't rewrite files in the background.

Hush keeps the last 30 sessions per working folder. Pending turns store
attachments and tool results locally for recovery. Completed history keeps
prompts, replies, summaries, and tool labels including commands, but not raw
tool results or attachments.

Keep the entire `gateway` folder in Electron's user data private. It contains
credentials and, if signed in, an unencrypted `chatgpt/auth.json` token file.
**Disconnect** removes the local login. Revoke the session in ChatGPT security settings.

**Settings → Model usage** shows 30-day usage and estimated API costs, not a bill.
With ChatGPT connected, opening this panel also checks your account-wide Codex limits, reset times, and credits using your existing login. Availability depends on your plan and OpenAI’s internal usage endpoint. You can also check [ChatGPT Usage](https://chatgpt.com/settings/usage).

</details>

## Develop Hush

After `npm install`, use **`npm run devtop`** for the full Electron app with
Vite. Keep the launcher running. To restart both processes after desktop changes,
run `npm run devtop` in a second terminal. For a browser-only UI preview without
the gateway or desktop tools, use **`npm run dev`** instead.

- **Panel and editor:** Start with [app/hush.js](app/hush.js) and [app/atlas.js](app/atlas.js). The panel uses Sundown's Canvas 2D UI.
- **Desktop and tools:** See [desktop/main.js](desktop/main.js), the [preload bridge](desktop/gateway_preload.cjs), and [gateway](desktop/gateway.js).
- **Develop Hush inside Hush:** Select the Hush checkout. In **Build & Run**, leave **Build** blank and set **Run** to `npm run devtop`. Keep the original launcher running and reopen the panel from the tray after restart.

| Check | What it covers |
| --- | --- |
| `npm run smoke:app` | Render the composer in Electron and write `diagnostics.json`. |
| `npm run test:workbench` | Exercise project creation, native builds, preview and restore in an isolated Electron window after building the debug compiler. |
| `npm run test:tray` | Verify tray popup placement. |
| `npm run test:gateway` | Test provisioning, routing, tools, and cancellation without paid requests. |

See the [desktop tray guide](.agents/docs/desktop-tray.md) and [smoke guide](.agents/docs/smoke.md) for implementation and testing details.

## Build and package

Run one of these commands after `npm install`. Each prepares assets automatically.

| Command | Output |
| --- | --- |
| `npm run build` | Web preview in `dist/`. Run `npx electron .` to open that build in the desktop shell. |
| `npm run buildtop` | Unpacked desktop app in `executables/`. |
| `npm run make` | Distributable packages in `executables/`: DMG and ZIP on macOS, NSIS installer on Windows, AppImage on Linux. |

Build on the target OS. For public macOS releases, configure electron-builder
for code signing and notarization.
