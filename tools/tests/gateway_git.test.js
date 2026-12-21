import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { realpathSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { atlas_project } from "../../desktop/gateway_atlas.js";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  local_branches,
  project_files,
  remote_branches,
  select_branch,
  worktrees,
} from "../../desktop/gateway_git.js";

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function repositories(t) {
  const root = mkdtempSync(join(tmpdir(), "hush-git-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const origin = join(root, "source");
  const project = join(root, "project");
  git(root, "init", "-b", "main", origin);
  git(
    origin,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-m",
    "initial"
  );
  git(root, "clone", origin, project);
  git(origin, "branch", "feature/new");
  return { origin, project };
}

test("lists live branches per remote, excluding tags and stale refs", async (t) => {
  const { origin, project } = repositories(t);
  git(project, "branch", "local");
  git(project, "remote", "add", "second", origin);
  git(project, "update-ref", "refs/remotes/origin/deleted", "HEAD");
  git(origin, "tag", "v1");
  assert.deepEqual(await local_branches(project), ["local", "main"]);
  assert.deepEqual(
    await remote_branches(project),
    ["origin", "second"].map((remote) => ({
      remote,
      names: ["feature/new", "main"],
      cached: false,
    }))
  );
});

test("unreachable remote returns cached branches without the symbolic HEAD", async (t) => {
  const { project } = repositories(t);
  git(project, "remote", "set-url", "origin", join(project, "missing"));
  assert.deepEqual(await remote_branches(project), [
    { remote: "origin", names: ["main"], cached: true },
  ]);
});

test("remote branches switch in place and reuse matching upstreams only", async (t) => {
  const { project, origin } = repositories(t);
  git(project, "remote", "add", "second", origin);
  const choice = { action: "switch", branch: "feature/new", remote: "origin" };
  assert.equal(await select_branch(project, choice), project);
  assert.equal(
    git(project, "rev-parse", "--symbolic-full-name", "@{u}"),
    "refs/remotes/origin/feature/new"
  );
  git(project, "switch", "main");
  assert.equal(await select_branch(project, choice), project);
  assert.equal(git(project, "branch", "--show-current"), "feature/new");
  await assert.rejects(select_branch(project, { ...choice, remote: "second" }), /already exists/);
  assert.equal((await worktrees(project)).length, 1);
});

test("switches and creates local branches without adding worktrees", async (t) => {
  const { project } = repositories(t);
  writeFileSync(join(project, "dirty"), "draft");
  git(project, "branch", "existing");
  assert.equal(await select_branch(project, { action: "switch", branch: "existing" }), project);
  assert.equal(git(project, "branch", "--show-current"), "existing");
  assert.equal(await select_branch(project, { action: "create", name: "fix/ui" }), project);
  assert.equal(git(project, "branch", "--show-current"), "fix/ui");
  assert.equal(git(project, "status", "--short"), "?? dirty");
  await assert.rejects(select_branch(project, { action: "create", name: "../bad" }));
  await assert.rejects(
    select_branch(project, { action: "create", name: "existing" }),
    /already exists/
  );
  assert.equal((await worktrees(project)).length, 1);
});

test("explicit worktrees start at the active checkout's HEAD and can be revisited by branch", async (t) => {
  const { project } = repositories(t);
  writeFileSync(join(project, "dirty"), "draft");
  const tree = await select_branch(project, { action: "worktree", name: "fix/ui" });
  assert.equal(git(project, "branch", "--show-current"), "main");
  assert.equal(git(tree, "branch", "--show-current"), "fix/ui");
  assert.equal(git(tree, "status", "--short"), "");
  git(
    tree,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-m",
    "work"
  );
  const next = await select_branch(tree, { action: "worktree" });
  const branch = git(next, "branch", "--show-current");
  assert.match(branch, /^hush\/wt-[a-z]+-[a-z]+$/);
  assert.equal(next, `${realpathSync(project)}-${branch.slice("hush/wt-".length)}`);
  assert.equal(git(next, "rev-parse", "HEAD"), git(tree, "rev-parse", "HEAD"));
  assert.equal(await select_branch(next, { action: "switch", branch: "main" }, project), project);
  assert.equal(await select_branch(project, { action: "switch", branch: "fix/ui" }), tree);
  assert.equal((await worktrees(project)).length, 3);
});

test("recreating worktrees after legacy cleanup keeps the primary directory name", async (t) => {
  const { project } = repositories(t);
  let selected = `${realpathSync(project)}-hush-wt-1234abcd`;
  git(project, "worktree", "add", "-b", "hush/wt-1234abcd", selected);
  for (let cycle = 0; cycle < 3; cycle++) {
    const branch = git(selected, "branch", "--show-current");
    selected = await select_branch(selected, { action: "remove_worktree", branch }, project);
    assert.equal(selected, project);
    assert.ok(!(await local_branches(project)).includes(branch));
    selected = await select_branch(selected, { action: "worktree" }, project);
    const next = git(selected, "branch", "--show-current");
    assert.equal(selected, `${realpathSync(project)}-${next.slice("hush/wt-".length)}`);
  }
});

test("only removes a clean linked checkout matching the active branch", async (t) => {
  const { project } = repositories(t);
  const tree = await select_branch(project, { action: "worktree" });
  const branch = git(tree, "branch", "--show-current");
  const choice = { action: "remove_worktree", branch };
  await assert.rejects(select_branch(project, { ...choice, branch: "main" }, tree));
  await assert.rejects(select_branch(tree, choice));
  await assert.rejects(select_branch(tree, { ...choice, branch: "other" }, project));
  writeFileSync(join(tree, "unfinished"), "work");
  await assert.rejects(select_branch(tree, choice, project));
  assert.ok(existsSync(join(tree, "unfinished")));
  rmSync(join(tree, "unfinished"));
  assert.equal(await select_branch(tree, choice, project), project);
  assert.equal(existsSync(tree), false);
  assert.ok(!(await local_branches(project)).includes(branch));
});

test("deleting an inactive worktree keeps the current checkout and checks the target", async (t) => {
  const { project } = repositories(t);
  const active = await select_branch(project, { action: "worktree" });
  const target = await select_branch(project, { action: "worktree" });
  const branch = git(target, "branch", "--show-current");
  const choice = { action: "remove_worktree", target, branch };
  await assert.rejects(select_branch(active, { ...choice, target: active }, project));
  writeFileSync(join(target, "unfinished"), "work");
  await assert.rejects(select_branch(active, choice, project));
  rmSync(join(target, "unfinished"));
  assert.equal(await select_branch(active, choice, project), active);
  assert.ok(existsSync(active));
  assert.equal(existsSync(target), false);
  assert.ok(!(await local_branches(project)).includes(branch));
});

test("deletes stale local branches but not remote or checked out branches", async (t) => {
  const { project } = repositories(t);
  const branch = "hush/12345678";
  git(project, "branch", branch);
  const choice = { action: "remove_branch", branch };
  const target = await select_branch(project, { action: "worktree", name: "manual" });
  await assert.rejects(select_branch(project, { ...choice, remote: "origin" }));
  await assert.rejects(select_branch(project, { ...choice, branch: "main" }));
  await assert.rejects(select_branch(project, { ...choice, branch: "manual" }));
  assert.equal(await select_branch(project, choice), project);
  assert.ok(!(await local_branches(project)).includes(branch));
  await select_branch(project, { action: "remove_worktree", target, branch: "manual" });
  assert.ok((await local_branches(project)).includes("manual"));
});

test("preserves unmerged commits during worktree cleanup and manual deletion", async (t) => {
  const { project } = repositories(t);
  const tree = await select_branch(project, { action: "worktree" });
  const branch = git(tree, "branch", "--show-current");
  git(
    tree,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-m",
    "work"
  );
  const commit = git(tree, "rev-parse", "HEAD");
  const warnings = [];
  const selected = await select_branch(
    tree,
    { action: "remove_worktree", branch },
    project,
    (message) => warnings.push(message)
  );
  assert.equal(selected, project);
  assert.equal(existsSync(tree), false);
  assert.equal(warnings.length, 1);
  await assert.rejects(select_branch(project, { action: "remove_branch", branch }));
  assert.equal(git(project, "rev-parse", branch), commit);
});

test("keeps the selected project subfolder across worktrees", async (t) => {
  const { project } = repositories(t);
  const folder = join(project, "my app");
  mkdirSync(folder);
  writeFileSync(join(folder, "tracked"), "hello");
  git(project, "add", ".");
  git(
    project,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "-m",
    "add app"
  );
  const tree = await select_branch(folder, { action: "worktree" });
  assert.deepEqual(await project_files(tree), ["tracked"]);
  assert.equal(await select_branch(tree, { action: "switch", branch: "main" }, folder), folder);
  git(project, "branch", "missing", "HEAD~1");
  await assert.rejects(select_branch(folder, { action: "switch", branch: "missing" }));
  assert.equal(git(folder, "branch", "--show-current"), "main");
  assert.equal((await worktrees(folder))[0].primary, true);
  assert.equal((await worktrees(tree)).find((item) => item.path === tree).primary, false);
  const branch = git(tree, "branch", "--show-current");
  assert.equal(await select_branch(tree, { action: "remove_worktree", branch }, folder), folder);
  assert.equal((await worktrees(folder)).length, 1);
});

test("file suggestions stay in the selected folder and exclude ignored and deleted files", async (t) => {
  const { project } = repositories(t);
  const folder = join(project, "src");
  mkdirSync(folder);
  writeFileSync(join(project, "outside"), "");
  writeFileSync(join(project, ".gitignore"), "*.log\n");
  writeFileSync(join(folder, "removed"), "");
  writeFileSync(join(folder, "tracked.js"), "");
  git(project, "add", ".");
  rmSync(join(folder, "removed"));
  writeFileSync(join(folder, "new file.js"), "");
  writeFileSync(join(folder, "ignored.log"), "");
  assert.deepEqual((await project_files(folder)).sort(), ["new file.js", "tracked.js"]);
});

test("plain folders include nested files but skip dependencies", async (t) => {
  const project = mkdtempSync(join(tmpdir(), "hush-files-"));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, "src"));
  mkdirSync(join(project, "node_modules"));
  writeFileSync(join(project, "src", "main.js"), "");
  writeFileSync(join(project, "node_modules", "dependency"), "");
  assert.deepEqual(await project_files(project), ["src/main.js"]);
});

test("project discovery skips only inaccessible or missing descendants", async (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hush-files-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "main.js"), "ok");
  const failures = new Map();
  for (const code of ["EACCES", "EPERM", "ENOENT"]) {
    const folder = join(root, code);
    mkdirSync(folder);
    failures.set(folder, code);
  }

  const original = fs.readdir;
  const mock = t.mock.method(fs, "readdir", async (folder, options) => {
    const code = failures.get(folder);
    if (code) throw Object.assign(new Error(`${code}: ${folder}`), { code });
    return original(folder, options);
  });
  syncBuiltinESMExports();
  t.after(() => {
    mock.mock.restore();
    syncBuiltinESMExports();
  });

  const warnings = [];
  assert.deepEqual(await project_files(root, (message) => warnings.push(message)), ["main.js"]);
  assert.equal(warnings.length, 3);
  const { snapshot } = await atlas_project(root);
  assert.deepEqual(snapshot.files, [["main.js", "ok"]]);
  assert.deepEqual(snapshot.errors.sort(), warnings.sort());

  failures.set(join(root, "EPERM"), "EIO");
  await assert.rejects(
    project_files(root, () => {}),
    { code: "EIO" }
  );
  await assert.rejects(atlas_project(root), { code: "EIO" });
  failures.set(root, "EACCES");
  await assert.rejects(project_files(root), { code: "EACCES" });
  await assert.rejects(atlas_project(root), { code: "EACCES" });
});

test("busy checkouts allow worktree navigation but not replacement or removal", async (t) => {
  const original = repositories(t).project;
  const project = realpathSync(original);
  const runs = new Map([["first", { project: original }]]);
  const select = (path, choice) => select_branch(path, choice, project, undefined, runs);
  git(project, "branch", "other");
  await assert.rejects(select(project, { action: "switch", branch: "other" }), /in use/);
  await assert.rejects(select(project, { action: "create", name: "new" }), /in use/);
  const linked = await select(project, { action: "worktree", name: "linked" });
  runs.set("second", { project: linked });
  assert.equal(await select(linked, { action: "switch", branch: "main" }), project);
  assert.equal(await select(project, { action: "switch", branch: "linked" }), linked);
  const remove = { action: "remove_worktree", target: linked, branch: "linked" };
  await assert.rejects(select(project, remove), /in use/);
  runs.delete("second");
  assert.equal(await select(project, remove), project);
});

function advance(cwd, message = "advance") {
  git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.org",
    "commit",
    "--allow-empty",
    "-m",
    message
  );
  return git(cwd, "rev-parse", "HEAD");
}

test("pull updates checked out and inactive branches without switching", async (t) => {
  const { origin, project } = repositories(t);
  git(project, "branch", "other", "origin/main");
  const before = git(project, "rev-parse", "HEAD");
  const latest = advance(origin);
  await select_branch(project, { action: "pull", branch: "other" });
  assert.equal(git(project, "rev-parse", "other"), latest);
  assert.equal(git(project, "rev-parse", "HEAD"), before);
  await select_branch(project, { action: "pull", branch: "main" });
  assert.equal(git(project, "rev-parse", "HEAD"), latest);
  assert.equal(git(project, "branch", "--show-current"), "main");
});

test("worktree pull uses the original base upstream after the primary switches", async (t) => {
  const { origin, project } = repositories(t);
  git(project, "switch", "-c", "base", "origin/main");
  const target = await select_branch(project, { action: "worktree" });
  const branch = git(target, "branch", "--show-current");
  git(project, "switch", "-c", "unrelated");
  const before = git(project, "rev-parse", "HEAD");
  const latest = advance(origin);
  const choice = { action: "pull", branch, target };
  const runs = new Map([[1, { project: target }]]);
  await assert.rejects(select_branch(project, choice, project, undefined, runs), /in use/);
  await assert.rejects(select_branch(project, { ...choice, target: project }), /changed/);
  assert.equal(git(target, "rev-parse", "HEAD"), before);
  assert.equal(await select_branch(project, choice), project);
  assert.equal(git(target, "rev-parse", "HEAD"), latest);
  assert.equal(git(project, "rev-parse", "HEAD"), before);
});

test("older managed worktrees without tracking pull from the primary branch", async (t) => {
  const { origin, project } = repositories(t);
  const target = await select_branch(project, { action: "worktree" });
  const branch = git(target, "branch", "--show-current");
  git(project, "config", "--unset", `branch.${branch}.hushBase`);
  const latest = advance(origin);
  assert.equal(await select_branch(target, { action: "pull", branch, target }, project), target);
  assert.equal(git(target, "rev-parse", "HEAD"), latest);
});

test("pull refuses to overwrite divergent commits", async (t) => {
  const { origin, project } = repositories(t);
  const local = advance(project, "local change");
  git(project, "branch", "other", "origin/main");
  git(project, "branch", "-f", "other", local);
  advance(origin);
  for (const branch of ["main", "other"]) {
    await assert.rejects(select_branch(project, { action: "pull", branch }));
    assert.equal(git(project, "rev-parse", branch), local);
  }
});
