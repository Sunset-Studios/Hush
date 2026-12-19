import { createRequire } from "node:module";
import { userInfo } from "node:os";
import path from "node:path";

const require = createRequire(import.meta.url);
const output_limit = 256 * 1024;

export function atlas_terminals(cwd, send) {
  const sessions = new Map();

  function close(id) {
    const session = sessions.get(id);
    sessions.delete(id);
    session?.pty.kill();
  }

  function dispose() {
    for (const id of sessions.keys()) close(id);
  }

  function request({ action, id, cols, rows, data }) {
    if (!Number.isSafeInteger(id) || id < 1) throw new Error("Invalid terminal ID");
    if (action === "open" || action === "resize") {
      if (![cols, rows].every((n) => Number.isInteger(n) && n > 0 && n <= 4096)) {
        throw new Error("Invalid terminal dimensions");
      }
    }
    const session = sessions.get(id);
    if (action === "open") {
      if (session || sessions.size >= 16) throw new Error("Cannot open another terminal");
      const shell =
        process.platform === "win32"
          ? process.env.ComSpec || "cmd.exe"
          : process.env.SHELL || userInfo().shell || "/bin/sh";
      const args = process.platform === "darwin" ? ["-l"] : [];
      const pty = require("node-pty").spawn(shell, args, {
        cwd,
        cols,
        rows,
        name: "xterm-256color",
      });
      const current = { pty, pending: 0 };
      sessions.set(id, current);
      pty.onData((text) => {
        if (sessions.get(id) !== current) return;
        current.pending += text.length;
        if (current.pending >= output_limit) pty.pause();
        send({ id, data: text });
      });
      pty.onExit(({ exitCode }) => {
        if (sessions.get(id) !== current) return;
        sessions.delete(id);
        send({ id, exitCode });
      });
      return path.basename(shell);
    }
    if (!session) return;
    if (action === "close") return close(id);
    if (action === "resize") return session.pty.resize(cols, rows);
    if (action === "write" && typeof data === "string") return session.pty.write(data);
    if (action === "ack" && Number.isSafeInteger(data) && data > 0 && data <= session.pending) {
      const paused = session.pending >= output_limit;
      session.pending -= data;
      if (paused && session.pending < output_limit) session.pty.resume();
      return;
    }
    throw new Error("Invalid terminal request");
  }
  return { request, dispose };
}
