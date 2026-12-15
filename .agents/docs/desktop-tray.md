# Desktop tray mode

Hush starts in the tray by default with `npm run devtop`, `npx electron .`
after a web build, and packaged releases. The setting lives in
[`desktop/config.js`](../../desktop/config.js). Smoke launches use their normal
test window, regardless of tray settings.

## Panel behavior

- No renderer starts until the panel is opened. On macOS the tray app does not
  keep a Dock icon; on Windows the panel does not get a taskbar button.
- On macOS and Windows, clicking the icon opens the panel near it, within that
  display's usable area. Right-click the icon for the native menu.
- On Linux, choose **Open panel** from the native tray menu. Linux needs a desktop
  tray host. Electron doesn't expose Linux tray-icon coordinates, so Sundown
  uses the pointer as an anchor on X11 and leaves placement to the compositor
  in a Wayland session.
- Clicking away or pressing Escape hides the panel without discarding its state.
  If the panel is closed, the tray stays active and the next open creates it again.
  The native menu's **Quit** action exits the app.

## Application integration

The panel loads the same application entry point as a regular desktop window,
with `?tray=1` to fill the popup. Width and height in `desktop/config.js` are
device-independent pixels. Set `icon` to an app-relative image path (if you
change the path, include the new file in `build.files` in `package.json`).
`open_label` and `quit_label` set the text of the native tray menu.
macOS uses the monochrome `robotTemplate.png` for menu bar contrast. The
header and other trays use `hush.png` from `desktop/icons/robot.svg`.
The project dropdown lists folders from `projects.json` in Electron's user
data directory, most recent first. Only **Add project** opens a native dialog.
The branch dropdown lists local branches first, then checks each configured
remote with `git ls-remote --heads`. Unreachable remotes fall back to cached
remote-tracking refs, excluding symbolic aliases. `desktop/gateway_git.js`
fetches a selected remote-only branch before creating a local branch. An
existing local branch must track the selected remote to be reused. The
main process checks the selected project and blocks switches during agent runs.
The main panel contains the editable composer and scrollable Sessions list.
The header chart toggles the same 30-day model usage breakdown as
**Settings → Model usage**. Both fetch fresh gateway data on open.
`spend()` runs `desktop/gateway_usage.py` with the gateway runtime for a
read-only aggregate of LiteLLM spend logs, including zero-cost requests.
`desktop/gateway_usage.js` estimates standard API token costs from the proxy's
catalog. Unpriced rows retain their counts and spend with a null estimate.
On each idle row, **Follow Up** loads the conversation into the composer and
**Archive** deletes it from local project history. Both preserve unsent drafts.
Selecting a row shows a read-only summary or live activity for a running session.
The **Open full session** header icon sends a snapshot to a resizable, frameless window running
`app/session.js`. Drag the Hush header to move it or click **X** to close it.
The separate viewer uses a selectable HTML transcript below its canvas header.
`app/session_markdown.js` renders only assistant text as Markdown, with raw
HTML, navigation and embedded images disabled. Prompts and tool activity are
escaped plain text. Consecutive tool calls are grouped in a collapsed disclosure
between messages. The main process scopes the snapshot to that window's web
contents and releases it on close. The viewer has no gateway actions beyond
reading its snapshot. Intermediate assistant text accompanying tool calls is
stored in turn steps with state `response`, in order with tool labels. Older
sessions only have the activity and replies saved at the time. Sessions are stored
in renderer local storage by project path. The gateway uses the prior summary,
prompt text and final reply to update the summary without tools. The summary
prompt and output stay outside the conversation history. Every new
or resumed project turn uses `hush:gateway`
with action `agent`; the main process checks the project against the current
selection. `desktop/gateway_agent.js` owns the tool loop and reports activity
through `hush:activity`. File tools use project-relative paths. The command
tool launches a local shell with the project as its working directory.
Hiding the panel keeps work running; navigation, window destruction, Stop
and gateway shutdown cancel the run.

[`app/hush.js`](../../app/hush.js) draws with Sundown's immediate-mode 2D
widgets. Keep all panel UI in `#ui-canvas`, including inputs, icons, previews,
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
