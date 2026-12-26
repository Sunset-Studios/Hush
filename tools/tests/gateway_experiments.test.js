import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { experiment } from "../../desktop/gateway_experiments.js";
import { select_branch } from "../../desktop/gateway_git.js";

const git = (cwd, ...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
const write = (dir, file, text) => writeFileSync(join(dir, file), text);
const read = (dir, file) => readFileSync(join(dir, file), "utf8");

async function setup(t) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hush-exp-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const source = join(root, "source");
  mkdirSync(source);
  git(source, "init", "-b", "main");
  git(source, "config", "user.name", "Test");
  git(source, "config", "user.email", "test@example.org");
  write(source, "file", "base");
  write(source, ".gitignore", "hidden\n");
  git(source, "add", ".");
  git(source, "commit", "-m", "Initial");
  const { selected: path } = await experiment(source, source, {
    action: "start",
    name: "Alternative",
  });
  const branch = git(path, "branch", "--show-current");
  const run = (action, review = {}, runs) =>
    experiment(path, source, { branch, ...review, action, against: review.from }, runs);
  return { source, path, run };
}

test("review preserves index, rollback saves partial staging and untracked bytes", async (t) => {
  const { source, path, run } = await setup(t);
  write(path, "file", "staged");
  git(path, "add", "file");
  write(path, "file", "edited");
  write(path, "hidden", "private");
  write(path, "binary", Buffer.from([0, 1, 2]));
  const first = await run("review");
  assert.match(first.diff, /edited/);
  assert.match(first.diff, /binary/);
  assert.doesNotMatch(first.diff, /private/);
  assert.equal(git(path, "show", ":file"), "staged");
  await run("restore", first);
  assert.equal(read(path, "file"), "base");
  assert.equal(read(path, "hidden"), "private");
  assert.ok(!existsSync(join(path, "binary")));
  const { points } = await run("review");
  assert.equal(git(path, "show", points[2].id + ":file"), "staged");
  const against = await run("review", { from: points[1].id });
  await run("restore", against);
  assert.deepEqual(readFileSync(join(path, "binary")), Buffer.from([0, 1, 2]));
  assert.equal(read(path, "file"), "edited");
  assert.equal(read(source, "file"), "base");
});

test("acceptance is one clean source commit and is reversible after reopening", async (t) => {
  const { source, path, run } = await setup(t);
  write(path, "file", "one");
  await run("checkpoint", await run("review"));
  write(path, "file", "two");
  write(path, "new", "new");
  assert.equal((await run("accept", await run("review"))).selected, source);
  assert.equal(read(source, "file"), "two");
  assert.equal(git(source, "rev-list", "--count", "HEAD"), "2");
  const accepted = await run("review");
  assert.equal(accepted.accepted, git(source, "rev-parse", "HEAD"));
  await run("undo", accepted);
  assert.equal(read(source, "file"), "base");
  assert.ok(!existsSync(join(source, "new")));
  assert.equal(read(path, "file"), "two");
  assert.equal(git(source, "status", "--porcelain"), "");
  await assert.rejects(run("undo", accepted), /Source changed/);
});

test("stale, busy, dirty and divergent checkouts fail closed", async (t) => {
  const { source, path, run } = await setup(t);
  await assert.rejects(
    select_branch(path, { action: "create", name: "other" }, source),
    /Leave the experiment/
  );
  const old = await run("review");
  write(path, "file", "edit");
  await assert.rejects(run("restore", old), /changed since review/);
  await assert.rejects(run("review", { from: "HEAD" }), /Unknown checkpoint/);
  const current = await run("review");
  for (const project of [source, path])
    await assert.rejects(run("accept", current, new Map([[1, { project }]])), /in use/);
  write(source, "file", "user");
  await assert.rejects(run("accept", current), /local changes/);
  git(source, "commit", "-am", "Moved");
  await assert.rejects(run("accept", current), /Source changed/);
  assert.equal(read(source, "file"), "user");
  assert.equal(read(path, "file"), "edit");
});

test("accept cannot overwrite an ignored source file", async (t) => {
  const { path, source, run } = await setup(t);
  write(source, "hidden", "private");
  write(path, "hidden", "public");
  git(path, "add", "-f", "hidden");
  await assert.rejects(run("accept", await run("review")));
  assert.equal(read(source, "hidden"), "private");
});

test("experiments branch from committed state and peer comparisons are read-only", async (t) => {
  const { source, path, run } = await setup(t);
  write(source, "file", "local only");
  const { selected: other } = await experiment(source, source, { action: "start", name: "Peer" });
  assert.equal(read(other, "file"), "base");
  const peer = git(other, "branch", "--show-current");
  write(other, "file", "alternative");
  write(path, "file", "current");
  const comparison = await run("review", { from: peer });
  assert.match(comparison.diff, /-alternative/);
  assert.match(comparison.diff, /\+current/);
  await assert.rejects(run("restore", comparison), /Unknown checkpoint/);
  assert.equal(read(source, "file"), "local only");
  assert.equal(git(other, "diff", "--cached"), "");
});

test("closing a clean experiment retains checkpoints as an ordinary branch", async (t) => {
  const { source, path, run } = await setup(t);
  const branch = git(path, "branch", "--show-current");
  write(path, "file", "keep me");
  const close = () =>
    select_branch(path, { action: "remove_worktree", target: path, branch }, source);
  await assert.rejects(close());
  await run("checkpoint", await run("review"));
  assert.equal(await close(), source);
  assert.equal(git(source, "show", `${branch}:file`), "keep me");
  assert.equal(await select_branch(source, { action: "switch", branch }), source);
  assert.equal(await select_branch(source, { action: "switch", branch: "main" }), source);
});
