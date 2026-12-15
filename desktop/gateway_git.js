import { execFile } from "node:child_process";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const execute = promisify(execFile);

async function git(cwd, args, timeout = 3000) {
  const { stdout } = await execute("git", args, {
    cwd,
    timeout,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.replace(/\r?\n$/, "");
}

async function folder_files(project) {
  const files = [];
  const folders = [""];
  const skipped = new Set([".git", ".hg", ".svn", "node_modules", ".venv"]);
  while (folders.length) {
    const folder = folders.pop();
    const entries = await readdir(join(project, folder), { withFileTypes: true });
    for (const entry of entries) {
      if (skipped.has(entry.name)) continue;
      const path = folder + entry.name;
      if (entry.isDirectory()) folders.push(path + "/");
      else if (entry.isFile()) files.push(path);
    }
  }
  return files;
}

export async function project_files(project) {
  try {
    const output = await git(project, [
      "ls-files",
      "-zt",
      "--cached",
      "--others",
      "--deleted",
      "--exclude-standard",
      "--",
      ".",
    ]);
    const files = new Set();
    for (const row of output.split("\0")) {
      if (!row) continue;
      const path = row.slice(2);
      if (row.startsWith("R ")) files.delete(path);
      else if (!row.startsWith("S ")) files.add(path);
    }
    return [...files];
  } catch (error) {
    if (error.code === "ENOENT" || error.code === 128) return folder_files(project);
    throw error;
  }
}

export async function current_branch(project) {
  try {
    return (await git(project, ["branch", "--show-current"])) || "Detached HEAD";
  } catch (error) {
    if (error.code === 128 || error.code === "ENOENT") return "";
    throw error;
  }
}

export async function local_branches(project) {
  const refs = await git(project, ["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"]);
  return refs ? refs.split(/\r?\n/) : [];
}

async function remotes(project) {
  const names = await git(project, ["remote"]);
  return names ? names.split(/\r?\n/) : [];
}

async function remote_heads(project, remote) {
  try {
    const refs = await git(project, ["ls-remote", "--heads", "--", remote], 12000);
    const names = refs ? refs.split(/\r?\n/).map((row) => row.split("\trefs/heads/")[1]) : [];
    return { remote, names, cached: false };
  } catch {
    const prefix = `refs/remotes/${remote}/`;
    const refs = await git(project, ["for-each-ref", "--format=%(refname)%09%(symref)", prefix]);
    const names = refs
      .split(/\r?\n/)
      .filter((row) => row.endsWith("\t"))
      .map((row) => row.slice(prefix.length, -1));
    return { remote, names, cached: true };
  }
}

export async function remote_branches(project) {
  return Promise.all((await remotes(project)).map((remote) => remote_heads(project, remote)));
}

async function remote_switch_args(project, remote, branch, exists) {
  if (!(await remotes(project)).includes(remote)) throw new Error("Unknown remote.");
  if (typeof branch !== "string" || branch === "HEAD" || branch.startsWith("-"))
    throw new Error("Invalid branch name.");
  const ref = `refs/remotes/${remote}/${branch}`;
  await git(project, ["check-ref-format", `refs/heads/${branch}`]);
  if (exists) {
    const upstream = await git(project, [
      "for-each-ref",
      "--format=%(upstream)",
      `refs/heads/${branch}`,
    ]);
    if (upstream !== ref)
      throw new Error(`Local ${branch} already exists with a different or no upstream.`);
    return ["--", branch];
  }
  await git(
    project,
    [
      "fetch",
      "--no-tags",
      "--no-write-fetch-head",
      "--refmap=",
      "--",
      remote,
      `refs/heads/${branch}:${ref}`,
    ],
    60000
  );
  return ["-c", branch, ref];
}

export async function switch_branch(project, branch, remote = null) {
  const exists = (await local_branches(project)).includes(branch);
  if (!remote && !exists) throw new Error("Unknown local branch.");
  try {
    const args = remote
      ? await remote_switch_args(project, remote, branch, exists)
      : ["--", branch];
    await git(project, ["switch", "--no-guess", "--no-overwrite-ignore", ...args], 60000);
  } catch (error) {
    if (error.code === undefined) throw error;
    const message = error.stderr?.trim().split(/\r?\n/)[0];
    if (message?.includes("would be overwritten"))
      throw new Error("Local files would be overwritten. Save changes elsewhere first.", {
        cause: error,
      });
    throw new Error(message || "Could not switch branches.", { cause: error });
  }
  return current_branch(project);
}
