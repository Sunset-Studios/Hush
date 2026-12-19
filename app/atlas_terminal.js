import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { button, element, draw_terminal_icon } from "./atlas_graph.js";

export function mount_terminal(header, root, warn) {
  const toggle = button(header, "", "Terminal (Ctrl+`)", toggle_panel);
  toggle.ariaLabel = "Terminal";
  toggle.ariaExpanded = "false";
  draw_terminal_icon(toggle);
  const panel = element(root, "section", "terminal-panel");
  panel.ariaLabel = "Terminal";
  panel.hidden = true;
  const grip = element(panel, "div", "terminal-grip");
  grip.title = "Drag to resize terminal";
  const bar = element(panel, "div", "terminal-bar");
  element(bar, "strong", "", "Terminal");
  const strip = element(bar, "div", "terminal-tabs");
  const add = button(bar, "+", "New terminal (Ctrl+Shift+`)", create_tab);
  add.ariaLabel = "New terminal";
  button(bar, "Clear", "Clear scrollback", () => {
    active.term.clear();
    active.term.focus();
  });
  button(bar, "−", "Hide terminal (Ctrl+`)", toggle_panel).ariaLabel = "Hide terminal";
  const tabs = new Map();
  let active,
    sequence = 0;

  function toggle_panel() {
    if (panel.hidden) {
      if (active) select(active);
      else create_tab();
    } else {
      panel.hidden = true;
      toggle.ariaExpanded = "false";
      toggle.classList.remove("active");
      toggle.focus();
    }
  }

  function select(tab) {
    if (active) {
      active.pane.hidden = true;
      active.item.classList.remove("selected");
      active.label.ariaPressed = "false";
    }
    active = tab;
    tab.pane.hidden = panel.hidden = false;
    toggle.ariaExpanded = "true";
    toggle.classList.add("active");
    tab.item.classList.add("selected");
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
    const item = element(strip, "div", "terminal-tab");
    const label = button(item, `Shell ${id}`, `Terminal ${id}`, () => select(tab));
    button(item, "×", `Close terminal ${id}`, () => close(tab), "close").ariaLabel =
      `Close terminal ${id}`;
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
    const tab = { id, item, label, pane, term, fit, exited: false };
    tabs.set(id, tab);
    term.loadAddon(fit);
    panel.hidden = false;
    term.open(pane);
    select(tab);
    request(tab, "open").then((shell) => {
      if (shell) label.textContent = `${shell} ${id}`;
    });
    term.onData((text) => request(tab, "write", text));
    term.onResize(() => {
      if (!tab.exited) request(tab, "resize");
    });
  }

  function finish(tab, message) {
    tab.exited = true;
    tab.item.classList.add("exited");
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

  grip.onpointerdown = (event) => grip.setPointerCapture(event.pointerId);
  grip.onpointermove = (event) => {
    if (grip.hasPointerCapture(event.pointerId)) {
      panel.style.height = `${panel.getBoundingClientRect().bottom - event.clientY}px`;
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
