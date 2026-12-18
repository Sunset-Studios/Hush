import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { Agent, command_output } from "./gateway_agent.js";
import { current_branch, validate_worktree } from "./gateway_git.js";

function commands(value) {
  const { build, run } = value ?? {};
  for (const command of [build, run]) {
    if (
      typeof command !== "string" ||
      command.length > 2048 ||
      /[\x00-\x1f\x7f\u2028\u2029\u202a-\u202e\u2066-\u2069]/.test(command)
    )
      throw new Error("Expected single-line build and run commands.");
  }
  return { build: build.trim(), run: run.trim() };
}

export async function build_project(root, input, project, complete, progress, signal) {
  if (input.folder !== project) await validate_worktree(input.folder, project);
  const checkout = await realpath(project);
  const branch = await current_branch(checkout, true);
  const key = createHash("sha256")
    .update(JSON.stringify([input.folder, checkout, branch]))
    .digest("hex");
  const directory = path.join(root, "builds");
  const filename = path.join(directory, `${key}.json`);
  const check_target = async () => {
    if ((await current_branch(checkout, true)) !== branch)
      throw new Error("Branch changed. Try Build & Run again.");
    signal.throwIfAborted();
  };
  progress({ state: "target", checkout, branch });
  let plan;
  if (input.approved) {
    if (input.key !== key) throw new Error("Checkout changed. Review the commands again.");
    plan = commands(input.approved);
    if (!plan.run) throw new Error("Enter a run command.");
    signal.throwIfAborted();
    await mkdir(directory, { recursive: true, mode: 0o700 });
    await writeFile(`${filename}.tmp`, JSON.stringify(plan), { mode: 0o600 });
    await rename(`${filename}.tmp`, filename);
  } else if (!input.configure) {
    try {
      plan = commands(JSON.parse(await readFile(filename, "utf8")));
      if (!plan.run) throw new Error("Missing run command. Configure Build & Run again.");
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  if (!plan) {
    progress({ state: "discovering" });
    const agent = new Agent(checkout, complete, progress, signal);
    const result = await agent.discover_build(branch);
    const text = result.choices[0].message.content.trim().replace(/^```(?:json)?\s*|\s*```$/gi, "");
    await check_target();
    try {
      return { key, proposal: commands(JSON.parse(text)) };
    } catch {
      throw new Error("Invalid command proposal. Configure again with a tool-capable model.");
    }
  }
  for (const phase of ["build", "run"]) {
    if (!plan[phase]) continue;
    await check_target();
    progress({ state: phase, label: plan[phase] });
    await command_output(checkout, plan[phase], signal, 0, (label) =>
      progress({ state: "output", label })
    );
  }
}
