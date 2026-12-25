import { randomUUID } from "node:crypto";
import { rm, stat } from "node:fs/promises";
import { resolve } from "node:path";
import {
  experiment_info,
  experiment_key,
  current_branch,
  git,
  require_idle,
  validate_worktree,
  worktrees,
} from "./gateway_git.js";

const revision = (path, ref) => git(path, ["rev-parse", "--verify", ref]);

async function create(project, trees, name) {
  const source = trees.find((tree) => tree.path === project);
  if (!source?.branch || !source.head || (await experiment_info(project, source)))
    throw new Error("Start from a committed, non-experiment branch.");
  if (typeof name !== "string" || !name.trim() || name.length > 64 || /[\x00-\x1f]/.test(name))
    throw new Error("Enter an experiment name (1-64 characters).");
  const label = name
    .trim()
    .replace(/[^a-zA-Z0-9_-]/g, "-")
    .slice(0, 32);
  const id = `exp-${label}-${randomUUID().slice(0, 8)}`;
  const branch = `hush/${id}`;
  const directory = `${trees.find((tree) => tree.primary).directory}-${id}`;
  const data = {
    name: name.trim(),
    directory,
    source: source.branch,
    origin: source.directory,
    base: source.head,
  };
  await revision(project, `${data.base}^{commit}`);
  if (/^160000 /m.test(await git(project, ["ls-tree", "-r", data.base], 60000)))
    throw new Error("Experiments do not support submodules.");
  await git(
    project,
    ["worktree", "add", "--quiet", "--no-track", "-b", branch, "--", directory, data.base],
    120000
  );
  await git(project, ["config", "--local", experiment_key(branch), JSON.stringify(data)]);
  return { selected: directory };
}

async function check_state(path, branch, head) {
  if ((await current_branch(path)) !== branch || (await revision(path, "HEAD")) !== head)
    throw new Error("Checkout changed. Refresh the experiment.");
  const dir = await git(path, ["rev-parse", "--absolute-git-dir"]);
  for (const state of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "rebase-apply",
    "rebase-merge",
    "sequencer",
    "BISECT_LOG",
  ]) {
    if (
      await stat(resolve(dir, state)).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      })
    )
      throw new Error("Finish the Git operation first.");
  }
}

async function require_clean(path) {
  if (
    await git(
      path,
      ["status", "--porcelain", "--untracked-files=all", "--ignore-submodules=none"],
      60000
    )
  )
    throw new Error("Checkout has local changes. Save them first.");
}

// Snapshot through a private index so even untracked files appear in review without staging edits.
async function snapshot(path) {
  const index = await git(path, ["rev-parse", "--path-format=absolute", "--git-path", "index"]);
  const temporary = `${index}.hush-${randomUUID()}`;
  const env = { GIT_INDEX_FILE: temporary };
  const staged = await git(path, ["write-tree"], 60000);
  try {
    await git(path, ["read-tree", staged], 60000, env);
    await git(path, ["add", "-A", "--", "."], 60000, env);
    const tree = await git(path, ["write-tree"], 60000, env);
    if (
      (await git(path, ["ls-files", "--stage"], 60000, env))
        .split("\n")
        .some((line) => line.startsWith("160000 "))
    )
      throw new Error("Experiments do not support nested repositories or submodules.");
    return { staged, tree };
  } finally {
    await rm(temporary, { force: true });
  }
}

function commit(path, tree, parent, message) {
  return git(path, ["commit-tree", tree, "-p", parent, "-m", message]);
}

// Keep both the old index and the full working snapshot reachable on the experiment branch.
async function checkpoint(path, branch, head, snapshot, message) {
  let next = head;
  const original = await revision(path, `${head}^{tree}`);
  if (snapshot.staged !== original && snapshot.staged !== snapshot.tree)
    next = await commit(path, snapshot.staged, next, "Staged before checkpoint");
  if (snapshot.tree !== original || next !== head)
    next = await commit(path, snapshot.tree, next, message);
  if (next !== head) {
    await check_state(path, branch, head);
    if ((await git(path, ["write-tree"])) !== snapshot.staged)
      throw new Error("Index changed. Refresh the experiment.");
    await git(path, ["update-ref", `refs/heads/${branch}`, next, head]);
    await git(path, ["read-tree", snapshot.tree]);
  }
  return next;
}

async function advance(path, branch, head, next) {
  await check_state(path, branch, head);
  await require_clean(path);
  await git(path, ["merge", "--ff-only", "--no-overwrite-ignore", next], 120000);
}

export async function experiment(project, folder, input, runs = new Map()) {
  if (await git(project, ["rev-parse", "--show-prefix"]))
    throw new Error("Open the repository root to manage experiments.");
  const trees = await worktrees(folder);
  await validate_worktree(folder, project, trees);
  const { action, branch, against } = input;
  if (action === "start") return create(project, trees, input.name);
  const target = trees.find((tree) => tree.branch === branch);
  const data = target && (await experiment_info(folder, target));
  if (!data) throw new Error("Experiment no longer available.");
  const path = await validate_worktree(folder, target.path, trees);
  const head = target.head;
  await check_state(path, branch, head);
  const log = await git(path, ["log", "--first-parent", "--format=%H %s", `${data.base}..${head}`]);
  const points = log
    ? log.split("\n").map((line) => ({ id: line.split(" ")[0], name: line.slice(head.length + 1) }))
    : [];
  if ((await revision(path, `${head}~${points.length}`)) !== data.base)
    throw new Error("Experiment history changed. Check the branch before continuing.");
  points.push({ id: data.base, name: "Starting point" });
  const from = against ?? data.base;
  let comparison = from;
  if (action === "review") {
    for (const other of trees) {
      if (other === target) continue;
      const peer = await experiment_info(folder, other);
      if (!peer || peer.base !== data.base) continue;
      points.push({ id: other.branch, name: peer.name, peer: true });
      if (from === other.branch) {
        await validate_worktree(folder, other.path, trees);
        await check_state(other.path, other.branch, other.head);
        comparison = (await snapshot(other.path)).tree;
      }
    }
  }
  if (!points.some((point) => point.id === from)) throw new Error("Unknown checkpoint.");
  const source = trees.find(
    (tree) => tree.directory === data.origin && tree.branch === data.source
  );
  const accepted = data.accepted && source?.head === data.accepted ? data.accepted : null;
  if (action !== "review") await require_idle(runs, path);
  const state = await snapshot(path);
  if (action === "review") {
    const diff = await git(
      path,
      [
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--stat",
        "--patch",
        comparison,
        state.tree,
        "--",
      ],
      60000
    );
    return {
      points,
      from,
      head,
      ...state,
      accepted,
      can_accept: source?.head === data.base,
      diff,
      source: data.source,
      base: data.base,
      name: data.name,
      dirty: state.tree !== (await revision(path, `${head}^{tree}`)) || state.staged !== state.tree,
    };
  }
  if (input.head !== head || input.tree !== state.tree || input.staged !== state.staged)
    throw new Error("Experiment changed since review. Refresh and try again.");
  if (action === "checkpoint") {
    await checkpoint(path, branch, head, state, "Checkpoint: " + data.name);
    return { selected: path };
  }
  if (action === "restore") {
    const tree = await revision(path, `${from}^{tree}`);
    const saved = await checkpoint(path, branch, head, state, "Before rollback");
    if (tree !== state.tree)
      await advance(
        path,
        branch,
        saved,
        await commit(path, tree, saved, `Restore ${from.slice(0, 8)}`)
      );
    return { selected: path };
  }
  if (!source || source === target)
    throw new Error("Reopen the original branch in its checkout first.");
  const origin = await validate_worktree(folder, source.path, trees);
  await require_idle(runs, origin);
  const undo = action === "undo";
  if (
    undo
      ? !accepted || input.accepted !== data.accepted
      : action !== "accept" || source.head !== data.base || from !== data.base
  )
    throw new Error("Source changed or comparison is not against the starting point.");
  await require_clean(origin);
  const base_tree = await revision(path, `${data.base}^{tree}`);
  if (undo && (await revision(origin, `${source.head}^`)) !== data.base)
    throw new Error("Invalid acceptance history.");
  if (!undo && state.tree === base_tree) throw new Error("Nothing to accept.");
  const next = await commit(
    origin,
    undo ? base_tree : state.tree,
    source.head,
    `${undo ? "Undo" : "Accept"} experiment: ${data.name}`
  );
  if (!undo) {
    await checkpoint(path, branch, head, state, "Before acceptance");
    await require_clean(path);
    data.accepted = next;
    await git(folder, ["config", "--local", experiment_key(branch), JSON.stringify(data)]);
  }
  await advance(origin, data.source, source.head, next);
  return { selected: origin };
}
