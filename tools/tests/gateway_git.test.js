import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { local_branches, remote_branches, switch_branch } from "../../desktop/gateway_git.js";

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

test("switches to an unfetched branch and reuses only a matching local branch", async (t) => {
  const { project, origin } = repositories(t);
  git(project, "remote", "add", "second", origin);
  assert.equal(await switch_branch(project, "feature/new", "origin"), "feature/new");
  assert.equal(
    git(project, "rev-parse", "--symbolic-full-name", "@{u}"),
    "refs/remotes/origin/feature/new"
  );
  assert.equal(await switch_branch(project, "main"), "main");
  await assert.rejects(switch_branch(project, "feature/new", "second"), /already exists/);
  assert.equal(await switch_branch(project, "feature/new", "origin"), "feature/new");
});
