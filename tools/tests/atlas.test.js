import { AtlasLayout, header_height, footer_height, widest_line } from "../../app/atlas_layout.js";
import { atlas_search, result_at, reveal_result } from "../../app/atlas_search.js";
import { execFileSync } from "node:child_process";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile, readFile, symlink } from "node:fs/promises";
import { join } from "node:path";
import { atlas_terminals } from "../../desktop/gateway_terminal.js";
import { atlas_project } from "../../desktop/gateway_atlas.js";
import {
  atlas_ease,
  wire_visibility,
  toolbar_hit,
  layout_toolbar,
  layout_editor_header,
  panel_width,
  resize_panel,
  tree_layout,
  zoom_offset,
  overview_offset,
  graph_box_at,
  overview_box_at,
} from "../../app/atlas_graph.js";
import {
  file_callers,
  visible_neighbors,
  filesystem_tree,
  index_sources,
  revision_graph,
  function_at_line,
} from "../../app/atlas_index.js";

test("Atlas resolves relative module, system and call edges with line numbers", () => {
  const { groups, functions } = index_sources([
    [
      "app/start.ts",
      `import { render } from '../engine/paint';\nexport const start = (input: number) => {\n render(input);\n};`,
    ],
    ["engine/paint.ts", "export function render(value: number) {}"],
    ["engine/main.rs", "fn main() {}"],
  ]);
  const app = groups.find((g) => g.name === "app");
  assert.equal(app.links[0].to.name, "engine");
  const fn = functions.find((f) => f.name === "start");
  assert.equal(fn.line, 2);
  assert.equal(fn.links[0].line, 3);
  assert.equal(fn.links[0].to.name, "render");
  assert.ok(fn.variables.includes("input"));
  assert.ok(functions.some((fn) => fn.name === "main.rs"));
});

test("Atlas keeps nested calls separate and skips ambiguous targets", () => {
  const { functions } = index_sources([
    [
      "a.js",
      "class A {run() { function nested(){ render() } nested(); }} class B {run() {}} function render(){this.run()}",
    ],
  ]);
  const [run, nested] = functions.filter((fn) => fn.kind === "function");
  assert.equal(run.links[0].to.name, "nested");
  assert.equal(nested.links[0].to.name, "render");
  assert.equal(functions.at(-1).links.length, 0);
});

test("Atlas follows possible external method targets across assignments and callbacks", () => {
  const index = index_sources([
    [
      "renderer.js",
      `import { RTGI } from './rtgi';
import { DDGI } from './ddgi';
import { Bloom } from './bloom';
class Renderer {
  draw() {
    profile(label, () => this.gi.add_passes());
    const bloom = new Bloom();
    bloom.add_passes();
  }
  setup(ray) {
    if (ray) this.gi = new RTGI();
    else this.gi = new DDGI();
  }
}
class Other { gi = new Bloom(); draw() { this.gi.add_passes(); } }`,
    ],
    ["rtgi.js", "export class RTGI { add_passes() {} }"],
    ["ddgi.js", "export class DDGI { add_passes() {} }"],
    ["bloom.js", "export class Bloom { add_passes() {} }"],
  ]);
  const [renderer, rtgi] = index.files;
  const [draw, , other] = renderer.functions.filter((fn) => fn.method);
  assert.equal(draw.name, "draw");
  assert.deepEqual(
    draw.links.map(({ to, line }) => [to.owner || to.name, line]),
    [
      ["RTGI", 6],
      ["DDGI", 6],
      ["Bloom", 7],
      ["Bloom", 8],
    ]
  );
  assert.deepEqual(
    other.links.map(({ to }) => to.owner),
    ["Bloom"]
  );
  for (const { file, callers } of [
    { file: rtgi, callers: file_callers(rtgi, index.functions) },
    revision_graph(index, rtgi.path, rtgi.text),
  ])
    assert.deepEqual([...callers.get(file.functions.find((fn) => fn.method))], [[draw, 6]]);
});

test("Atlas connects class and object uses to definitions in code and revisions", () => {
  const index = index_sources([
    [
      "types.js",
      `export default class RTGI {}
export const Modes = Object.freeze({ full: 1 });
export const settings = { mode: Modes.full };`,
    ],
    [
      "app.js",
      `import GI, { Modes as Options, settings } from './types';
class Custom extends GI {}
function setup() {
  const gi = new GI();
  if (gi instanceof GI) use(settings, Options.full);
}
function shadow(settings) { return settings.mode; }
function ignore() { return { Options: 'GI' }; }`,
    ],
  ]);
  const [types, app] = index.files;
  const [custom, setup] = app.functions;
  for (const { file, callers } of [
    { file: types, callers: file_callers(types, index.functions) },
    revision_graph(index, types.path, types.text),
  ]) {
    const [gi, modes, settings] = file.functions;
    assert.equal(gi.kind, "class");
    assert.equal(modes.kind, "object");
    assert.deepEqual(
      [...callers.get(gi)],
      [
        [custom, 2],
        [setup, 4],
      ]
    );
    assert.deepEqual(
      [...callers.get(modes)],
      [
        [settings, 3],
        [setup, 5],
      ]
    );
    assert.deepEqual([...callers.get(settings)], [[setup, 5]]);
    const { incoming } = visible_neighbors(file, callers, new Set([1]));
    assert.equal(incoming.get(setup).line, 4);
  }
  const { outgoing } = visible_neighbors(app, new Map(), new Set([4, 5]));
  assert.deepEqual([...outgoing.get(types.functions[0]).anchors], [4, 5]);
  assert.equal(outgoing.size, 3);
});

test("Atlas zoom keeps the graph point under the pointer and reverses cleanly", () => {
  const offset = zoom_offset(-100, 300, 0.5, 2);
  assert.equal((300 - offset) / 2, (300 + 100) / 0.5);
  assert.equal(zoom_offset(offset, 300, 2, 0.5), -100);
});

test("Atlas overview scales drags to graph bounds and limits overshoot", () => {
  assert.equal(overview_offset(-100, 10, 200, 4000, 800), -300);
  assert.equal(overview_offset(-100, -10, 200, 4000, 800), 100);
  assert.equal(overview_offset(-100, 300, 200, 4000, 800), -3600);
  assert.equal(overview_offset(-100, -300, 200, 4000, 800), 400);
});

test("Atlas tree keeps nested branches distinct and hides collapsed descendants", () => {
  const { files } = index_sources([
    ["main.js", ""],
    ["src/a/index.js", ""],
    ["src/b/index.js", ""],
  ]);
  const { root, directories } = filesystem_tree(files, "checkout");
  const expanded = new Set(["", "src", "src/a"]);
  const visible = tree_layout(root, expanded);
  assert.equal(files[1].parent, directories.get("src/a"));
  assert.ok(visible.get(files[1]).x > visible.get(files[1].parent).x);
  assert.ok(visible.get(files[0]).y > visible.get(directories.get("src/b")).y);
  assert.ok(!visible.has(files[2]));
  expanded.delete("src");
  assert.deepEqual(
    [...tree_layout(root, expanded).keys()],
    [root, directories.get("src"), files[0]]
  );
});

test("Atlas bounds panel resizes and reflows later files without resizing them", () => {
  const { files } = index_sources([
    ["a.js", ""],
    ["b.js", ""],
  ]);
  const { root } = filesystem_tree(files, "checkout");
  const state = {};
  const opened = new Map([
    ["a.js", state],
    ["b.js", {}],
  ]);
  function panels() {
    const layout = tree_layout(root, new Set([""]), opened);
    return files.map((file) => layout.get(file).panel);
  }
  const [first, second] = panels();
  assert.deepEqual([first.w, first.h], [1240, 600]);
  for (const [width, height, w, h] of [
    [0, 0, 800, 360],
    [1500, 800, 1500, 800],
    [3000, 2000, 2160, 1440],
  ]) {
    assert.ok(resize_panel(state, width, height));
    const [a, b] = panels();
    assert.deepEqual(a, { ...first, w, h });
    assert.deepEqual(b, { ...second, y: second.y + h - first.h });
  }
});

test("Atlas reserves independent inline panels without making them filesystem click targets", () => {
  const { files } = index_sources([
    ["src/a.js", ""],
    ["src/b.js", ""],
    ["c.js", ""],
  ]);
  const { root } = filesystem_tree(files, "checkout");
  const expanded = new Set(["", "src"]);
  const opened = new Map([
    ["src/a.js", {}],
    ["src/b.js", {}],
  ]);
  const layout = tree_layout(root, expanded, opened);
  const [a, b, c] = files.map((file) => layout.get(file));
  assert.equal(a.panel.x, a.x);
  assert.ok(a.panel.y >= a.y + a.h);
  assert.ok(a.panel.y + a.panel.h < b.y);
  assert.ok(b.panel.y + b.panel.h < c.y);
  assert.equal(c.panel, undefined);
  const boxes = [...layout.values()];
  assert.equal(graph_box_at(boxes, a.x, a.panel.y + 10), null);
  assert.equal(graph_box_at(boxes, b.x, b.y), b);
  opened.delete("src/a.js");
  const compact = tree_layout(root, expanded, opened);
  assert.equal(compact.get(files[1]).y, 56);
  assert.ok(compact.get(files[1]).panel);
  expanded.delete("src");
  assert.equal(tree_layout(root, expanded, opened).get(files[2]).y, 56);
});

test("Atlas canvas picks only cards on the requested row and depth", () => {
  const { files } = index_sources([
    ["src/a.js", ""],
    ["src/b.js", ""],
  ]);
  const { root } = filesystem_tree(files, "checkout");
  const layout = tree_layout(root, new Set(["", "src"]));
  const boxes = Array.from(layout.values());
  assert.equal(graph_box_at(boxes, 0, 0), layout.get(root));
  assert.equal(graph_box_at(boxes, 550, 0), layout.get(files[0]));
  assert.equal(graph_box_at(boxes, 550, 56), layout.get(files[1]));
  assert.equal(graph_box_at(boxes, 218, 0), null);
  assert.equal(graph_box_at(boxes, 550, 42), null);
  assert.equal(graph_box_at(boxes, 550, 120), null);
});

test("Atlas overview picks the topmost overlapping dot in dense trees", () => {
  const boxes = [0, 0.25, 0.5].map((y) => ({ dot: { x: 2, y, w: 8, h: 1 } }));
  assert.equal(overview_box_at(boxes, 3, 0.2), boxes[0]);
  assert.equal(overview_box_at(boxes, 3, 0.5), boxes[2]);
  assert.equal(overview_box_at(boxes, 3, 1.5), null);
  assert.equal(overview_box_at(boxes, 1, 0.5), null);
});

test("Atlas indexes direct dependents across folders without repeating importers", () => {
  const {
    files: [entry, shared, leaf],
  } = index_sources([
    ["main.js", "import './lib/shared'; import './lib/shared.js'"],
    ["lib/shared.js", "import '../leaf.js'"],
    ["leaf.js", ""],
  ]);
  assert.deepEqual([...shared.dependents], [entry]);
  assert.deepEqual([...leaf.dependents], [shared]);
  assert.equal(shared.links[0].to, leaf);
});

async function fixture(t) {
  const dir = await mkdtemp("atlas-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("Atlas restores deleted subtrees, sources and empty directories in transaction order", async (t) => {
  const dir = await fixture(t);
  await mkdir(join(dir, "src/empty"), { recursive: true });
  await writeFile(join(dir, "src/a.js"), "const a = 1;");
  await writeFile(join(dir, "src/b.bin"), Buffer.from([0, 255]));
  await writeFile(join(dir, "src.js"), "");
  const project = await atlas_project(dir);
  const confirm = () => true;
  t.after(() => project.dispose((path) => rm(path, { recursive: true })));
  assert.equal(await project.reveal("src"), join(process.cwd(), dir, "src"));
  assert.equal(await project.transact("delete", "src/a.js", confirm), true);
  assert.equal(await project.transact("delete", "src", confirm), true);
  assert.deepEqual(project.snapshot.paths, ["src.js"]);
  assert.deepEqual(project.snapshot.directories, [""]);
  assert.deepEqual(project.snapshot.files, [["src.js", ""]]);
  await assert.rejects(readFile(join(dir, "src/b.bin")), { code: "ENOENT" });
  assert.equal(await project.transact("undo"), true);
  assert.deepEqual(await readFile(join(dir, "src/b.bin")), Buffer.from([0, 255]));
  assert.ok(project.snapshot.directories.includes("src/empty"));
  assert.equal(project.item("src/a.js").exists, false);
  assert.equal(await project.transact("undo"), true);
  assert.equal(new Map(project.snapshot.files).get("src/a.js"), "const a = 1;");
  assert.equal(await project.transact("redo", undefined, () => false), false);
  assert.equal(await project.transact("redo", undefined, confirm), true);
  assert.equal(project.item("src").redo, "Delete src");
  assert.equal(await project.transact("delete", "src.js", confirm), true);
  assert.equal(await project.transact("redo", undefined, confirm), false);
});

test("Atlas rejects unsafe deletions, stale confirmations and undo collisions without losing history", async (t) => {
  const dir = await fixture(t);
  const file = join(dir, "a.txt");
  await writeFile(file, "original");
  await mkdir(join(dir, ".git"));
  const project = await atlas_project(dir);
  const confirm = () => true;
  t.after(() => project.dispose((path) => rm(path, { recursive: true })));
  for (const name of ["", "../a.txt", ".git", "missing"]) {
    await assert.rejects(project.transact("delete", name, confirm));
  }
  await assert.rejects(project.reveal("../a.txt"));
  await assert.rejects(
    project.transact("delete", "a.txt", async () => {
      await writeFile(file, "latest");
      return true;
    }),
    /changed/
  );
  assert.equal(await project.transact("undo"), false);
  await project.transact("delete", "a.txt", confirm);
  await writeFile(file, "replacement");
  await assert.rejects(project.transact("undo"), /occupied/);
  assert.equal(await readFile(file, "utf8"), "replacement");
  await rm(file);
  assert.equal(await project.transact("undo"), true);
  assert.equal(await readFile(file, "utf8"), "latest");
  await writeFile(file, "changed again");
  await assert.rejects(project.transact("redo", undefined, confirm), /changed/);
});

test("Atlas rejects replaced parents and moves symlinks without following them", async (t) => {
  const dir = await fixture(t);
  await mkdir(join(dir, "folder"));
  await writeFile(join(dir, "folder/file"), "first");
  await mkdir(join(dir, "other"));
  await writeFile(join(dir, "other/file"), "second");
  await symlink("other/file", join(dir, "link"));
  const project = await atlas_project(dir);
  await rm(join(dir, "folder"), { recursive: true });
  await symlink("other", join(dir, "folder"), "dir");
  await assert.rejects(
    project.transact("delete", "folder/file", () => true),
    /Unsafe/
  );
  await project.transact("delete", "link", () => true);
  assert.equal(await readFile(join(dir, "other/file"), "utf8"), "second");
  let trashed = 0;
  await project.dispose(async (path) => {
    trashed++;
    await rm(path, { recursive: true });
  });
  assert.equal(trashed, 1);
});

test("Atlas restricts edits to regular files and rejects stale contents", async (t) => {
  const dir = await fixture(t);
  const file = join(dir, "main.js");
  await writeFile(file, "long original");
  await symlink("main.js", join(dir, "alias.js"));
  const project = await atlas_project(dir);
  assert.equal(project.snapshot.files.length, 1);
  await assert.rejects(project.save("alias.js", ""));
  await assert.rejects(project.save("../other.js", ""));
  await project.save("main.js", "short");
  assert.equal(await readFile(file, "utf8"), "short");
  assert.equal(project.snapshot.files[0][1], "short");
  await writeFile(file, "external");
  await assert.rejects(project.save("main.js", "stale"), /changed on disk/);
  assert.equal(await readFile(file, "utf8"), "external");
});

test("Atlas keeps a source editable after it grows past the index limit", async (t) => {
  const dir = await fixture(t);
  await writeFile(join(dir, "main.js"), "small");
  const project = await atlas_project(dir);
  const text = "x".repeat(512 * 1024 + 1);
  await project.save("main.js", text);
  assert.equal(project.snapshot.files.length, 0);
  assert.equal((await project.open("main.js")).text, text);
  await project.save("main.js", "small again");
  assert.equal(await readFile(join(dir, "main.js"), "utf8"), "small again");
});

test("Atlas inventory includes hidden, ignored, non-code and oversized files independently of indexing", async (t) => {
  const dir = await fixture(t);
  await mkdir(join(dir, "empty"));
  await mkdir(join(dir, "node_modules"));
  await writeFile(join(dir, "node_modules/a.js"), "a");
  await writeFile(join(dir, ".hidden"), "text");
  await writeFile(join(dir, "main.js"), "import './data.bin'");
  await writeFile(join(dir, "data.bin"), Buffer.from([0, 255]));
  await writeFile(join(dir, "large.js"), "x".repeat(600000));
  await symlink("../outside", join(dir, "link"));
  const project = await atlas_project(dir);
  const { files, paths, directories } = project.snapshot;
  assert.deepEqual(paths.sort(), [
    ".hidden",
    "data.bin",
    "large.js",
    "link",
    "main.js",
    "node_modules/a.js",
  ]);
  const index = index_sources(files, paths);
  assert.equal(index.files.length, paths.length);
  assert.equal(index.files[0].links[0].to.path, "data.bin");
  assert.ok(index.files[0].links[0].to.preview);
  const tree = filesystem_tree(index.files, "checkout", directories);
  assert.deepEqual(tree.directories.get("empty").children, []);
  assert.equal((await project.preview(".hidden")).bytes.toString(), "text");
  assert.deepEqual([...(await project.preview("data.bin")).bytes], [0, 255]);
  assert.equal((await project.preview("large.js")).bytes.length, 65536);
  assert.equal((await project.preview("large.js", 599999)).bytes.length, 1);
  assert.equal((await project.preview("link")).link, "../outside");
  await assert.rejects(project.preview("../outside"));
  await assert.rejects(project.preview("data.bin", -1));
  await assert.rejects(project.save(".hidden", "unopened"));
  await assert.rejects(project.open("../outside"));
  assert.equal((await project.open("link")).link, "../outside");
  await assert.rejects(project.save("link", "no"));
  assert.equal((await project.open(".hidden")).text, "text");
  await project.save(".hidden", "edited");
  await project.save(".hidden", "again");
  assert.equal(await readFile(join(dir, ".hidden"), "utf8"), "again");
  await writeFile(join(dir, ".hidden"), "external");
  await assert.rejects(project.save(".hidden", "stale"), /changed on disk/);
  const large = await project.open("large.js");
  assert.equal(large.text.length, 600000);
  await project.save("large.js", large.text + "!");
  assert.equal(await readFile(join(dir, "large.js"), "utf8"), large.text + "!");
  assert.deepEqual(project.snapshot.files, files);
});

test("Atlas checks the entire file for UTF-8 text regardless of name", async (t) => {
  const dir = await fixture(t);
  const text = "\ufeff" + "x".repeat(65532) + "\u20ac\r\n";
  await writeFile(join(dir, "notes.bin"), text);
  await writeFile(join(dir, "empty"), "");
  await writeFile(join(dir, "image.svg"), "<svg/>");
  await writeFile(join(dir, "invalid.txt"), Buffer.from([255]));
  await writeFile(join(dir, "nul.txt"), text + "\0");
  const project = await atlas_project(dir);
  assert.equal((await project.open("notes.bin")).text, text);
  assert.equal((await project.open("image.svg")).text, "<svg/>");
  assert.equal((await project.open("empty")).text, "");
  await assert.rejects(project.save("empty", "\0"));
  await project.save("empty", "new text");
  for (const file of ["nul.txt", "invalid.txt"]) {
    const result = await project.open(file);
    assert.equal(result.text, undefined);
    assert.ok(result.bytes.length);
    await assert.rejects(project.save(file, "no"));
  }
});

test("Atlas indexes nested functions in source order", () => {
  const { functions } = index_sources([
    [
      "main.js",
      `import {other} from './other.js';
function first(){other();}
class Example {
  method() {function inner(){} }
}


function last(){}`,
    ],
    ["other.js", "export function other(){}"],
    ["caller.js", "import { first } from './main.js'; function caller(){first()}"],
  ]);
  const [, example, method, inner] = functions;
  assert.equal(example.kind, "class");
  assert.deepEqual(
    functions.slice(0, 5).map((fn) => fn.name),
    ["first", "Example", "method", "inner", "last"]
  );
  assert.equal(method.owner, "Example");
  assert.equal(inner.owner, "method");
});

test("Atlas scopes Git changes to the checkout and separates staged, working and untracked diffs", async (t) => {
  const dir = await fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  await mkdir(join(dir, "pkg/sub"), { recursive: true });
  await writeFile(join(dir, "pkg/sub/[file].js"), "original\n");
  await writeFile(join(dir, "pkg/lost.txt"), "removed\n");
  git("add", ".");
  await writeFile(join(dir, "pkg/sub/[file].js"), "modified\n");
  await rm(join(dir, "pkg/lost.txt"));
  await writeFile(join(dir, "pkg/sub/new file"), "new\n");
  await writeFile(join(dir, "other"), "outside");
  const project = await atlas_project(join(dir, "pkg"));
  const changes = await project.changes();
  assert.equal(changes.length, 3);
  assert.equal(changes.find((f) => f.path === "lost.txt").status, "Deleted");
  assert.equal(changes.find((f) => f.path === "sub/new file").status, "Added");
  const diff = await project.diff("sub/[file].js");
  assert.equal(diff.original, "");
  assert.equal(diff.staged, "original\n");
  assert.equal(diff.working, "modified\n");
  assert.equal((await project.diff("lost.txt")).staged, "removed\n");
  const added = await project.diff("sub/new file");
  assert.equal(added.working, "new\n");
  await project.save("sub/new file", "edited");
  assert.equal((await project.diff("sub/new file")).working, "edited");
  await assert.rejects(project.diff("../other"));
});

test("Atlas reverts only the reviewed file and refreshes the source index", async (t) => {
  const dir = await fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  await mkdir(join(dir, "pkg"));
  const file = join(dir, "pkg/[x].js");
  await writeFile(file, "before\n\n");
  await writeFile(join(dir, "pkg/x.js"), "other");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "start");
  await writeFile(file, "staged\n");
  git("add", ".");
  await writeFile(file, "working\n");
  await rm(join(dir, "pkg/x.js"));
  const project = await atlas_project(join(dir, "pkg"));
  const diff = await project.diff("[x].js");
  assert.equal(diff.original, "before\n\n");
  assert.equal(diff.staged, "staged\n");
  assert.equal(diff.working, "working\n");
  assert.equal(await project.revert("[x].js", diff.version, () => false), false);
  assert.equal(await readFile(file, "utf8"), "working\n");
  await project.revert("[x].js", diff.version, () => true);
  assert.equal(await readFile(file, "utf8"), "before\n\n");
  assert.deepEqual(await project.changes(), [{ path: "x.js", status: "Deleted" }]);
  const deleted = await project.diff("x.js");
  assert.equal(deleted.original, "other");
  await project.revert("x.js", deleted.version, () => true);
  assert.equal(new Map(project.snapshot.files).get("x.js"), "other");
  assert.deepEqual(await project.changes(), []);
});

test("Atlas reverts the whole experiment within the open checkout after one confirmation", async (t) => {
  const dir = await fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  const root = join(dir, "pkg");
  await mkdir(join(root, "src"), { recursive: true });
  await writeFile(join(root, "src/main.js"), "original");
  await writeFile(join(root, "[x].js"), "before");
  await writeFile(join(dir, ".gitignore"), "ignored\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=test@example.org", "commit", "-qm", "start");
  await rm(join(root, "src"), { recursive: true });
  await writeFile(join(root, "[x].js"), "staged");
  await writeFile(join(root, "added.js"), "new");
  git("add", ".");
  await writeFile(join(root, "[x].js"), "working");
  await writeFile(join(root, "new.bin"), Buffer.from([0, 255]));
  await writeFile(join(root, "ignored"), "keep");
  await writeFile(join(dir, "outside"), "keep");
  const project = await atlas_project(root);
  const files = (await project.changes()).map((change) => change.path);
  assert.equal(files.length, 4);
  assert.equal(await project.revert_experiment(files, () => false), false);
  assert.equal(await readFile(join(root, "[x].js"), "utf8"), "working");
  let confirmations = 0;
  await project.revert_experiment(files, (count) => {
    confirmations++;
    return count === 4;
  });
  assert.equal(confirmations, 1);
  assert.deepEqual(await project.changes(), []);
  const { files: sources, directories, paths } = project.snapshot;
  assert.equal(new Map(sources).get("[x].js"), "before");
  assert.equal(new Map(sources).get("src/main.js"), "original");
  assert.ok(directories.includes("src"));
  assert.ok(!paths.includes("new.bin") && !paths.includes("added.js"));
  assert.equal(await readFile(join(root, "ignored"), "utf8"), "keep");
  assert.equal(await readFile(join(dir, "outside"), "utf8"), "keep");
});

test("Atlas rejects stale experiments before reverting any files", async (t) => {
  const dir = await fixture(t);
  execFileSync("git", ["init", "-q"], { cwd: dir });
  await writeFile(join(dir, "first"), "keep");
  await writeFile(join(dir, "second"), "new");
  const project = await atlas_project(dir);
  await assert.rejects(
    project.revert_experiment(["first"], () => true),
    /stale/
  );
  await assert.rejects(
    project.revert_experiment(["first", "second"], async () => {
      await writeFile(join(dir, "second"), "external edit");
      return true;
    }),
    /changed during confirmation/
  );
  assert.equal(await readFile(join(dir, "first"), "utf8"), "keep");
  assert.equal(await readFile(join(dir, "second"), "utf8"), "external edit");
});

test("Atlas refuses stale reverts and confirms deletion of new files", async (t) => {
  const dir = await fixture(t);
  const git = (...args) => execFileSync("git", args, { cwd: dir });
  git("init", "-q");
  await writeFile(join(dir, "added.js"), "staged");
  git("add", ".");
  await writeFile(join(dir, "new"), "untracked");
  const project = await atlas_project(dir);
  const diff = await project.diff("new");
  await assert.rejects(
    project.revert("new", diff.version, async () => {
      await writeFile(join(dir, "new"), "external changes");
      return true;
    }),
    /changed during confirmation/
  );
  assert.equal(await readFile(join(dir, "new"), "utf8"), "external changes");
  for (const file of ["new", "added.js"]) {
    const { version } = await project.diff(file);
    await project.revert(file, version, (added) => added);
    assert.ok(!project.snapshot.paths.includes(file));
  }
  assert.deepEqual(await project.changes(), []);
});

test("Atlas resolves diff callers and callees against a revision without changing the checkout graph", () => {
  const index = index_sources([
    ["main.ts", "import { run } from './task';\nfunction start(){ run(); }"],
    ["task.ts", "export function run() {}"],
    ["lib.ts", "export function print() {}"],
  ]);
  const [start, original, print] = index.functions;
  const { file, callers } = revision_graph(
    index,
    "task.ts",
    `import { print } from './lib';
export function run(){
  function inner(){ print(); }
  inner();
}`
  );
  const run = function_at_line(file, 2);
  const inner = function_at_line(file, 3);
  assert.equal(function_at_line(file, 1), run);
  assert.equal(function_at_line(file, 4), run);
  assert.equal(callers.get(run).get(start), 2);
  assert.equal(callers.get(inner).get(run), 4);
  assert.equal(inner.links[0].to, print);
  assert.equal(start.links[0].to, original);
  assert.deepEqual(original.links, []);
});

test("Atlas resolves callers of deleted files missing from the working tree", () => {
  const index = index_sources([["main.js", "import { run } from './missing'; run();"]]);
  const { file, callers } = revision_graph(index, "missing.js", "export function run() {}");
  assert.equal(callers.get(file.functions[0]).get(index.functions[0]), 1);
  assert.deepEqual(index.functions[0].links, []);
});

test("Atlas follows visible call sites across functions and folds in code and revisions", () => {
  const source = `function first() {
  show();
  hide();
  show();
}
function second() { hide(); }
function show() {}
function hide() {}`;
  const index = index_sources([
    ["task.js", source],
    [
      "app.js",
      `import { first, second } from './task';
function start() { first(); second(); }
function again() { second(); }`,
    ],
  ]);
  const [file] = index.files;
  const [, , , , start, again] = index.functions;
  for (const graph of [
    { file, callers: file_callers(file, index.functions) },
    revision_graph(index, file.path, source),
  ]) {
    const [, , show, hide] = graph.file.functions;
    const visible = (...lines) => visible_neighbors(graph.file, graph.callers, new Set(lines));
    const folded = visible(2, 4);
    assert.deepEqual([...folded.incoming.keys()], [start]);
    assert.deepEqual([...folded.outgoing.keys()], [show]);
    assert.deepEqual([...folded.outgoing.get(show).anchors], [2, 4]);
    const both = visible(4, 5, 6);
    assert.deepEqual([...both.incoming.get(start).anchors], [4, 6]);
    assert.deepEqual([...both.incoming.keys()], [start, again]);
    assert.deepEqual([...both.outgoing.keys()], [show, hide]);
    assert.deepEqual([...visible(6).outgoing.keys()], [hide]);
    assert.equal(visible().incoming.size, 0);
    assert.equal(visible().outgoing.size, 0);
  }
});

test(
  "Atlas terminals isolate shell output and apply resizes in the checkout",
  {
    skip: process.platform === "win32",
    timeout: 10000,
  },
  async (t) => {
    const cwd = join(process.cwd(), "tools");
    const output = new Map();
    const exits = new Map();
    const terminals = atlas_terminals(cwd, ({ id, data, exitCode }) => {
      if (data === undefined) return exits.get(id)(exitCode);
      output.set(id, (output.get(id) || "") + data);
      terminals.request({ action: "ack", id, data: data.length });
    });
    t.after(terminals.dispose);
    const previous = process.env.SHELL;
    process.env.SHELL = "/bin/sh";
    try {
      for (const id of [1, 2]) terminals.request({ action: "open", id, cols: 80, rows: 24 });
    } finally {
      if (previous === undefined) delete process.env.SHELL;
      else process.env.SHELL = previous;
    }
    assert.throws(
      () => terminals.request({ action: "resize", id: 1, cols: 0, rows: 20 }),
      /dimensions/
    );
    terminals.request({ action: "resize", id: 1, cols: 96, rows: 32 });
    const codes = await Promise.all(
      [1, 2].map(
        (id) =>
          new Promise((resolve) => {
            exits.set(id, resolve);
            terminals.request({ action: "write", id, data: `pwd; stty size; exit ${id}\r` });
          })
      )
    );
    assert.deepEqual(codes, [1, 2]);
    assert.ok(output.get(1).includes(cwd));
    assert.match(output.get(1), /32 96/);
    assert.match(output.get(2), /24 80/);
    assert.doesNotMatch(output.get(2), /32 96/);
  }
);

test("Atlas prioritizes qualified definitions, shares them with Changes and caps partial matches", () => {
  const { files } = index_sources(
    [
      ["src/rtgi.js", "class RTGI {\n add_passes() {}\n}\nconst Config = Object.freeze({});"],
      ["other.js", "class Other { add_passes() {} }"],
    ],
    Array.from({ length: 40 }, (_, i) => `add_passes/${i}.js`)
  );
  const full = atlas_search(filesystem_tree(files, "Project"), files);
  const hits = full.search("add_passes");
  assert.equal(hits.length, 25);
  assert.equal(hits[0].owner, "RTGI");
  assert.equal(hits[0].line, 2);
  assert.deepEqual(full.search("@passes"), hits.slice(0, 2));
  assert.deepEqual(full.search("RTGI.ADD_passes"), [hits[0]]);
  assert.equal(full.search("@config").length, 1);
  assert.equal(full.search("rtgi.js")[0].path, "src/rtgi.js");
  const changed = atlas_search(filesystem_tree([], "Project"), [], full.definitions);
  assert.deepEqual(changed.search("@rtgi.add_passes"), [hits[0]]);
  assert.deepEqual(changed.search("rtgi.js"), []);
});

test("Atlas indexes declarations without introducing extra graph nodes", () => {
  const { files, functions } = index_sources([
    [
      "types.ts",
      `interface Settings {}\ntype Id = number;\nenum Mode { A }\nconst LIMIT = 42;\nclass View { size = 1; }\nconst run = () => { const local = 1; };`,
    ],
    ["lighting.wgsl", `// fn ignored(){}\n/* struct Hidden {} */\nstruct Light {}\nfn shade() {}`],
  ]);
  const { search } = atlas_search(filesystem_tree(files, "Project"), files);
  for (const [i, name] of ["Settings", "Id", "Mode", "LIMIT", "View.size", "run"].entries()) {
    assert.deepEqual(
      search(`@${name}`).map((node) => node.line),
      [i + 1]
    );
  }
  assert.equal(search("@light")[0].line, 3);
  assert.equal(search("@shade")[0].line, 4);
  for (const name of ["ignored", "hidden", "local", "lighting.wgsl"])
    assert.deepEqual(search(`@${name}`), []);
  assert.deepEqual(
    functions.map((fn) => fn.name),
    ["View", "run", "lighting.wgsl"]
  );
});

test("Atlas toolbar hit testing excludes gaps, hidden actions and the far edge", () => {
  const first = { button: { hidden: true }, x: 0, y: 0, width: 40, height: 40 };
  const second = { button: { hidden: false }, x: 0, y: 3, width: 38, height: 34 };
  const items = [first, second];
  assert.equal(toolbar_hit(items, 0, 3), second);
  assert.equal(toolbar_hit(items, 37.9, 36.9), second);
  assert.equal(toolbar_hit(items, 38, 10), null);
  assert.equal(toolbar_hit(items, 4, 37), null);
  assert.equal(toolbar_hit(items, 4, 2), null);
});

test("Atlas keyboard reveal and pointer lookup agree after scrolling the results", () => {
  const offset = reveal_result(24, 0, 464);
  assert.equal(offset, 848);
  assert.equal(result_at(20, offset + 420, 500, 25), 24);
  assert.equal(result_at(20, offset + 458, 500, 25), -1);
  assert.equal(reveal_result(23, offset, 464), offset);
  assert.equal(reveal_result(0, offset, 464), 0);
  assert.equal(result_at(6, 6, 500, 1), 0);
  assert.equal(result_at(6, 6, 500, 0), -1);
  assert.equal(result_at(494, 6, 500, 1), -1);
});

test("Atlas call transitions follow CSS ease and stop at the endpoints", () => {
  assert.equal(atlas_ease(-1), 0);
  assert.equal(atlas_ease(1.2), 1);
  assert.ok(Math.abs(atlas_ease(0.5) - 0.802403) < 0.00002);
});

test("Atlas connector visibility follows both scroll fades and clips offscreen anchors", () => {
  assert.equal(wire_visibility(-5, 200, 0, 0), 0);
  assert.equal(wire_visibility(200, 200, 0, 0), 0);
  assert.equal(wire_visibility(24, 200, 48, 0), 0.5);
  assert.equal(wire_visibility(190, 200, 0, 40), 0.25);
  assert.equal(wire_visibility(100, 200, 48, 48), 1);
});

test("Atlas editor heading yields to right-aligned actions without wrapping", () => {
  const calls = { width: 80, height: 32, y: 11, button: {} };
  const save = { width: 55, height: 32, y: 11, button: {} };
  const items = [calls, save];
  assert.equal(layout_editor_header(items, 400, 10), 213);
  assert.equal(calls.x, 239);
  assert.equal(save.x, 329);
  assert.equal(toolbar_hit(items, 240, 10), null);
  assert.equal(toolbar_hit(items, 240, 11), calls);
  assert.equal(toolbar_hit(items, 325, 20), null);
  assert.equal(layout_editor_header(items, 180, 10), 0);
  assert.equal(toolbar_hit(items, 110, 20), save);
  calls.button.hidden = true;
  assert.equal(layout_editor_header(items, 180, 10), 83);
  assert.equal(toolbar_hit(items, 25, 20), null);
});

test("Atlas read-only editor heading uses both gutters but no action gap", () => {
  assert.equal(layout_editor_header([], 400, 10), 368);
  assert.equal(layout_editor_header([], 10, 10), 0);
});

test("Atlas diff toolbar keeps the revert action right-aligned after wrapping", () => {
  const action = { button: {}, width: 160, height: 32 };
  const caption = { button: {}, caption: true, grow: true, height: 40 };
  const revert = { button: {}, width: 40, height: 40 };
  const items = [action, caption, revert];
  assert.equal(layout_toolbar(items, 200, 40, 4), 84);
  assert.equal(caption.width, 156);
  assert.equal(toolbar_hit(items, 180, 64), revert);
  assert.equal(toolbar_hit(items, 90, 64), null);
  assert.equal(layout_toolbar(items, 300, 40, 4), 40);
  assert.equal(toolbar_hit(items, 280, 20), revert);
  assert.equal(toolbar_hit(items, 180, 64), null);
});

test("Atlas preview caption reserves space for page actions and ignores hidden items", () => {
  const caption = { button: {}, caption: true, grow: true, height: 32 };
  const label = { button: {}, caption: true, width: 160, height: 32 };
  const previous = { button: { hidden: true }, width: 28, height: 32 };
  const next = { button: {}, width: 28, height: 32 };
  const items = [caption, label, previous, next];
  assert.equal(layout_toolbar(items, 500, 32, 10), 32);
  assert.equal(caption.width, 292);
  assert.equal(toolbar_hit(items, 400, 16), null);
  assert.equal(toolbar_hit(items, 480, 16), next);
  previous.button.hidden = false;
  layout_toolbar(items, 500, 32, 10);
  assert.equal(caption.width, 254);
  assert.equal(toolbar_hit(items, 440, 16), previous);
});

test("Atlas reserves the header and footer before sizing the graph and terminal", () => {
  const layout = new AtlasLayout();
  layout.resize(1300, 820);
  assert.equal(layout.stage_height, 728);
  layout.set_drawer(true);
  assert.equal(layout.terminal_height, 820 * 0.34);
  layout.resize(953, 671);
  assert.equal(layout.terminal_height, 671 * 0.34);
  assert.equal(header_height + layout.stage_height + layout.terminal_height + footer_height, 671);
  layout.set_drawer(false);
  assert.equal(layout.stage_height, 579);
});

test("Atlas preserves the dragged drawer height through hiding and temporary window constraints", () => {
  const layout = new AtlasLayout();
  layout.resize(1200, 900);
  layout.set_drawer(true, 466);
  assert.equal(layout.terminal_height, 400);
  layout.set_drawer(false);
  layout.resize(800, 560);
  layout.set_drawer(true);
  assert.equal(layout.terminal_height, 260);
  layout.resize(1200, 900);
  assert.equal(layout.terminal_height, 400);
  layout.set_drawer(true, 850);
  assert.equal(layout.terminal_height, 160);
  layout.resize(400, 200);
  assert.equal(layout.stage_height, 0);
  assert.equal(layout.editor_height, 0);
});

test("Atlas fits each panel to its longest line and respects manual widths", () => {
  const layout = new AtlasLayout();
  layout.resize(1000, 800);
  layout.columns(0.18, 0.18, 1);
  const columns = widest_line(["123456", "a\tb\tc", ""], 4);
  assert.equal(columns, 9);
  const auto_width = panel_width((columns * 8 + 480.25) / layout.center_fraction);
  assert.equal(auto_width, 987);
  const { files } = index_sources([
    ["a.js", ""],
    ["b.js", ""],
  ]);
  const { root } = filesystem_tree(files, "checkout");
  const opened = new Map([
    ["a.js", { auto_width }],
    ["b.js", { auto_width: panel_width(3000) }],
  ]);
  const widths = () => {
    const positions = tree_layout(root, new Set([""]), opened);
    return files.map((file) => positions.get(file).panel.w);
  };
  assert.deepEqual(widths(), [987, 2160]);
  resize_panel(opened.get("a.js"), 900, 600);
  assert.deepEqual(widths(), [900, 2160]);
});

test("Atlas call columns share the animated editor edges with the wire layer", () => {
  const layout = new AtlasLayout();
  layout.resize(1000, 800);
  layout.columns(0, 0, 0);
  assert.equal(layout.center_x, 25);
  assert.equal(layout.center_width, 950);
  layout.columns(0.09, 0.09, 0.5);
  assert.equal(layout.gap, 19);
  assert.equal(layout.center_x, 129.5);
  assert.equal(layout.center_width, 741);
  layout.columns(0.34, 0.18, 1);
  assert.equal(layout.center_x, 386);
  assert.equal(layout.right_x, 804);
  assert.equal(layout.center_x + layout.center_width + layout.gap, layout.right_x);
});
