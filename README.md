# Hush

Hush is a compact desktop AI assistant built with Electron and Sundown's
immediate-mode UI. Run `npm install` and `npm run devtop` to start Hush in
the menu bar or system tray. Click the waveform icon to open the panel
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

- **OpenAI → Account:** Select **Continue with ChatGPT**, authorize
  [plan usage](https://developers.openai.com/siwc/token-sharing-open-source)
  in your browser, then reopen Hush and choose a ChatGPT model. Eligible
  plans only. Previous Codex connections require a fresh sign-in.
- **Gemini → Account:** Select **Continue with Google**. Hush downloads and
  verifies the official [Antigravity ACP runtime](https://antigravity.google/docs/ide/extensions/acp/)
  on first use and reuses it locally. Complete personal Google sign-in and
  reopen Hush. This route uses the first available Gemini model for text
  and text files.
- **Anthropic:** Claude is available by API key only. Previous Claude Code
  connections are inactive.
- **API key:** Paste the provider API key and press **Sync**. Select a chat
  model from the filtered results. Scroll with the mouse wheel, trackpad, or
  scrollbar. Clear the search to see all providers. Sync again with a key to
  refresh that provider's catalog and replace its credentials. For a local
  endpoint, choose **Custom or local model** and enter its routing details.

Account requests use provider plan limits outside LiteLLM’s API spending
report. Hush encrypts ChatGPT credentials with Electron’s OS-backed
`safeStorage` and refreshes them locally. **Disconnect** revokes the
ChatGPT refresh token and removes the local session. Review access and
limits in [ChatGPT Usage](https://chatgpt.com/settings/usage). Google credentials
remain with Antigravity; disconnecting removes its route from Hush.

## Chat

Auto uses the first available model. Press Enter to run or Shift+Enter for a new
line. Attach a text file or image with the paperclip, drag and drop, or paste an
image. Folder selection shares the workspace name and branch, not its contents.
Hush currently chats with the model; it cannot edit files or run tests.

History stores the last 30 prompt/reply pairs locally. Use **…** for a new
chat, spending, or clearing history. Stop cancels Hush's pending request;
the provider may still complete processing.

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
| `npm run test:gateway` | Tests temporary provisioning, authentication and routing without paid requests |
| `npm run build` | Web preview in `dist/` |
| `npm run buildtop` | Unpacked Electron app in `executables/` |
| `npm run make` | Desktop packages in `executables/`: DMG and ZIP on macOS, NSIS installer on Windows, AppImage on Linux |

Build on the target OS for distribution. Configure electron-builder for Apple
code signing and notarization for public macOS releases. See the
[tray guide](.agents/docs/desktop-tray.md) and [smoke guide](.agents/docs/smoke.md)
for more details.
