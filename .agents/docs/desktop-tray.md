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

## Live applications

The native **Live applications** submenu uses the selected checkout and
all active Gateway compiler sessions. It shows the verified artifact and
pause state. Menu actions use the same serialized supervisor requests as
chat and preview. macOS and Windows rebuild the menu on right-click.
Linux refreshes its installed menu after project and session changes.
Run `node_modules/.bin/electron tools/tests/hushc_preview.mjs` with a built
debug compiler to exercise native menu actions and compare restored pixels.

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
Verify a hidden successful turn chimes once and shows the check,
then verify Stop clears the clock without a chime.

The project dropdown always lists **Home** (`app.getPath("home")`) first,
then folders from `projects.json` in Electron's user data directory, most recent
first. Home is the initial selection and never switches worktrees. The first
entry in the main process list remains the active project regardless of display order. Only **Add project** opens a native dialog.
Saved entries contain `folder` and optional `selected` worktree paths. The loader
also accepts legacy strings. `workspace.folder` identifies the project while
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
between messages. Expand a group for tool durations, UTF-8 result sizes and failure reasons.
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
and persists until answered or stopped. Unfocused notifications contain no project text.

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
