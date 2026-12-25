import { execFile } from "node:child_process";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { randomInt, randomUUID } from "node:crypto";
import { promisify } from "node:util";

const execute = promisify(execFile);

export async function git(cwd, args, timeout = 3000, environment) {
  const { stdout } = await execute("git", args, {
    cwd,
    timeout,
    windowsHide: true,
    maxBuffer: 32 * 1024 * 1024,
    env: { ...process.env, ...environment, GIT_TERMINAL_PROMPT: "0" },
  });
  return stdout.replace(/\r?\n$/, "");
}

export async function checkout_changes(root) {
  const prefix = await git(root, ["rev-parse", "--show-prefix"]);
  const status = await git(
    root,
    ["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all", "--", "."],
    10000
  );
  const changes = new Map();
  for (const row of status.split("\0")) {
    if (!row) continue;
    const path = row.slice(3);
    if (!path.startsWith(prefix)) continue;
    const file = path.slice(prefix.length);
    const flags = row.slice(0, 2);
    changes.set(file, (changes.get(file) || "") + flags);
  }
  return changes;
}

export async function checkout_versions(root, file, flags) {
  const added = /^[A?]|^ A/.test(flags);
  const conflict = /U|AA|DD/.test(flags);
  const head =
    added || conflict ? null : await git(root, ["rev-parse", "--verify", `HEAD:./${file}`]);
  const staged = !conflict && ![" ", "?"].includes(flags[0]);
  const index =
    staged && flags[0] !== "D" ? await git(root, ["rev-parse", "--verify", `:./${file}`]) : null;
  return { head, index, staged, conflict };
}

export async function checkout_blob(root, oid, limit) {
  if (!oid) return Buffer.alloc(0);
  if (Number(await git(root, ["cat-file", "-s", oid])) > limit) return null;
  const { stdout } = await execute("git", ["cat-file", "blob", oid], {
    cwd: root,
    encoding: "buffer",
    maxBuffer: limit,
    timeout: 5000,
    windowsHide: true,
  });
  return stdout;
}

export async function restore_file(root, file, added) {
  const args = added ? ["rm", "-f"] : ["restore", "--source=HEAD", "--staged", "--worktree"];
  await git(root, ["--literal-pathspecs", ...args, "--", file], 10000);
}

export function skippable_discovery_error(error) {
  return error.code === "EPERM" || error.code === "EACCES" || error.code === "ENOENT";
}

async function folder_files(project, warn) {
  const files = [];
  const folders = [""];
  const skipped = new Set([".git", ".hg", ".svn", "node_modules", ".venv"]);
  while (folders.length) {
    const folder = folders.pop();
    let entries;
    try {
      entries = await readdir(resolve(project, folder), { withFileTypes: true });
    } catch (error) {
      if (!folder || !skippable_discovery_error(error)) throw error;
      warn(error.message);
      continue;
    }
    for (const entry of entries) {
      if (skipped.has(entry.name)) continue;
      const path = folder + entry.name;
      if (entry.isDirectory()) folders.push(path + "/");
      else if (entry.isFile()) files.push(path);
    }
  }
  return files;
}

export async function project_files(project, warn = console.warn) {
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
    if (error.code === "ENOENT" || error.code === 128) return folder_files(project, warn);
    throw error;
  }
}

export async function current_branch(project, identify_detached = false) {
  try {
    const branch = await git(project, ["branch", "--show-current"]);
    if (!branch && identify_detached)
      return `Detached HEAD ${await git(project, ["rev-parse", "HEAD"])}`;
    return branch || "Detached HEAD";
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

async function remote_base(project, remote, branch, reuse) {
  if (!(await remotes(project)).includes(remote)) throw new Error("Unknown remote.");
  if (typeof branch !== "string" || branch === "HEAD" || branch.startsWith("-"))
    throw new Error("Invalid branch name.");
  const ref = `refs/remotes/${remote}/${branch}`;
  await git(project, ["check-ref-format", `refs/heads/${branch}`]);
  if (reuse) {
    const upstream = await git(project, [
      "for-each-ref",
      "--format=%(upstream)",
      `refs/heads/${branch}`,
    ]);
    if (upstream !== ref)
      throw new Error(`Local ${branch} already exists with a different or no upstream.`);
    return null;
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
  return ref;
}

const adjectives =
  "amber blue bright calm cedar cool dawn golden green misty quiet red silver soft swift warm".split(
    " "
  );
const nouns =
  "brook cloud comet dune falcon fern fox grove lake moon owl pine ridge river star wolf".split(
    " "
  );

async function worktree_label(root, local) {
  const count = adjectives.length * nouns.length;
  const start = randomInt(count);
  for (let offset = 0; offset < count; offset++) {
    const index = (start + offset) % count;
    const label = `${adjectives[Math.floor(index / nouns.length)]}-${nouns[index % nouns.length]}`;
    if (local.includes(`hush/wt-${label}`)) continue;
    try {
      await lstat(`${root}-${label}`);
    } catch (error) {
      if (error.code === "ENOENT") return label;
      throw error;
    }
  }
  throw new Error("No worktree names available.");
}

function managed_worktree(branch, directory, primary) {
  if (!branch?.startsWith("hush/wt-")) return false;
  const label = branch.slice("hush/wt-".length);
  if (/^[0-9a-f]{8}$/.test(label)) return basename(directory).endsWith(`-hush-wt-${label}`);
  const [adjective, noun, extra] = label.split("-");
  return (
    extra === undefined &&
    adjectives.includes(adjective) &&
    nouns.includes(noun) &&
    directory === `${primary}-${label}`
  );
}

async function worktree_records(project) {
  const output = await git(project, ["worktree", "list", "--porcelain", "-z"]);
  return output
    .split("\0\0")
    .filter(Boolean)
    .map((record) => {
      const fields = record.split("\0");
      return { directory: resolve(fields[0].slice("worktree ".length)), fields };
    });
}

export async function worktrees(project) {
  const root = resolve(await git(project, ["rev-parse", "--show-toplevel"]));
  const prefix = await git(project, ["rev-parse", "--show-prefix"]);
  const records = await worktree_records(project);
  const trees = [];
  for (const [index, { directory, fields }] of records.entries()) {
    if (fields.includes("bare") || fields.some((field) => field.startsWith("prunable"))) continue;
    const branch = fields
      .find((field) => field.startsWith("branch refs/heads/"))
      ?.slice("branch refs/heads/".length);
    const head = fields.find((field) => field.startsWith("HEAD "))?.slice(5);
    trees.push({
      directory,
      path: directory === root ? project : resolve(directory, prefix),
      branch,
      head,
      primary: index === 0,
      managed: managed_worktree(branch, directory, records[0].directory),
    });
  }
  return trees;
}

export async function validate_worktree(project, path, trees) {
  trees ??= await worktrees(project);
  if (!trees.some((tree) => tree.path === path)) throw new Error("Worktree no longer available.");
  if (path !== project) {
    const common = async (folder) =>
      resolve(await git(folder, ["rev-parse", "--path-format=absolute", "--git-common-dir"]));
    if ((await common(project)) !== (await common(path)))
      throw new Error("Worktree belongs to another repository.");
  }
  return path;
}

async function check_project_folder(project, base) {
  const prefix = await git(project, ["rev-parse", "--show-prefix"]);
  if (prefix) {
    const kind = await git(project, ["cat-file", "-t", `${base}:${prefix.slice(0, -1)}`]);
    if (kind !== "tree") throw new Error("Project folder missing on that branch.");
  }
  return prefix;
}

async function pull_source(project, branch, tree, trees) {
  const base =
    tree && !tree.primary
      ? await git(project, [
          "config",
          "--local",
          "--default",
          "",
          "--get",
          `branch.${branch}.hushBase`,
        ])
      : "";
  const source = base || branch;
  await git(project, ["check-ref-format", `refs/heads/${source}`]);
  const upstream = await git(project, [
    "for-each-ref",
    "--format=%(upstream:remotename)%09%(upstream:remoteref)",
    `refs/heads/${source}`,
  ]);
  const [remote, ref] = upstream.split("\t");
  if (!remote && !base && tree?.managed) {
    const primary = trees.find((item) => item.primary)?.branch;
    if (!primary) throw new Error("No base branch available for this worktree.");
    return pull_source(project, primary);
  }
  if (remote && !ref?.startsWith("refs/heads/")) throw new Error("Unsupported upstream ref.");
  const names = await remotes(project);
  const origin =
    remote || (names.includes("origin") ? "origin" : names.length === 1 ? names[0] : null);
  if (!origin || !names.includes(origin))
    throw new Error(`Configure a remote upstream for ${source}.`);
  return { remote: origin, branch: ref ? ref.slice("refs/heads/".length) : source };
}

const experiment_pattern = /^hush\/exp-[a-zA-Z0-9_-]+-[0-9a-f]{8}$/;
export const experiment_key = (branch) => `branch.${branch}.hushExperiment`;
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
export async function experiment_info(folder, tree) {
  if (!experiment_pattern.test(tree.branch)) return null;
  const value = await git(folder, [
    "config",
    "--local",
    "--get",
    experiment_key(tree.branch),
  ]).catch((error) => {
    if (error.code !== 1) throw error;
  });
  if (!value) return null;
  const data = JSON.parse(value);
  if (
    !oid.test(data.base) ||
    typeof data.name !== "string" ||
    typeof data.source !== "string" ||
    typeof data.origin !== "string"
  )
    throw new Error("Experiment metadata does not match this checkout.");
  return data.directory === tree.directory ? data : null;
}

export async function require_idle(runs, checkout) {
  if (!runs.size) return;
  const root = resolve(await git(checkout, ["rev-parse", "--show-toplevel"]));
  for (const { project } of runs.values()) {
    if (!project) continue;
    const active = await realpath(project);
    if (active === root || active.startsWith(root + sep))
      throw new Error(
        "This checkout is in use. Choose another worktree or wait for its sessions to finish."
      );
  }
}

export async function select_branch(
  project,
  { action, branch, remote, name, target },
  folder = project,
  on_warning = console.warn,
  runs = new Map()
) {
  try {
    if (action === "create" || action === "switch") {
      const active = await current_branch(project);
      if (experiment_pattern.test(active)) {
        const trees = await worktrees(folder);
        const tree = trees.find((item) => item.path === project);
        if (
          tree &&
          (await experiment_info(folder, tree)) &&
          (action === "create" || remote || !trees.some((item) => item.branch === branch))
        )
          throw new Error("Leave the experiment before switching in place.");
      }
    }
    if (action === "remove_worktree") {
      target ??= project;
      const trees = await worktrees(folder);
      const tree = trees.find((item) => item.path === target);
      if (target === folder || !tree || tree.primary || !tree.branch || tree.branch !== branch)
        throw new Error("Select an available linked worktree to delete.");
      await validate_worktree(folder, target, trees);
      const experiment = await experiment_info(folder, tree);
      await require_idle(runs, target);
      await git(folder, ["worktree", "remove", "--", tree.directory], 120000);
      const selected = target === project ? folder : project;
      if (experiment)
        await git(folder, ["config", "--local", "--unset", experiment_key(branch)]).catch((error) =>
          on_warning(`Experiment closed. ${error.message}`)
        );
      if (tree.managed) {
        try {
          await git(selected, ["branch", "-d", "--", branch]);
        } catch (error) {
          const reason = error.stderr?.trim().split(/\r?\n/)[0] || error.message;
          on_warning(`Worktree removed. ${reason}`);
        }
      }
      return selected;
    }
    const local = await local_branches(project);
    if (action === "pull") {
      if (remote || !local.includes(branch)) throw new Error("Select an available local branch.");
      const trees = await worktrees(folder);
      const tree = trees.find((item) => item.branch === branch);
      if (target !== undefined && (tree?.path !== target || tree.primary))
        throw new Error("Worktree branch has changed. Refresh the branch list.");
      if (tree) {
        await validate_worktree(folder, tree.path, trees);
        if (await experiment_info(folder, tree)) throw new Error("Cannot pull into an experiment.");
        await require_idle(runs, tree.path);
      }
      const source = await pull_source(project, branch, tree, trees);
      const ref = await remote_base(project, source.remote, source.branch, false);
      if (tree) {
        if ((await current_branch(tree.path)) !== branch)
          throw new Error("Checkout branch changed.");
        await check_project_folder(tree.path, ref);
        await git(tree.path, ["merge", "--ff-only", ref], 120000);
      } else {
        const destination = `refs/heads/${branch}`;
        if (!(await git(project, ["rev-list", "-1", `${destination}..${ref}`]))) return project;
        await git(
          project,
          ["fetch", "--quiet", "--no-tags", "--no-write-fetch-head", ".", `${ref}:${destination}`],
          60000
        );
      }
      return project;
    }
    if (action === "remove_branch") {
      if (remote || !local.includes(branch)) throw new Error("Select an available local branch.");
      await git(project, ["branch", "-d", "--", branch]);
      return project;
    }
    if (action === "create" || action === "worktree") {
      let root, generated;
      if (action === "worktree") {
        const [primary] = await worktree_records(project);
        root = primary.directory;
        if (!name) {
          generated = await worktree_label(root, local);
          name = `hush/wt-${generated}`;
        }
      }
      if (
        typeof name !== "string" ||
        !name ||
        name.startsWith("-") ||
        name === "HEAD" ||
        name.startsWith("@{")
      )
        throw new Error("Invalid branch name.");
      await git(project, ["check-ref-format", "--branch", name]);
      if (local.includes(name)) throw new Error("That branch already exists.");
      if (action === "create") {
        await require_idle(runs, project);
        await git(project, ["switch", "-c", name], 120000);
        return project;
      }
      const prefix = await check_project_folder(project, "HEAD");
      const base = await current_branch(project);
      const label = name.replace(/[^a-zA-Z0-9_-]/g, "-").slice(0, 48);
      const suffix = generated ?? `${label}-${randomUUID().slice(0, 8)}`;
      const target = `${root}-${suffix}`;
      await git(
        project,
        ["worktree", "add", "--quiet", "--no-track", "-b", name, "--", target, "HEAD"],
        120000
      );
      if (base && base !== "Detached HEAD")
        await git(project, ["config", "--local", `branch.${name}.hushBase`, base]);
      return resolve(target, prefix);
    }
    if (action !== "switch") throw new Error("Unknown branch action.");
    const exists = local.includes(branch);
    if (!remote && !exists) throw new Error("Unknown local branch.");
    const ref = remote ? await remote_base(project, remote, branch, exists) : null;
    if (exists) {
      const trees = await worktrees(folder);
      const tree = trees.find((item) => item.branch === branch);
      if (tree) return validate_worktree(folder, tree.path, trees);
    }
    await check_project_folder(project, ref || `refs/heads/${branch}`);
    const args = ref ? ["--track", "-c", branch, ref] : ["--no-guess", "--", branch];
    await require_idle(runs, project);
    await git(project, ["switch", ...args], 120000);
    return project;
  } catch (error) {
    if (error.code === undefined) throw error;
    throw new Error(error.stderr?.trim().split(/\r?\n/)[0] || "Could not complete branch action.", {
      cause: error,
    });
  }
}
