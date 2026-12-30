import { spawn } from "node:child_process";
import { homedir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";

function valid_array(text) {
  if (!text.startsWith("[") || !text.endsWith("]")) return false;
  const body = text.slice(1, -1);
  return (
    !body ||
    body
      .split(",")
      .every(
        (part) =>
          /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(part.trim()) && Number.isFinite(Number(part))
      )
  );
}

export function compiler_command(messages) {
  const last = messages.at(-1);
  if (last?.role !== "user" || typeof last.content !== "string") return null;
  const text = last.content.trim();
  if (!/^\/hushc(?:\s|$)/.test(text)) return null;
  const [, action, ...args] = text.split(/\s+/);
  if (
    action === "export" &&
    args.length === 1 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(args[0])
  )
    return [action, ...args];
  if (action === "inspect" && args.length === 1 && args[0] === "--graph") return [action, ...args];
  if (
    action === "verify" &&
    (!args.length || (args.length === 1 && /^[a-z][a-z0-9_]{0,47}$/.test(args[0])))
  )
    return [action, ...args];
  if (["build", "test", "emit", "rebuild"].includes(action) && !args.length) return [action];
  if (action === "run" && valid_array(args.join(" "))) return [action, "run", args.join(" ")];
  if (
    action === "run" &&
    args.length >= 2 &&
    /^[a-z][a-z0-9_]*$/.test(args[0]) &&
    ((args.length === 3 && args.slice(1).every((v) => /^-?\d+$/.test(v))) ||
      valid_array(args.slice(1).join(" ")))
  )
    return args[1].startsWith("[") ? [action, args[0], args.slice(1).join(" ")] : [action, ...args];
  throw new Error(
    "Use /hushc build, export FILE, emit, test, verify [OP], inspect --graph, rebuild or run [1,2,3] / run OP LEFT RIGHT / run OP [1,2,3]."
  );
}

export async function run_compiler(command, project, complete, on_event, signal) {
  signal.throwIfAborted();
  const [action, ...args] = command;
  const bin = process.env.HUSHC_BIN || path.join(homedir(), ".cargo", "bin", "hushc");
  if (project === homedir()) throw new Error("Select a dedicated Markdown project first.");
  if (!path.isAbsolute(bin)) throw new Error("HUSHC_BIN must be an absolute path.");
  // Snapshot commands have plain CLI output. Never interpret project data
  // as a model request, even if a cached graph looks like a bridge event.
  const snapshot = action === "verify" || action === "inspect";
  const argv = snapshot ? [action, project] : [action, project, "--bridge"];
  if (snapshot || action === "export") argv.push(...args);
  else if (args.length) argv.push("--", ...args);
  const child = spawn(bin, argv, {
    cwd: homedir(),
    env: {
      ...process.env,
      PATH: path.join(homedir(), ".cargo", "bin") + path.delimiter + process.env.PATH,
    },
    signal,
    windowsHide: true,
  });
  let error;
  let diagnostics = "";
  const finished = new Promise((resolve) => {
    child.on("error", (e) => {
      error = e;
    });
    child.once("close", resolve);
  });
  child.stdin.on("error", (e) => {
    error ??= e;
  });
  child.stderr.setEncoding("utf8").on("data", (data) => {
    diagnostics = (diagnostics + data).slice(-4096);
  });
  const progress = [];
  try {
    for await (const line of createInterface({ input: child.stdout })) {
      signal.throwIfAborted();
      if (snapshot) {
        progress.push(line);
        continue;
      }
      const event = JSON.parse(line);
      if (event.event === "progress") {
        progress.push(event.label.trim());
        on_event?.({ state: "status", label: event.label });
      } else if (event.event === "model") {
        const response = await complete(
          [
            { role: "system", content: event.system },
            {
              role: "user",
              content: typeof event.input === "string" ? event.input : JSON.stringify(event.input),
            },
          ],
          undefined,
          undefined,
          undefined,
          event.json_plan
        );
        const message = response?.choices?.[0]?.message?.content;
        const content = Array.isArray(message)
          ? message
              .filter((part) => part?.type === "text")
              .map((part) => part.text)
              .join("")
          : message;
        if (typeof content !== "string" || !content.trim())
          throw new Error("hushc needs a text model response");
        signal.throwIfAborted();
        child.stdin.write(JSON.stringify(content) + "\n");
      } else throw new Error("Unknown hushc event");
    }
    const code = await finished;
    signal.throwIfAborted();
    if (error?.code === "ENOENT")
      throw new Error(
        "Install hushc with cargo install --locked --path compiler from the Hush checkout."
      );
    if (error) throw error;
    if (code !== 0) throw new Error(diagnostics.trim() || "hushc failed");
    if (action === "inspect") {
      const graph = JSON.parse(progress.join("\n"));
      progress.length = 0;
      progress.push(
        graph.binary ? "Last verified build" : "Unverified preview",
        `Affected: ${graph.affected.join(", ") || "none"}`,
        `Reused: ${graph.reused.join(", ") || "none"}`
      );
      for (const [old, current] of Object.entries(graph.aliases ?? {})) {
        progress.push(`${old} now maps to ${current}`);
      }
      for (const input of Object.keys(graph.outputs ?? {})) {
        progress.push(`run — preserve exact output bytes for ${input}`);
      }
      for (const [id, properties] of Object.entries(graph.properties ?? {})) {
        for (const [text, rules] of Object.entries(properties)) {
          progress.push(`${id} — ${text} (${JSON.stringify(rules)})`);
        }
      }
      for (const [id, node] of Object.entries(graph.nodes)) {
        const deps = node.dependencies.length ? ` depends on ${node.dependencies.join(", ")}` : "";
        progress.push(`${id} (${node.kind})${deps}`);
      }
    }
    return { choices: [{ message: { role: "assistant", content: progress.join("\n") } }] };
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
    await finished;
  }
}
