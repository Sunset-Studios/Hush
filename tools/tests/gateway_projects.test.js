import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { prune_projects } from "../../desktop/gateway_projects.js";

test("pruning removes missing and replaced folders, preserving order and Home", async (t) => {
  const home = await mkdtemp(path.join(os.tmpdir(), "hush-projects-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const folder = path.join(home, "project");
  const selected = path.join(home, "checkout");
  await mkdir(folder);
  await mkdir(selected);
  const entries = [{ folder, selected }, { folder: home }];
  assert.equal(await prune_projects(entries, home), entries);
  await rm(selected, { recursive: true });
  assert.deepEqual(await prune_projects(entries, home), [{ folder }, { folder: home }]);
  const other = path.join(home, "other");
  await mkdir(other);
  await writeFile(selected, "replaced");
  assert.deepEqual(
    await prune_projects(
      [{ folder: selected }, { folder }, { folder: other }, { folder: home }],
      home
    ),
    [{ folder: home }, { folder }, { folder: other }]
  );
  assert.deepEqual(
    await prune_projects(
      [{ folder }, { folder: path.join(selected, "sub") }, { folder: home }],
      home
    ),
    [{ folder }, { folder: home }]
  );
});
