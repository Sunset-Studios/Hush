import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { toolbar } from "./atlas_shell.js";
import { family, surface_renderer } from "./atlas_canvas.js";
import { muted, mint } from "./widgets.js";
import { element } from "./atlas_graph.js";

export function mount_terminal(tools, panel, warn, set_drawer) {
  const toggle = tools.add("", "Terminal (Ctrl+`)", toggle_panel, 38, 34, "terminal").button;
  toggle.ariaLabel = "Terminal";
  toggle.ariaExpanded = "false";
  panel.ariaLabel = "Terminal";
  panel.hidden = true;
  const grip = element(panel, "canvas", "terminal-grip");
  const repaint_grip = surface_renderer(grip, (ctx, width) => {
    if (!grip.matches(":hover, :active")) return;
    ctx.fillStyle = mint;
    ctx.fillRect(0, 3, width, 2);
  });
  grip.onpointerenter = grip.onpointerleave = grip.onlostpointercapture = repaint_grip;
  grip.title = "Drag to resize terminal";
  const bar = element(panel, "div", "terminal-bar");
  const title = toolbar(bar, "terminal-title", 28);
  title.caption("Terminal", "#e3ebf3", false, `700 12px ${family}`);
  const strip = element(bar, "div", "terminal-tabs");
  const controls = toolbar(bar, "terminal-actions", 28, 4);
  const add = controls.add("+", "New terminal (Ctrl+Shift+`)", create_tab, 28, 28, "window");
  add.button.ariaLabel = "New terminal";
  const clear = controls.add(
    "Clear",
    "Clear scrollback",
    () => {
      active.term.clear();
      active.term.focus();
    },
    46,
    24
  );
  const hide = controls.add("−", "Hide terminal (Ctrl+`)", toggle_panel, 28, 28, "window");
  hide.button.ariaLabel = "Hide terminal";
  add.color = hide.color = clear.color = muted;
  clear.font = `12px ${family}`;
  const tabs = new Map();
  let active,
    sequence = 0;

  function toggle_panel() {
    if (panel.hidden) {
      if (active) select(active);
      else create_tab();
    } else {
      set_drawer(false);
      toggle.ariaExpanded = "false";
      toggle.focus();
    }
  }

  function select(tab) {
    if (active) {
      active.pane.hidden = true;
      active.close.color = muted;
      active.label.ariaPressed = "false";
    }
    active = tab;
    tab.pane.hidden = false;
    if (panel.hidden) set_drawer(true);
    toggle.ariaExpanded = "true";
    tab.close.color = mint;
    tab.label.ariaPressed = "true";
    tab.item.scrollIntoView({ block: "nearest", inline: "nearest" });
    tab.fit.fit();
    tab.term.focus();
  }

  function close(tab) {
    const order = [...tabs.values()];
    const index = order.indexOf(tab);
    tabs.delete(tab.id);
    if (!tab.exited) request(tab, "close");
    tab.term.dispose();
    tab.pane.remove();
    tab.tools.invalidate.dispose();
    tab.item.remove();
    if (active !== tab) return;
    active = null;
    if (tabs.size) select(order[index + 1] || order[index - 1]);
    else toggle_panel();
  }

  function request(tab, action, data) {
    const { cols, rows } = tab.term;
    return window.hush.atlasTerminal({ id: tab.id, action, data, cols, rows }).catch((error) => {
      warn(error.message);
      if (action === "open" && tabs.has(tab.id)) finish(tab, "Could not start shell");
    });
  }

  function create_tab() {
    if (tabs.size >= 16) return warn("Close a terminal before opening another (16 maximum).");
    const id = ++sequence;
    const tools = toolbar(strip, "terminal-tab", 26, 0);
    const item = tools.canvas;
    const shell = tools.add(
      `Shell ${id}`,
      `Terminal ${id}`,
      () => select(tab),
      undefined,
      24,
      "shell"
    );
    shell.font = `12px ${family}`;
    shell.inset = 30;
    const label = shell.button;
    const close_button = tools.add("×", `Close terminal ${id}`, () => close(tab), 26, 26);
    close_button.font = `16px ${family}`;
    shell.color = close_button.color = muted;
    item.onfocusin = () => item.scrollIntoView({ block: "nearest", inline: "nearest" });
    const pane = element(panel, "div", "terminal-pane");
    const term = new Terminal({
      fontFamily: 'Menlo, Consolas, "Liberation Mono", monospace',
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: true,
      cursorStyle: "bar",
      scrollback: 5000,
      theme: {
        background: "#10161e",
        foreground: "#e3ebf3",
        cursor: "#92efc5",
        selectionBackground: "#355364",
        green: "#92efc5",
        blue: "#91baff",
        red: "#ff939a",
        yellow: "#ffcf85",
      },
    });
    const fit = new FitAddon();
    const tab = {
      id,
      tools,
      shell,
      close: close_button,
      item,
      label,
      pane,
      term,
      fit,
      exited: false,
    };
    tabs.set(id, tab);
    term.loadAddon(fit);
    if (panel.hidden) set_drawer(true);
    term.open(pane);
    select(tab);
    request(tab, "open").then((shell) => {
      if (shell && tabs.has(id)) {
        tab.shell.text = label.textContent = `${shell} ${id}`;
        tools.layout();
        if (tab === active && !panel.hidden)
          item.scrollIntoView({ block: "nearest", inline: "nearest" });
      }
    });
    term.onData((text) => request(tab, "write", text));
    term.onResize(() => {
      if (!tab.exited) request(tab, "resize");
    });
  }

  function finish(tab, message) {
    tab.exited = true;
    tab.shell.exited = true;
    tab.tools.invalidate();
    tab.label.title = message;
    tab.term.options.disableStdin = true;
    tab.term.writeln(`\r\n\x1b[90m[${message}]\x1b[0m`);
  }

  window.hush.onAtlasTerminal(({ id, data, exitCode }) => {
    const tab = tabs.get(id);
    if (!tab) return;
    if (data === undefined) return finish(tab, `Shell exited with code ${exitCode}`);
    tab.term.write(data, () => {
      if (!tab.exited && tabs.has(id)) request(tab, "ack", data.length);
    });
  });

  grip.onpointerdown = (event) => {
    grip.setPointerCapture(event.pointerId);
  };
  grip.onpointermove = (event) => {
    if (grip.hasPointerCapture(event.pointerId)) {
      set_drawer(true, event.clientY);
    }
  };
  const observer = new ResizeObserver(() => {
    if (!panel.hidden) active?.fit.fit();
  });
  observer.observe(panel);
  window.addEventListener(
    "keydown",
    (event) => {
      if (event.ctrlKey && event.code === "Backquote") {
        event.preventDefault();
        event.stopPropagation();
        if (!event.repeat) event.shiftKey ? create_tab() : toggle_panel();
      }
    },
    true
  );
  panel.onkeydown = (event) => event.stopPropagation();
}
