# Hush

Hush is a compact desktop AI assistant built with Electron and Sundown's
immediate-mode UI. The panel, text editors, and previews render on a single
Canvas 2D surface. Run `npm install` and `npm run devtop` to start Hush in
the menu bar or system tray. Click the robot icon to open the panel
(on Linux, choose **Open panel**). Click away or press Escape to hide it
and keep your work. Use **Quit** in the tray menu to exit.

The desktop process starts a private PostgreSQL 17 database and LiteLLM
proxy on loopback. The first launch needs internet access to provision
Python, LiteLLM and Prisma using a checksum-verified uv download and the
versions in `desktop/requirements.txt`. No Docker or system Python is required.
Later launches reuse the installation. Quit Hush to stop both services.
Browser-only `npm run dev` and smoke tests skip them.

## Connect a provider

Open **Auto → Add provider** and choose **Gemini**, **OpenAI** or **Anthropic**.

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

## Sessions

Auto uses the first available model. Press Enter to run or Shift+Enter for a new
line. Attach a text file or image with the paperclip, drag and drop, or paste an
image. Open the project dropdown and choose **Add project** to save a folder.
Hush remembers the last selection. For Git projects, click the branch name
in the top bar to switch local or remote branches while the agent is idle. Hush checks
each remote on open and flags cached results if a remote is unreachable.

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
Completed changes remain. A turn allows 48 tool calls, with two minutes
per command. Select a row in **Sessions** to inspect live activity or read
the session summary. Click the **Open full session** icon at the top right to
see saved prompts, tool activity and Markdown-formatted intermediate and final
replies in a resizable window. **Follow up** returns to the composer with the
session selected.
After each completed turn, Hush makes one additional tool-free request to the
same model to update the one- or two-sentence summary. Reopening a session
uses the saved summary.

Hush keeps the last 30 sessions per project.
Prompts, summaries, replies and tool labels (including command text) are saved locally;
raw tool results and attachments aren't restored. Choose **New chat** beside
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
