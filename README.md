# Hush

Hush is a compact desktop AI assistant built with Electron and Sundown's
immediate-mode UI. The panel, text editors, and previews render on a single
Canvas 2D surface. Run `npm install` and `npm run devtop` to start Hush in
the menu bar or system tray. Click the robot icon to open the panel
(on Linux, choose **Open panel**). Click away or press Escape to hide it
and keep your work. Use **Quit** in the tray menu to exit.

The tray robot shows an amber clock while any session runs and a green checkmark
when the last one finishes successfully. A short two-note chime plays even with the panel hidden.
Opening or hiding the panel clears the checkmark. Stopped and failed runs
stay silent.

The desktop process starts a private PostgreSQL 17 database and LiteLLM
proxy on loopback. The first launch needs internet access to provision
Python, LiteLLM and Prisma using a checksum-verified uv download and the
versions in `desktop/requirements.txt`. No Docker or system Python is required.
Later launches reuse the installation. Quit Hush to stop both services.
Browser-only `npm run dev` and smoke tests skip them.

## Atlas spatial IDE

Select a project in the desktop panel and click the **layers** button beside
**Build & Run**. Atlas opens Git checkouts in **Changes** by default. Click the
**Git branch icon** beside search to switch to the full filesystem.
Atlas draws the graph, toolbars, breadcrumbs, search results, status bar, editor headers,
call hierarchy, diff controls, file previews and terminal tabs on demand using Sundown’s
immediate 2D UI. Each editor draws its title and actions on a single canvas. A shared
layout model positions the workspace, editor columns and terminal drawer. CodeMirror handles editing and xterm.js renders shell output. Native
scrolling, text selection and animated image playback are preserved.
Changes expands all folders on entry. Use **Expand all** or **Collapse all** in either view,
scroll to zoom around the pointer, or drag the lower-left overview to pan quickly.
Click the zoom percentage to reset to 100%. Tab to the filesystem canvas and use **↑ / ↓** to browse visible entries and **Enter** to open or toggle one.
Click folders to toggle them and UTF-8 text files to edit them, including hidden,
ignored and unindexed files. Binary files and links open in a read-only preview. Drag to pan, press **Esc** to step back, and use
**Ctrl/Cmd K** to find a folder, file or symbol. Prefix with **@** for definitions only
(e.g. `@RTGI.add_passes`). Use **↑ / ↓** to select, **Enter** to open and **Esc** to dismiss.
Open a definition to jump to its line in the working copy,
even from Changes. Search covers indexed JS/TS declarations and WGSL functions, structs,
aliases, constants and overrides. Save to refresh the index.
Use **← / →** in the header to revisit earlier and later views. Changes shows staged, unstaged and untracked files in their original
folders. Click a changed file to see additions and deletions inline in the code editor.
Select **Call graph** in code or diffs to see callers and usage sites on the left, and callees and referenced class or object definitions on the right as you scroll.
Select it again to return to the wide editor. Compare
the editable working copy or read-only staged version against HEAD. The red **Revert file** arrow discards staged and local changes after
confirmation, restoring deleted files or deleting newly added ones.
Expand neighbors with **+** and save with **Ctrl/Cmd S**. Reopen Atlas to pick up external changes.

Function and import links are static estimates for JavaScript and TypeScript. When a field can hold several
classes, Atlas shows possible method targets based on `new` assignments, including those in imported files.

Click the **terminal icon** or press **Ctrl + backtick** to toggle a shell below the workspace.
Use **+** or **Ctrl + Shift + backtick** for another tab in the same checkout. Drag the top
edge to resize. Hiding the drawer keeps shells running; closing a tab or Atlas ends them.

## Connect a provider

Open **Auto → Add provider** and choose a provider.

- **OpenRouter · Free models:** [Create a free key](https://openrouter.ai/settings/keys),
  paste it and press **Sync**. Choose a **Free** model explicitly; Auto may use
  a paid provider. Sync lists zero-priced `:free` models with tool support,
  prioritizing GLM 5.3, Nemotron 3 Ultra and Gemma 4 31B when available.
  Rate limits apply. Sync again to refresh availability. Prompts and tool
  output go through OpenRouter to the model host.

- **OpenAI → Account:** Enable device code login in ChatGPT security settings
  or ask your workspace admin. Select **Continue with ChatGPT**, then **Open
  ChatGPT** and enter the displayed code at `auth.openai.com`. Reopen Hush
  and choose a model your plan supports. [LiteLLM OAuth](https://docs.litellm.ai/docs/providers/chatgpt)
  requires a plan with Codex access, but no Codex installation. Previous
  direct connections require a fresh sign-in.
  Hush checks LiteLLM’s live catalog at startup and when you open the picker
  after six hours. New ChatGPT models appear without signing in again.
  The list reflects LiteLLM support; availability depends on your plan.
- **Gemini and Anthropic:** Use Google AI Studio and Anthropic API keys.
  LiteLLM has no equivalent standalone personal subscription login for these
  providers. Previous Antigravity routes are inactive.
- **API key:** Paste the provider API key and press **Sync**. Select a chat
  model from the filtered results. Scroll with the mouse wheel, trackpad, or
  scrollbar. Clear the search to see all providers. Sync again with a key to
  refresh that provider's catalog and replace its credentials. For a local
  endpoint, choose **Custom or local model** and enter its routing details.

All chats go through the local LiteLLM proxy. LiteLLM tracks ChatGPT tokens
but reports $0 in API spend for subscription usage. Check plan limits in
[ChatGPT Usage](https://chatgpt.com/settings/usage). LiteLLM stores and refreshes
one login in `gateway/chatgpt/auth.json` (a private, unencrypted token file).
**Disconnect** removes this file and its deployment. To revoke a session,
sign it out in ChatGPT security settings.

## Build & Run

Connect a model or provider, select a project, then click the **play icon**
in the header next to Model usage. On first use, a tool-capable model inspects files in
that project's selected checkout using read-only tools. Review or edit the
proposed shell commands before choosing **Save & Run**. Only run trusted
projects and commands. Leave Build blank if the run command handles it.

Hush saves commands locally per checkout and branch. Subsequent clicks build
and launch without another model prompt. Each command starts in the checkout
folder, and a failed build skips launch. Shift-click the play icon to reconfigure.
During a run, click the terminal icon to see output and **Stop** the app.

To develop Hush inside Hush, start it with `npm run devtop`, select the Hush
checkout, leave **Build** blank, and set **Run** to `npm run devtop`. After
the asset cook succeeds, the original launcher shuts down the desktop and dev
server, then starts both from the selected checkout. Running the same command
from another terminal also requests a restart. Keep the original launcher
running and use the tray icon to reopen the panel.

## Quick Actions

Choose **New action** above Sessions. Enter a name and system prompt, pick a
colored icon, and save. **Current scope** uses the active checkout or chat;
picking a saved project switches Hush to that project's selected checkout.
Enable **Prompt for additional info** to collect input before each run.
Enable **Transient Session** to show the session only while the action runs.
It won't be saved to history or available for follow-ups.

Click a button to start a new session with the selected model. Follow-ups keep
the action's instructions. Actions are saved locally, six per page. Scroll
sideways over the buttons or use the arrows to change pages.

## Sessions

Auto uses the first available model. Press Enter to run or Shift+Enter for a new
line. Attach multiple text files or images (up to 5 MB each) with the paperclip,
drag and drop, or paste.

**Home** is the default project for general questions and tasks. It's always
first in the projects dropdown and can't be removed. Agent tools and commands
start in your user home directory. Choose **Add project** to work in another folder.
Hush remembers the last project and its selected worktree.

The composer is ready for a new session as soon as you send. Start another
prompt, launch a Quick Action, or switch projects or worktrees while earlier
sessions continue. Return to a checkout to see its **Working…** rows. Open a
row to follow progress or **Stop** just that session. Use separate worktrees
for concurrent edits to the same files. Hush won't switch branches in place
or remove a worktree while an agent is using that checkout.

After **Quit**, a force quit, or a crash, relaunch Hush to resume running
sessions automatically, even with the panel closed. **Stop** cancels a session
permanently. While a turn is pending, Hush stores its request, attachments and
tool results locally. It retries unfinished model requests, which may incur
another charge. If a tool was interrupted, its changes may remain; Hush asks
the agent to check the current state rather than replaying the tool.

New sessions use the current checkout. Click the branch in the header to switch
to a local or remote branch, or choose **+ New branch** to create and switch to
a branch from the current commit. If a branch is already checked out elsewhere,
Hush opens that checkout. **+ New worktree** creates a linked checkout beside
the primary checkout from the active commit. Hush automatically names
the new branch (for example, `hush/wt-quiet-fox`). Uncommitted changes stay in the original checkout.
The branch menu marks linked checkouts as **Worktree**. Click the trash icon
on a worktree or unused local branch and confirm to remove it. Removing a
worktree also deletes its generated branch if Git considers it merged. Other
branches are kept. Hush returns to the original project only when removing
the active checkout.
The agent, file suggestions and session history follow the selected checkout.

Type `@` in the composer to search the selected project by filename or path.
Click a file or use ↑/↓ and Enter or Tab to insert its relative path. Escape
closes the suggestions. Unlike the paperclip, this does not attach file contents.

Choose a model that supports tool calls
for project sessions. Ask a question or request a change in the same chat.
The agent answers directly when it can, inspects the project when needed,
and can edit files and run tests when you ask for changes. Without a
selected project, only messages and attachments are available.
Commands start in the project with your local user permissions, without
a sandbox or per-command prompts. Tool output goes to the selected model.
For GitHub, configure Git and sign in with `gh auth login` first. Try:
“Create a branch, fix the failing test, run the suite, commit, push and
open a draft PR.” Git and `gh` must be on Hush's PATH.

**Stop** cancels the active request or command and skips remaining tools.
Completed changes remain. Project turns have no tool-call cap. Each command
still has a two-minute timeout. Select a row in **Sessions** to read the live transcript with
Markdown replies and expandable tool calls. The transcript stays visible after
completion, with a collapsible **Summary** at the end. Click **Open full session** at the top
right at any time to see prompts, tool activity and Markdown-formatted replies
in a resizable window. Leave it open to follow new turns in the same session. **Follow up** returns to the composer with the
session selected.

For each new session, Hush sends up to 4,000 characters of your first prompt
(without attachments) to generate a 2-5 word title. Hush tries free
OpenRouter models in preference order before using the starting model, which
may incur charges. Follow-ups keep the saved title.

After each completed turn, Hush makes one additional tool-free request to the
same model to update the one- or two-sentence summary. Reopening a session
uses the saved summary.

Hush keeps the last 30 sessions per working folder.
Prompts, summaries, replies and tool labels (including command text) are saved locally;
raw tool results and attachments aren't kept in completed history. Choose **New chat** beside
**Sessions** to start fresh.

Click the chart icon beside **Settings** or open **Settings → Model usage**
to see 30-day totals and per-model spend, requests and input/output tokens.
The API equivalent uses current LiteLLM token rates, matching ChatGPT models
by name to OpenAI API models. It is not a bill or a subscription fee and does
not account for discounts or caching. A dash means no matching price; partial
estimates include only priced models.

## Local gateway

The desktop renderer accesses the gateway through `window.hush`. Wait for
`status()` to report `ready` before calling `registerProvider(provider, apiKey)`,
`models()`, `chat({ model, messages })` or `spend()`. For a local OpenAI-compatible
server, use `addModel({ name, model, apiKey, apiBase })`.

Hush uses a virtual key for LiteLLM inference. Keep the entire `gateway`
directory under Electron's user data private and backed up together:
`credentials.json` contains the database password, master key and encryption
salt needed to recover stored provider keys. On macOS this directory is
`~/Library/Application Support/Hush/gateway`.

## Testing and packaging

| Command | Result |
| --- | --- |
| `npm run smoke:app` | Renders the Hush composer in Electron and writes `diagnostics.json` |
| `npm run test:tray` | Checks popup placement |
| `npm run test:gateway` | Tests provisioning, routing, agent tools and cancellation without paid requests |
| `npm run build` | Web preview in `dist/` |
| `npm run buildtop` | Unpacked Electron app in `executables/` |
| `npm run make` | Desktop packages in `executables/`: DMG and ZIP on macOS, NSIS installer on Windows, AppImage on Linux |

Build on the target OS for distribution. Configure electron-builder for Apple
code signing and notarization for public macOS releases. See the
[tray guide](.agents/docs/desktop-tray.md) and [smoke guide](.agents/docs/smoke.md)
for more details.
