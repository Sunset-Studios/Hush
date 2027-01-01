import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { capture, restore, expand } from "../../compiler/portable/checkpoint.mjs";
import { DisplayClock, FramePacer } from "../../compiler/portable/pacing.mjs";
import { lower } from "../../compiler/portable/lower.mjs";
import { Gateway } from "../../desktop/gateway.js";
import { compiler_command, compiler_installer } from "../../desktop/gateway_compiler.js";

const can_build =
  ["darwin", "linux"].includes(process.platform) && ["arm64", "x64"].includes(process.arch);

test(
  "Hush and Workbench share a locked install and can retry failures",
  {
    skip: process.platform === "win32" || !!process.env.HUSHC_BIN,
  },
  async () => {
    const calls = [];
    const install = compiler_installer(
      "/app/resources",
      "/cache/target",
      async (cmd, args, options) => {
        calls.push([cmd, args, options.cwd, options.env.CARGO_TARGET_DIR]);
        if (calls.length === 1) throw Object.assign(new Error(), { code: "ENOENT" });
      }
    );
    const startup = install();
    assert.equal(install(), startup);
    await assert.rejects(startup, /Cargo was not found/);
    await install();
    await install();
    const expected = [
      "cargo",
      ["install", "--locked", "--path", "compiler"],
      "/app/resources",
      "/cache/target",
    ];
    assert.deepEqual(calls, [expected, expected]);
  }
);

test("only explicit compiler commands invoke hushc", () => {
  const command = (content) => compiler_command([{ role: "user", content }]);
  assert.equal(command("discuss /hushc build"), null);
  assert.deepEqual(command("/hushc verify"), ["verify"]);
  assert.deepEqual(command("/hushc verify sum"), ["verify", "sum"]);
  assert.deepEqual(command("/hushc inspect --graph"), ["inspect", "--graph"]);
  for (const view of ["--ir", "--assembly"])
    assert.deepEqual(command("/hushc inspect " + view), ["inspect", view]);
  assert.deepEqual(command("/hushc inspect"), ["inspect"]);
  assert.throws(() => command("/hushc inspect --bridge"));
  assert.throws(() => command("/hushc verify --bridge"));
  assert.throws(() => command("/hushc verify sum other"));
  assert.throws(() => command("/hushc inspect --graph --bridge"));
  assert.deepEqual(command("/hushc export scene.ppm"), ["export", "scene.ppm"]);
  for (const file of ["../x", "/tmp/x", "--out", ".hush", "a b"])
    assert.throws(() => command("/hushc export " + file));
  assert.deepEqual(command("/hushc run add 2 -4"), ["run", "add", "2", "-4"]);
  assert.deepEqual(command("/hushc run lows [2, -4, 5]"), ["run", "lows", "[2, -4, 5]"]);
  assert.deepEqual(command("/hushc run [8, 5, 2]"), ["run", "run", "[8, 5, 2]"]);
  assert.throws(() => command("/hushc run [1,]"));
  assert.deepEqual(command("/hushc run lows []"), ["run", "lows", "[]"]);
  assert.deepEqual(command("/hushc run run [-1.25, 3e-2]"), ["run", "run", "[-1.25, 3e-2]"]);
  for (const bad of ["NaN", "1e999", "Infinity", "1;echo", "1.2.3"]) {
    assert.throws(() => command(`/hushc run run [${bad}]`));
  }
  assert.throws(() => command("/hushc run lows [2,]"));
  assert.throws(() => command("/hushc run add 1 --bridge"));
  assert.throws(() => command("/hushc build ../other"));
});

async function setup(t) {
  const project = await mkdtemp(path.join(tmpdir(), "hush specs "));
  t.after(() => rm(project, { recursive: true, force: true }));
  await writeFile(path.join(project, "Math.md"), "Return the larger of two integers.");
  const gateway = new Gateway(project);
  t.after(() => gateway.stop());
  gateway.state = "ready";
  const input = { model: "test", project, messages: [{ role: "user", content: "/hushc emit" }] };
  const events = [];
  const run = () => gateway.invoke("agent", input, (event) => events.push(event), project);
  return { project, gateway, input, events, run };
}

const manifest = {
  name: "math",
  invariants: [],
  conflicts: [],
  assumptions: [],
  operations: [
    {
      id: "maximum",
      description: "signed maximum",
      source: "Math.md",
      tests: [[7, -1, 7, 0]],
    },
  ],
};
const valid = { instructions: ["cmp x0, x1", "csel x0, x0, x1, ge", "mov x1, #0", "ret"] };
const invalid = { instructions: ["svc #0", "ret"] };
const reply = (object) => ({ choices: [{ message: { content: JSON.stringify(object) } }] });

test("gateway runs real compiler, repairs invalid assembly and reuses it offline", async (t) => {
  const { gateway, run, project, events } = await setup(t);
  const requests = [];
  gateway.request = async (_, body) => {
    assert.equal(body.tools, undefined);
    requests.push(body);
    return reply([manifest, invalid, valid][requests.length - 1]);
  };
  await run();
  const pid = gateway.compiler_daemon.pid;
  assert.ok(pid);
  assert.match(requests[0].messages[1].content, /larger of two integers/);
  assert.match(requests[2].messages[1].content, /unsupported instruction/);
  assert.match(await readFile(path.join(project, ".hush", "maximum.s"), "utf8"), /csel/);
  assert.ok(events.some((e) => e.label?.includes("Emitted only")));
  await run();
  assert.equal(requests.length, 3);
  assert.equal(gateway.compiler_daemon.pid, pid);
  await writeFile(path.join(project, "Math.md"), "Return maximum. Now 7 and -1 must give -1.");
  gateway.request = async () =>
    reply({ ...manifest, operations: [{ ...manifest.operations[0], tests: [[7, -1, -1, 0]] }] });
  await assert.rejects(run, /conflicting tests/);
  await writeFile(path.join(project, "Math.md"), "Return the larger of two integers.");
  await run();
  assert.equal(gateway.compiler_daemon.pid, pid);
  await gateway.stop();
  assert.equal(gateway.compiler_daemon.pid, undefined);
});

test("queued projects share a daemon without sharing model replies or cancellation", async (t) => {
  const { gateway, project, run } = await setup(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  let count = 0;
  gateway.request = async () => {
    if (!count++) {
      started.resolve();
      await release.promise;
      return reply(manifest);
    }
    return reply(valid);
  };
  const first = run();
  await started.promise;
  const pid = gateway.compiler_daemon.pid;
  const other = await mkdtemp(path.join(tmpdir(), "other hush "));
  t.after(() => rm(other, { recursive: true, force: true }));
  await writeFile(path.join(other, "Math.md"), "Other project. Maximum of the two integers.");
  const queued = (controller) =>
    gateway.compiler_daemon.request(
      process.env.HUSHC_BIN || path.resolve("compiler/target/debug/hushc"),
      ["emit", other, "--bridge"],
      async (messages) => {
        if (messages[1].content.includes("Other project"))
          return reply({ ...manifest, name: "other" });
        return reply(valid);
      },
      null,
      controller.signal
    );
  const cancel = new AbortController();
  const dropped = queued(cancel);
  const second = queued(new AbortController());
  cancel.abort(new Error("cancel queued"));
  try {
    await assert.rejects(dropped, /cancel queued/);
    assert.equal(gateway.compiler_daemon.pid, pid);
  } finally {
    release.resolve();
  }
  await Promise.all([first, second]);
  for (const [folder, name] of [
    [project, "math"],
    [other, "other"],
  ])
    assert.equal(
      JSON.parse(await readFile(path.join(folder, ".hush", "manifest.json"), "utf8")).name,
      name
    );
  assert.equal(gateway.compiler_daemon.pid, pid);
});

test("compiler stops after three repairs", async (t) => {
  const { gateway, run } = await setup(t);
  let count = 0;
  gateway.request = async () => reply(count++ ? invalid : manifest);
  await assert.rejects(run, /unsupported instruction/);
  assert.equal(count, 5);
});

test("stopping a compiler turn cancels the pending completion", async (t) => {
  const { gateway, run, input } = await setup(t);
  input.run_id = "stop";
  const started = Promise.withResolvers();
  gateway.request = async (url, body, key, timeout, signal) => {
    started.resolve();
    return new Promise((resolve, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true })
    );
  };
  const pending = run();
  await started.promise;
  const pid = gateway.compiler_daemon.pid;
  await gateway.invoke("stop", input.run_id);
  await assert.rejects(pending, /Stopped/);
  let index = 0;
  gateway.request = async () => reply(index++ ? valid : manifest);
  input.run_id = "retry";
  await run();
  assert.ok(gateway.compiler_daemon.pid && gateway.compiler_daemon.pid !== pid);
});

test(
  "native model build repairs a wrong result before publication",
  {
    skip: !can_build,
  },
  async (t) => {
    const { gateway, run, input } = await setup(t);
    input.messages[0].content = "/hushc run maximum 9 20";
    const responses = [manifest, { instructions: ["mov x0, #0", "mov x1, #0", "ret"] }, valid];
    gateway.request = async (_, body) => {
      if (responses.length === 1) assert.match(body.messages[1].content, /verification failed/);
      return reply(responses.shift());
    };
    const response = await run();
    assert.match(response.choices[0].message.content, /\n20$/);
    assert.equal(responses.length, 0);
    gateway.request = async () => assert.fail("snapshot commands cannot call the model");
    input.messages[0].content = "/hushc verify maximum";
    assert.match((await run()).choices[0].message.content, /Verified 1 cases/);
    input.messages[0].content = "/hushc inspect --graph";
    assert.match(
      (await run()).choices[0].message.content,
      /Last verified build[\s\S]*maximum \(scalar\)/
    );
  }
);

test("custom kernels reject unsafe indexes and call a declared scalar", async (t) => {
  const { gateway, input, run, project } = await setup(t);
  await writeFile(
    path.join(project, "Mirror.md"),
    "Transform a two-element array by placing its maximum in the first slot."
  );
  const native = can_build;
  input.messages[0].content = native ? "/hushc run front [3,9]" : "/hushc emit";
  const responses = [
    {
      ...manifest,
      arrays: [
        {
          id: "front",
          mode: "custom",
          description: "Copy the maximum to the first element",
          helper: "maximum",
          source: "Mirror.md",
          tests: [
            [
              [2, 5],
              [5, 5],
            ],
          ],
        },
      ],
    },
    valid,
    { instructions: ["store x0, x2", "ret"] },
    {
      instructions: [
        "load x0, x9",
        "mov x10, #1",
        "load x1, x10",
        "call maximum",
        "store x0, x9",
        "ret",
      ],
    },
  ];
  gateway.request = async (_, body) => {
    if (responses.length === 1) assert.match(body.messages[1].content, /invalid array instruction/);
    return reply(responses.shift());
  };
  const result = await run();
  assert.equal(responses.length, 0);
  if (native) assert.match(result.choices[0].message.content, /\[9, 9\]$/);
});

test("forward references link multiple helpers and transitive dependencies", async (t) => {
  const { gateway, run, input, project } = await setup(t);
  const op = (id, calls, value) => ({
    id,
    calls,
    description: id,
    source: "Math.md",
    tests: [[2, 0, value, 0]],
  });
  const plan = {
    ...manifest,
    operations: [
      op("outer", ["combo"], 6),
      op("combo", ["inc", "twice"], 6),
      op("inc", [], 3),
      op("twice", [], 4),
    ],
  };
  const code = {
    outer: ["call combo", "ret"],
    combo: ["call inc", "call twice", "ret"],
    inc: ["add x0, x0, #1", "ret"],
    twice: ["add x0, x0, x0", "ret"],
  };
  const seen = [];
  gateway.request = async (_, body) => {
    const { contract } = JSON.parse(body.messages[1].content);
    if (!contract) return reply(plan);
    seen.push(contract.id);
    return reply({ instructions: code[contract.id] });
  };
  await run();
  assert.deepEqual(seen, ["inc", "twice", "combo", "outer"]);
  assert.match(
    await readFile(path.join(project, ".hush", "combo.s"), "utf8"),
    /bl _hc_nested_inc[\s\S]*bl _hc_nested_twice/
  );
  if (can_build) {
    input.messages[0].content = "/hushc run outer 4 0";
    assert.match((await run()).choices[0].message.content, /10$/);
  }
  input.messages[0].content = "/hushc emit";
  for (const [calls, reason] of [
    [["outer"], /cyclic/],
    [["missing"], /missing or repeated/],
    [["twice", "twice"], /missing or repeated/],
  ]) {
    plan.operations[2].calls = calls;
    await writeFile(path.join(project, "Math.md"), "inc calls " + calls.join(" and "));
    await assert.rejects(run, reason);
  }
});

test("record fields and projections must resolve before generation", async (t) => {
  const { gateway, project, run } = await setup(t);
  await writeFile(
    path.join(project, "Math.md"),
    "Record index with zone function. [2,0] gives [0]."
  );
  const plan = {
    name: "stock",
    structure: "item",
    fields: ["area", "sku"],
    value: "sku",
    index: "search",
    keys: [["area", "zone", "identity", 1, 1]],
  };
  for (const [change, reason] of [
    [{ fields: ["area", "area"] }, /duplicate fields/],
    [{ fields: ["area", "sku}"] }, /invalid or duplicate/],
    [{ value: "price" }, /unknown result field/],
    [{ fields: ["price", "sku"] }, /invalid index key/],
  ]) {
    gateway.request = async () => reply({ ...plan, ...change });
    await assert.rejects(run, reason);
  }
});

test("custom kernels resize typed scratch storage and check field accesses", async (t) => {
  const { gateway, project, input, run } = await setup(t);
  await writeFile(
    path.join(project, "Math.md"),
    "Transform an array using temporary pair records."
  );
  const native = can_build;
  const data = {
    ...manifest,
    structures: [{ id: "pair", fields: ["left", "right"] }],
    arrays: [
      {
        id: "scratch",
        mode: "custom",
        description: "test storage",
        scratch: "pair",
        helpers: ["maximum"],
        source: "Math.md",
        tests: [
          [
            [5, 7, 9],
            [7, 0, 0],
          ],
        ],
      },
    ],
  };
  const code = [
    "len x9",
    "resize x9",
    "load x0, x10",
    "mov x11, #1",
    "load x1, x11",
    "call maximum",
    "put x0, x11, right",
    "add x9, x9, #1",
    "resize x9",
    "get x0, x11, right",
    "store x0, x10",
    "get x0, x11, left",
    "store x0, x11",
    "resize xzr",
    "resize x9",
    "get x0, x11, right",
    "mov x11, #2",
    "store x0, x11",
    "ret",
  ];
  const replies = [
    data,
    valid,
    { instructions: ["put x0, x9, missing", "ret"] },
    { instructions: code },
  ];
  gateway.request = async (_, body) => {
    if (replies.length === 1) assert.match(body.messages[1].content, /unknown record field/);
    return reply(replies.shift());
  };
  if (native) input.messages[0].content = "/hushc run scratch [5,7,9]";
  const result = await run();
  assert.equal(replies.length, 0);
  const asm = await readFile(path.join(project, ".hush", "scratch.s"), "utf8");
  assert.match(asm, /bl _hc_resize|call _?hc_resize/);
  assert.match(asm, /str x0, \[x4, #8\]|mov \[r10\+8\],rax/);
  if (native) assert.match(result.choices[0].message.content, /\[7, 0, 0\]$/);
});

test("an array project name alone does not request scratch records", async (t) => {
  const { gateway, project, run } = await setup(t);
  await writeFile(path.join(project, "Math.md"), "The program is called records. Scan an array.");
  gateway.request = async (_, body) => {
    assert.doesNotMatch(body.messages[0].content, /scratch/);
    return reply(body.messages[0].content.includes("manifest") ? manifest : valid);
  };
  await run();
});

test("single-document projects cache by section and keep the numeric table local", async (t) => {
  const { gateway, project, input, run } = await setup(t);
  await rm(path.join(project, "Math.md"));
  const write = async (n, body = "Return the first number.") =>
    writeFile(
      path.join(project, "Project.md"),
      `# Demo\n## Entry\nWrite integer run, call emitval and return zero. [] gives [0].\n## Helper\n${body}\n## Data\n| sample |\n| --- |\n| ${n} |\n`
    );
  await write(66);
  const prompts = [];
  gateway.request = async (_, body) => {
    const prompt = body.messages[1].content;
    prompts.push(prompt);
    assert.doesNotMatch(prompt, /sample|66|67/);
    const content = prompt.includes("run")
      ? "int run(){emitval();return 0;}"
      : "int emitval(){return byte(data[0]);}";
    return { choices: [{ message: { content } }] };
  };
  await run();
  assert.equal(prompts.length, 2);
  await write(67);
  await run();
  assert.equal(prompts.length, 2);
  await write(67, "Emit the first value.");
  await run();
  assert.equal(prompts.length, 3);
  if (can_build) {
    input.messages[0].content = "/hushc export first.bin";
    await run();
    const bytes = await readFile(path.join(project, "build/first.bin"));
    assert.deepEqual([...bytes], [67]);
    await assert.rejects(run, /exists/i);
    await write(256, "Emit the first value.");
    input.messages[0].content = "/hushc export bad.bin";
    await assert.rejects(run, /invalid byte/);
    await assert.rejects(readFile(path.join(project, "build/bad.bin")), /ENOENT/);
  }
});

test("brief plans use only called helpers and preserve local acceptance cases", async (t) => {
  const { gateway, run, project } = await setup(t);
  await rm(path.join(project, "Math.md"));
  const file = path.join(project, "Brief.md");
  await writeFile(file, "Total the doubled readings.\n## Examples\n[123] gives [246]");
  const requests = [];
  const answers = [
    JSON.stringify({
      helpers: [
        { name: "twice", purpose: "Double x." },
        { name: "unused", purpose: "Ignore x." },
      ],
      run: "Sum the doubled readings.",
    }),
    "int run() { int n=0; for(int i=0;i<length;i++){n+=twice(input[i]);} return n; }",
    "int twice(int x){return x+x;}",
  ];
  gateway.request = async (_, body) => {
    requests.push(body.messages.at(-1).content);
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  await run();
  assert.equal(requests.length, 3);
  assert.ok(requests.every((s) => !s.includes("123")));
  const lockfile = path.join(project, ".hush/hushc.lock");
  const good = await readFile(lockfile, "utf8");
  assert.deepEqual(Object.keys(JSON.parse(good)), ["@plan", "run", "twice"]);
  await writeFile(file, "Total the doubled readings.\n## Examples\n[1] gives [2]");
  await run();
  assert.equal(requests.length, 3);
  await writeFile(file, "A different problem.\n## Examples\n[1] gives [2]");
  answers.push(JSON.stringify({ helpers: [{ name: "run", purpose: "bad" }], run: "bad" }));
  await assert.rejects(run, /invalid helper/);
  assert.equal(await readFile(lockfile, "utf8"), good);
});

test("component plans select only declared prose and keep data local", async (t) => {
  const { gateway, run, project } = await setup(t);
  await rm(path.join(project, "Math.md"));
  await writeFile(
    path.join(project, "Brief.md"),
    "Return the first value.\n## Examples\n[] gives [987]\n## Data\n| x |\n|---|\n| 987 |"
  );
  const library = path.join(project, "Library.md");
  const body =
    "# query first - first value\n## Entry\nReturn data at offset zero.\n# query last - last value\n## Entry\nUnused text.";
  await writeFile(library, body);
  const requests = [];
  const answers = ['{"query":"first","workers":1}', "double run() { return data[0]; }"];
  gateway.request = async (_, body) => {
    requests.push(body.messages.at(-1).content);
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  await run();
  assert.equal(requests.length, 2);
  assert.ok(requests.every((s) => !s.includes("987") && !s.includes("Unused text")));
  await writeFile(library, body.replace("offset zero", "the first offset"));
  answers.push("double run() { return data[0]; }");
  await run();
  assert.equal(requests.length, 3);
  assert.match(requests[2], /first offset/);
  await writeFile(library, body.replace("first value", "initial item"));
  answers.push('{"query":"other","workers":1}');
  await assert.rejects(run, /unknown query option/);
});

const grid_plan = JSON.stringify({
  width: 2,
  height: 1,
  record: "Params",
  fields: ["base"],
  cell: "sample",
  value: "offset",
});
async function grid_fixture(t, answers) {
  const { gateway, run, project, input } = await setup(t);
  await rm(path.join(project, "Math.md"));
  await writeFile(
    path.join(project, "Grid.md"),
    "Increment across a row.\n\nOutput two bytes.\n## Examples\n[7] gives [2]\n## Probes\n[7] at 1 gives 8\n"
  );
  const requests = [];
  gateway.request = async (_, body) => {
    requests.push(body.messages.at(-1).content);
    assert.ok(answers.length);
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  return { run, input, requests, project };
}
const sample = "double sample(Params *p,int x,int y){return offset(p,x,y);}";
test("grid resolves deeper calls and repairs an invalid leaf", async (t) => {
  const { requests, run, project } = await grid_fixture(t, [
    grid_plan,
    sample,
    "double offset(Params *p,int x,int y){return origin(p,x,y)+x;}",
    "double origin(Params *p,int x,int y){return p->bad;}",
    "double origin(Params *p,int x,int y){return p->base;}",
  ]);
  await run();
  assert.match(requests.at(-1), /unknown field bad/);
  const graph = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
  assert.deepEqual(graph.edges.offset, ["origin"]);
  assert.equal(graph.repairs.length, 1);
  await run();
  assert.equal(requests.length, 5);
});
test("grid rejects cycles and untrusted identifiers", async (t) => {
  const { run } = await grid_fixture(t, [
    grid_plan,
    sample,
    "double offset(Params *p,int x,int y){return sample(p,x,y);}",
    grid_plan.replace("Params", "Bad;"),
  ]);
  await assert.rejects(run, /cycle/);
  await assert.rejects(run, /invalid name/);
});
test(
  "native byte probe repairs a wrong scalar before publication",
  { skip: !can_build },
  async (t) => {
    const { requests, input, run } = await grid_fixture(t, [
      grid_plan,
      sample,
      "double offset(Params *p,int x,int y){return p->base;}",
      "double offset(Params *p,int x,int y){return p->base+x;}",
    ]);
    input.messages[0].content = "/hushc build";
    await run();
    assert.match(requests.at(-1), /byte mismatch/);
    assert.equal(requests.length, 4);
  }
);

test("Grid.md in a multi-file project still uses document analysis", async (t) => {
  const { project, gateway, run } = await setup(t);
  await writeFile(path.join(project, "Grid.md"), "## Examples\nReturn the larger of two integers.");
  const answers = [manifest, valid];
  gateway.request = async (_, body) => {
    if (answers.length === 2) {
      const docs = JSON.parse(body.messages.at(-1).content).documents;
      assert.deepEqual(Object.keys(docs).sort(), ["Grid.md", "Math.md"]);
    }
    return reply(answers.shift());
  };
  await run();
  assert.equal(answers.length, 0);
});

test("Task plans recursive records, repairs just the failing stage and caches offline", async (t) => {
  const { project, run, gateway } = await setup(t);
  await rm(path.join(project, "Math.md"));
  const task = path.join(project, "Task.md");
  const brief = "Sum a linked list built from the input.\n\n## Examples\n\n[1234] gives [1234]\n";
  await writeFile(task, brief);
  const plan = {
    records: ["struct Link { int value; Link *next; };"],
    functions: [
      { signature: "int run()", purpose: "Prepend each reading, then sum.", calls: ["sum"] },
      { signature: "int sum(Link *p)", purpose: "Sum recursively until null.", calls: ["sum"] },
    ],
  };
  const answers = [
    JSON.stringify({ ...plan, functions: [{ ...plan.functions[0], calls: ["missing"] }] }),
    JSON.stringify(plan),
    "int sum(int p) { return p; }",
    "int sum(Link *p) { return p->value; }",
    "int sum(Link *p) { if (p == NULL) return 0; return p->value + sum(p->next); }",
    "int run() { Link *p = NULL; int i = 0; while (i < length) { Link *q = alloc(Link); q->value = input[i]; q->next = p; p = q; i++; } return sum(p); }",
  ];
  const prompts = [];
  gateway.request = async (_, body) => {
    const query = body.messages[1].content;
    prompts.push(query);
    assert.doesNotMatch(query, /1234/);
    assert.ok(answers.length, query);
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  await run();
  assert.match(prompts[1], /undefined missing/);
  assert.match(prompts[3], /expected int sum/);
  assert.match(prompts[4], /expected calls/);
  assert.equal(answers.length, 0);
  const lock = path.join(project, ".hush", "hushc.lock");
  const saved = await readFile(lock, "utf8");
  assert.deepEqual(JSON.parse(saved).plan, plan);
  await run();
  assert.equal(prompts.length, 6);
  await writeFile(task, "Change the algorithm. " + brief);
  gateway.request = async () => reply({ records: [], functions: [] });
  await assert.rejects(run, /invalid plan size/);
  assert.equal(await readFile(lock, "utf8"), saved);
});

test("Goal recursively expands helpers and rolls back failed interfaces", async (t) => {
  const { project, gateway, run } = await setup(t);
  await rm(path.join(project, "Math.md"));
  await writeFile(
    path.join(project, "Goal.md"),
    "Return twice the first number.\n\n## Examples\n[3245] gives [6490]\n"
  );
  const answers = [
    JSON.stringify({ signature: "int bad(int x)", purpose: "double x" }),
    "int run(){return bad(input[0]);}",
    "MANY",
    ...Array(3).fill("invalid plan"),
    JSON.stringify({
      records: ["struct Value { int n; };"],
      signature: "int twice(Value *v)",
      purpose: "double v->n",
    }),
    "int run(){Value *v=alloc(Value); v->n=input[0]; return twice(v);}",
    "MANY",
    JSON.stringify({ signature: "int plus(int a, int b)", purpose: "add a and b" }),
    "int twice(Value *v){return plus(v->n,v->n);}",
    "ONE",
    "int plus(int a, int b){return a+b;}",
  ];
  const prompts = [];
  gateway.request = async (_, body) => {
    const q = body.messages[1].content;
    assert.doesNotMatch(q, /3245|6490/);
    assert.ok(answers.length, q);
    prompts.push(q);
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  await run();
  assert.match(prompts[6], /cannot implement bad/);
  assert.match(prompts[9], /Current task: double v/);
  const lock = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
  assert.deepEqual(Object.keys(lock.bodies), ["plus", "run", "twice"]);
  assert.equal(lock.plan.records.length, 1);
  assert.equal(lock.repairs.length, 3);
  await run();
  assert.equal(prompts.length, 13);
});

test("Goal treats a model stub as an interface only and sends the details to leaves", async (t) => {
  const { project, gateway, run } = await setup(t);
  await rm(path.join(project, "Math.md"));
  await writeFile(
    path.join(project, "Goal.md"),
    "Sum scores.\n\n## Details\n\nScore one reading.\n\nSquare each value.\n\n## Examples\n[31] gives [961]\n"
  );
  const answers = [
    JSON.stringify({ signature: "int total()", purpose: "sum scores" }),
    "int run(){return total();}",
    "```c\nint score(int i){return 42;}\n```",
    "int total(){int sum=0;for(int i=0;i<length;i++){sum+=score(i);} return sum;}",
    "ONE",
    "int score(int i){return input[i]*input[i];}",
  ];
  const prompts = [];
  gateway.request = async (_, body) => {
    const q = body.messages[1].content;
    assert.doesNotMatch(q, /961|return 42/);
    prompts.push(q);
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  await run();
  assert.equal(prompts[2], "Score one reading.");
  assert.match(prompts[5], /Square each value/);
  const lock = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
  assert.equal(lock.bodies.score, "int score(int i){return input[i]*input[i];}");
  assert.deepEqual(lock.repairs, []);
});

test("recursive planning asks the model to repair writes to read-only tables", async (t) => {
  const { project, gateway, run } = await setup(t);
  await rm(path.join(project, "Math.md"));
  await writeFile(
    path.join(project, "Goal.md"),
    "Output one zero byte.\n\n## Examples\n[] gives [1]\n"
  );
  const answers = ["{}", "int run(){data[0]=byte(0);return 1;}", "int run(){byte(0);return 1;}"];
  const prompts = [];
  gateway.request = async (_, body) => {
    prompts.push(body.messages[1].content);
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  await run();
  assert.match(prompts[2], /read-only array/);
  const lock = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
  assert.equal(lock.bodies.run, "int run(){byte(0);return 1;}");
  assert.match(lock.repairs[0], /data is read-only/);
});

for (const native of [false, true]) {
  test(
    `discovery ${native ? "revises a failing native algorithm" : "keeps the strategy and reuses the lock"}`,
    { skip: native && !can_build },
    async (t) => {
      const { project, gateway, run, input } = await setup(t);
      await rm(path.join(project, "Math.md"));
      const prompt =
        "## Discover\n\nWrite one byte for the magnitude of the first input. Return the byte count.";
      await writeFile(
        path.join(project, "Goal.md"),
        prompt + "\n\n## Examples\n[-13] gives [1]\n\n## Probes\n[-13] at 0 gives 13\n"
      );
      if (native) input.messages[0].content = "/hushc build";
      const good = "Use the opposite sign for negative readings, otherwise leave them alone.";
      const wrong = "Clamp negatives to zero.";
      const answers = [
        ...(native ? [wrong, "int run(){byte(max(0,input[0]));return 1;}"] : []),
        good,
        ...(!native ? ["int run(int x){byte(max(x,-x));return 1;}"] : []),
        "int run(){byte(max(input[0],-input[0]));return 1;}",
      ];
      const prompts = [];
      gateway.request = async (_, body) => {
        const q = body.messages[1].content;
        if (prompts.length < 2) assert.doesNotMatch(q, /13/);
        prompts.push(q);
        assert.ok(answers.length, q);
        return { choices: [{ message: { content: answers.shift() } }] };
      };
      await run();
      assert.equal(answers.length, 0);
      const lock = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
      assert.deepEqual(lock.algorithms.run, native ? [wrong, good] : [good]);
      if (native)
        assert.match(prompts[2], /Previous approach: Clamp negatives to zero.[\s\S]*byte mismatch/);
      assert.ok(prompts.some((q) => q.includes(good)));
      if (!native) assert.match(prompts.at(-1), /zero parameters/);
      await run();
      assert.equal(prompts.length, native ? 4 : 3);
    }
  );
}

test("kernel discovery keeps the library private and checks packed vector arguments", async (t) => {
  const { gateway, run, project, input } = await setup(t);
  await rm(path.join(project, "Math.md"));
  await writeFile(path.join(project, "Goal.md"), "Scale the displacement between two points.");
  await writeFile(path.join(project, "Interface.md"), "vec3 delta(vec3 a, float scale, vec3 b)");
  const library = {
    definitions: {
      private: "float run(){vec3 v=delta(vec3(1,2,3),2,vec3(4,6,3));return dot(v,v);}",
    },
    tests: [[[], [100]]],
  };
  await writeFile(path.join(project, "library.json"), JSON.stringify(library));
  if (can_build) input.messages[0].content = "/hushc build";
  const signature = "vec3 delta(vec3 a,float scale,vec3 b)";
  let calls = 0;
  gateway.request = async (_, body) => {
    assert.equal(body.model, "test");
    assert.doesNotMatch(JSON.stringify(body.messages), /private|vec3\(4,6,3\)/);
    calls++;
    if (calls === 1)
      return { choices: [{ message: { content: "Multiply displacement by scale" } }] };
    if (calls === 2)
      return { choices: [{ message: { content: signature + "{return vec3(input[0]);}" } }] };
    assert.match(body.messages[1].content, /public API/);
    const text = "Here you go\n```glsl\n" + signature + "{vec3 v=b-a; v*=scale; return v;}\n```";
    return { choices: [{ message: { content: [{ type: "text", text }] } }] };
  };
  await run();
  await run();
  assert.equal(calls, 3);
  const lock = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock")));
  assert.equal(lock.failures.length, 1);
  assert.equal(lock.answers.length, 2);
});

test("a repeated kernel error requests an independent algorithm before retrying", async (t) => {
  const { gateway, run, project } = await setup(t);
  await rm(path.join(project, "Math.md"));
  await writeFile(path.join(project, "Goal.md"), "Positive magnitude");
  await writeFile(path.join(project, "Interface.md"), "float size(float x)");
  await writeFile(
    path.join(project, "library.json"),
    JSON.stringify({ definitions: { host: "float run(){return size(-3.0);}" }, tests: [[[], [3]]] })
  );
  const messages = [];
  const rejected = "float size(float x){return missing(x);}";
  const answers = [
    "Compute the magnitude",
    rejected,
    rejected,
    "Use the absolute value",
    "float size(float x){return abs(x);}",
  ];
  gateway.request = async (_, body) => {
    messages.push(body.messages);
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  await run();
  assert.match(messages[3][0].content, /Independently/);
  assert.match(messages[4][1].content, /absolute value/);
  assert.doesNotMatch(messages[4][1].content, /return missing/);
  await run();
  assert.equal(messages.length, 5);
});

test("compiler collects streamed text and usage across split UTF-8 chunks", async (t) => {
  const { gateway } = await setup(t);
  const encoder = new TextEncoder();
  const bytes = encoder.encode(
    [
      ": keepalive",
      'data: {"choices":[{"delta":{"role":"assistant"}}]}',
      'data: {"choices":[{"delta":{"content":"α"}}]}',
      'data: {"choices":[{"delta":{"content":"β"}}]}',
      'data: {"choices":[],"usage":{"prompt_tokens":12}}',
      "data: [DONE]",
      "",
    ].join("\r\n\r\n")
  );
  t.mock.method(
    globalThis,
    "fetch",
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
        { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }
      )
  );
  const result = await gateway.request("/v1/chat/completions", { stream: true });
  assert.equal(result.choices[0].message.content, "αβ");
  assert.equal(result.usage.prompt_tokens, 12);
});

test("recursive decomposition tests descendants first, repairs locally and replays without a model", async (t) => {
  const { project, gateway, run, input, events } = await setup(t);
  await rm(path.join(project, "Math.md"));
  await writeFile(
    path.join(project, "Goal.md"),
    "## Decompose\nReturn one when the two values differ by at most three.\n\n## Examples\n[1,4] gives [1]\n[7,3] gives [0]\n"
  );
  const native = can_build;
  if (native) input.messages[0].content = "/hushc build";
  const leaf = {
    signature: "vec3 delta(float a, float b)",
    purpose: "signed difference in the first component",
    tests: [
      [
        [4, 1],
        [3, 0, 0],
      ],
      [
        [1, 2],
        [-1, 0, 0],
      ],
    ],
  };
  const parent = {
    signature: "int near(float a, float b)",
    purpose: "distance at most three",
    tests: [
      [[0, 3], [1]],
      [[0, 4], [0]],
    ],
    helpers: [leaf],
  };
  const plan = { strategy: "classify the distance", helpers: [parent] };
  const answers = [
    JSON.stringify({ ...plan, helpers: [parent, parent] }),
    JSON.stringify(plan),
    "vec3 delta(float a,float b){return vec3(input[0]);}",
    ...(native ? ["vec3 delta(float a,float b){return vec3(a-b,0,1);}"] : []),
    "vec3 delta(float a,float b){return vec3(a-b,0,0);}",
    "int near(float a,float b){return abs(a-b)<=3;}",
    "int near(float a,float b){vec3 v=delta(a,b);return abs(v.x)<=3;}",
    "int near(float a,float b){return 0;} float solve(float arg0,float arg1){return near(arg0,arg1);}",
  ];
  const prompts = [];
  gateway.request = async (_, body) => {
    prompts.push(body.messages[1].content);
    assert.ok(answers.length, "unexpected generation or cache miss");
    return { choices: [{ message: { content: answers.shift() } }] };
  };
  await run();
  assert.equal(answers.length, 0);
  assert.match(prompts[1], /duplicate or reserved/);
  assert.match(prompts[3], /unsupported token input/);
  if (native) assert.match(prompts[4], /expected 0, got 1/);
  assert.match(prompts.at(-2), /missing call to delta/);
  assert.match(prompts.at(-1), /int near/);
  assert.doesNotMatch(prompts.at(-1), /delta/);
  const directory = path.join(project, ".hush");
  const lock = JSON.parse(await readFile(path.join(directory, "hushc.lock")));
  assert.deepEqual(Object.keys(lock.bodies), ["delta", "near"]);
  assert.equal(lock.trace.length, prompts.length - 1);
  const assembly = await readFile(path.join(directory, "run.s"), "utf8");
  assert.match(assembly, /(bl|call) _hc_Lfn_delta/);
  assert.match(assembly, /(bl|call) _hc_Lfn_near/);
  await run();
  if (native) assert.equal(events.filter((e) => e.label?.startsWith("Verified helper")).length, 4);
});

test(
  "CLI selects model, isolates one file, composes checked local arrays and replays offline",
  { skip: !can_build },
  async (t) => {
    const { createServer } = await import("node:http");
    const { promisify } = await import("node:util");
    const { execFile } = await import("node:child_process");
    const { project } = await setup(t);
    const file = path.join(project, "Math.md");
    await writeFile(path.join(project, "unrelated.md"), "DO_NOT_SEND");
    await writeFile(
      file,
      "## Decompose\nReturn twice the value.\n\n## Examples\n[2] gives [4]\n[-1] gives [-2]\n"
    );
    const answers = [
      'Plan:\n```json\n{"strategy":"double","helpers":[{"signature":"float twice(float x)","purpose":"double x","tests":[["1","2"],[[-1],[-2]],]},]}\n```',
      "float twice(float x){float a[3]={x,x};int i=1;a[i]+=a[0];return a[i]+a[2];}",
      "float solve(float n){return twice(n);}",
    ];
    const requests = [];
    const server = createServer(async (req, res) => {
      let body = "";
      for await (const part of req) body += part;
      requests.push([req.url, req.headers.authorization, JSON.parse(body)]);
      res.end(JSON.stringify({ choices: [{ message: { content: answers.shift() } }] }));
    });
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    t.after(() => server.close());
    const cli = (...args) =>
      promisify(execFile)(
        process.env.HUSHC_BIN || path.resolve("compiler/target/debug/hushc"),
        args,
        {
          env: {
            ...process.env,
            HUSHC_API_KEY: "fixture",
            HUSHC_JSON_MODE: "1",
            HUSHC_BASE_URL: "http://127.0.0.1:" + server.address().port + "/v1",
          },
        }
      );
    await cli("build", file, "--model", "fixture-model");
    assert.equal(requests.length, 3);
    assert.deepEqual(
      requests.map((r) => r[2].response_format?.type),
      ["json_object", undefined, undefined]
    );
    for (const [url, auth, body] of requests) {
      assert.equal(url, "/v1/chat/completions");
      assert.equal(auth, "Bearer fixture");
      assert.equal(body.model, "fixture-model");
      assert.doesNotMatch(JSON.stringify(body), /DO_NOT_SEND/);
    }
    assert.equal((await cli("run", file, "--", "run", "[4.5]")).stdout.trim(), "[9]");
    await cli("test", file);
    assert.equal(requests.length, 3);
    const ir = (await cli("inspect", file, "--ir")).stdout;
    assert.match(ir, /Call\("Lfn_twice"\)/);
    for (const [target, pattern] of [
      ["arm64", /bl _hc_Lfn_twice/],
      ["x86_64", /call _hc_Lfn_twice/],
    ]) {
      await cli("emit", file, "--target", target);
      assert.equal((await cli("inspect", file, "--ir")).stdout, ir);
      assert.match((await cli("inspect", file, "--assembly")).stdout, pattern);
    }
  }
);

test(
  "typed object reuse, private rename and retained model-translated properties",
  { skip: !can_build },
  async (t) => {
    const { gateway, project, input, run } = await setup(t);
    await rm(path.join(project, "Math.md"));
    input.messages[0].content = "/hushc build";
    const props = path.join(project, "Laws.md");
    await writeFile(props, "# Properties\n## run\n- A valid answer cannot fall below zero.\n");
    const answers = [
      "int run(){return plus(2);}",
      "int plus(int x){return x+1;}",
      '[{"min":0}]',
      "int plus(int x){if(x==0){return 0;} return 1+x;}",
      "int run(){return next(2);}",
      "int next(int x){if(x==0){return 0;} return 1+x;}",
    ];
    gateway.request = async (_, body) => {
      if (body.messages[0].content.includes("Translate this single"))
        assert.match(body.messages[1].content, /below zero/);
      else assert.doesNotMatch(body.messages[1].content, /below zero/);
      assert.ok(answers.length, "unexpected model request");
      return { choices: [{ message: { content: answers.shift() } }] };
    };
    const build = async (callee, detail) => {
      await writeFile(
        path.join(project, "Project.md"),
        `# Example\n## Entry\nCall ${callee} with two. [] gives [3].\n## Helper\n${callee} adds one. ${detail}\n`
      );
      await run();
      return JSON.parse(await readFile(path.join(project, ".hush/graph.json"), "utf8"));
    };
    const first = await build("plus", "");
    await rm(props);
    const second = await build("plus", "Zero stays zero.");
    assert.equal(first.units["fn/run"], second.units["fn/run"]);
    assert.notEqual(first.units["fn/plus"], second.units["fn/plus"]);
    assert.ok(second.reused.includes("fn/run"));
    assert.ok(second.affected.includes("fn/run"));
    const third = await build("next", "Zero stays zero.");
    assert.equal(third.aliases["fn/plus"], "fn/next");
    assert.deepEqual(third.properties, first.properties);
    assert.equal(answers.length, 0);
  }
);

test(
  "exact output checks survive source removal and reject a change with the same return value",
  { skip: !can_build },
  async (t) => {
    const { gateway, project, input, run } = await setup(t);
    const write = (name, body) => writeFile(path.join(project, name), body);
    await rm(path.join(project, "Math.md"));
    const graph = () => readFile(path.join(project, ".hush/graph.json"), "utf8");
    const spec = (value) =>
      write("Project.md", `# Binary sample\n## Entry\nWrite the byte ${value}. [] gives [1].`);
    await spec(42);
    await write(
      "Properties.md",
      "# Properties\n## run\n- Preserve the exact output bytes for [].\n"
    );
    input.messages[0].content = "/hushc build";
    const answers = [42, 43];
    gateway.request = async () => {
      assert.ok(answers.length);
      return {
        choices: [{ message: { content: `int run(){byte(${answers.shift()});return 1;}` } }],
      };
    };
    await run();
    const before = await graph();
    assert.match(JSON.parse(before).outputs["[]"], /^[a-f0-9]{64}$/);
    await rm(path.join(project, "Properties.md"));
    await spec(43);
    await assert.rejects(run, /output bytes changed for \[\]/);
    assert.equal(answers.length, 0);
    assert.equal(await graph(), before);
    input.messages[0].content = "/hushc verify run";
    assert.match((await run()).choices[0].message.content, /Verified 2 cases/);
  }
);

test(
  "plain English keeps independent checks private and replays verified examples",
  { skip: !can_build },
  async (t) => {
    const { project, gateway, input, run } = await setup(t);
    await rm(path.join(project, "Math.md"));
    const source = path.join(project, "Project.md");
    const brief = "Double a number. Three becomes six.";
    await writeFile(source, brief);
    const checks = path.join(project, "Checks.md");
    await writeFile(checks, "# Verification\n## run\n- [17] -> [34]\n");
    const answers = [
      { examples: [{ input: [3], result: 6 }] },
      "int run(){return input[0]*2;}",
      { examples: [{ input: [2], result: 6 }] },
      "int run(){return input[0]*3;}",
    ];
    const prompts = [];
    gateway.request = async (_, body) => {
      const prompt = body.messages.at(-1).content;
      prompts.push(prompt);
      assert.doesNotMatch(prompt, /17|34/);
      const answer = answers.shift();
      assert.ok(answer);
      return typeof answer === "string"
        ? { choices: [{ message: { content: answer } }] }
        : reply(answer);
    };
    input.messages[0].content = "/hushc run [5]";
    assert.match((await run()).choices[0].message.content, /\[10\]/);
    assert.deepEqual(prompts, [brief, brief]);
    await run();
    assert.equal(prompts.length, 2);
    const snapshot = () => readFile(path.join(project, ".hush/hushc.lock"), "utf8");
    const lock = await snapshot();
    await rm(checks);
    await writeFile(source, "Triple a number. Two becomes six.");
    await assert.rejects(run, /mismatch/);
    assert.equal(await snapshot(), lock);
    input.messages[0].content = "/hushc verify";
    assert.match((await run()).choices[0].message.content, /Verified 2 cases/);
    assert.equal(prompts.length, 4);
  }
);

test("artifact and live commands accept only explicit local operations", () => {
  const parse = (content) => compiler_command([{ role: "user", content }]);
  for (const action of [
    "live",
    "preview",
    "fresh",
    "checkpoint",
    "optimize",
    "optimization",
    "status",
    "history",
    "reload",
    "pause",
    "stop",
  ]) {
    assert.deepEqual(parse("/hushc " + action), [action]);
    assert.throws(() => parse("/hushc " + action + " extra"));
  }
  for (const api of ["vulkan", "webgpu"])
    assert.deepEqual(parse("/hushc preview " + api), ["preview", api]);
  assert.throws(() => parse("/hushc preview vulkan extra"));
  assert.deepEqual(parse("/hushc rollback 0123456789abcdef"), ["rollback", "0123456789abcdef"]);
  assert.deepEqual(parse("/hushc input drop 310"), ["input", "drop", "310"]);
  for (const invalid of [
    "rollback ../build",
    "rollback 01",
    "rollback 0123456789abcdef --bridge",
    "input drop NaN",
    "input save ../../data",
    "input drop 1\nreload",
  ])
    assert.throws(() => parse("/hushc " + invalid));
});

test(
  "Gateway controls a verified application and recovers after shutdown",
  { skip: !can_build },
  async (t) => {
    const { execFileSync } = await import("node:child_process");
    const { copyFile } = await import("node:fs/promises");
    const project = await mkdtemp(path.join(tmpdir(), "hush history "));
    let gateway;
    t.after(async () => {
      await gateway?.stop();
      await rm(project, { recursive: true, force: true });
    });
    const open = () => {
      gateway = new Gateway(project);
      gateway.state = "ready";
      gateway.request = async () => assert.fail("unexpected model call");
    };
    const send = async (action) => {
      const result = await gateway.invoke(
        "agent",
        { project, model: "test", messages: [{ role: "user", content: "/hushc " + action }] },
        () => {},
        project
      );
      return result.choices[0].message.content;
    };
    for (const name of ["Canvas.md", "hushc.lock"])
      await copyFile(
        path.join("compiler/examples/migration/initial", name),
        path.join(project, name)
      );
    execFileSync(
      process.env.HUSHC_BIN || path.resolve("compiler/target/debug/hushc"),
      ["build", project],
      { stdio: "pipe" }
    );
    open();
    const id = (await send("history")).split(" ")[0];
    await assert.rejects(send("reload"), /live first/);
    await assert.rejects(send("optimize"), /live first/);
    await assert.rejects(send("preview"), /Hush Desktop/);
    let opened;
    gateway.open_preview = (root) => {
      opened = root;
    };
    assert.ok((await send("preview")).includes(id));
    assert.equal(opened, project);
    await new Promise((resolve) => setTimeout(resolve, 120));
    await assert.rejects(send("live"), /already running/);
    await assert.rejects(send("input missing"), /unknown command/);
    const paused = await send("pause");
    assert.match(paused, /paused true/);
    await assert.rejects(send("rollback 0000000000000000"), /unknown artifact/);
    assert.equal(await send("status"), paused);
    assert.match(await send("reload"), /Reload committed/);
    const frame = async () => {
      const result = await gateway.compiler_sessions
        .get(project)
        .request(["frame"], gateway.controller.signal);
      return result.choices[0].message.content;
    };
    const [image, saved] = await Promise.all([frame(), send("checkpoint")]);
    assert.match(image, /frame 128 128 [1-9]\d* true [0-9a-f]+$/);
    assert.equal(image.split(" ").at(-1).length, 128 * 128 * 6);
    assert.match(saved, /Saved artifact/);
    await gateway.stop();
    open();
    for (const name of ["Canvas.md", "hushc.lock"])
      await copyFile(
        path.join("compiler/examples/migration/evolved", name),
        path.join(project, name)
      );
    execFileSync(process.env.HUSHC_BIN || path.resolve("compiler/target/debug/hushc"), [
      "build",
      project,
    ]);
    const latest = (await send("history")).split(" ")[0];
    assert.notEqual(latest, id);
    const resumed = await send("live");
    assert.ok(resumed.includes(id));
    assert.equal(resumed.split(" tick ")[1], paused.split(" tick ")[1]);
    assert.notEqual(resumed, paused);
    assert.equal(await frame(), image);
    await assert.rejects(send("optimize"), /reload the published build/);
    const session = gateway.compiler_sessions.get(project);
    await assert.rejects(
      session.request(["promote", id, "0", latest], gateway.controller.signal),
      /stale benchmark/
    );
    assert.equal(await frame(), image);
    await send("stop");
    const file = path.join(project, ".hush", "session");
    const damaged = await readFile(file);
    damaged[damaged.length - 1] ^= 1;
    await writeFile(file, damaged);
    await assert.rejects(send("live"), /checksum mismatch/);
    assert.deepEqual(await readFile(file), damaged);
    assert.ok((await send("fresh")).includes(latest));
    await send("stop");
    assert.ok((await send("rollback " + id)).includes(id));
    assert.match(await send("verify"), /Verified/);
    await send("live");
    await send("stop");
    await assert.rejects(send("status"), /live first/);
  }
);

test(
  "native preview preserves resolution, scalar input and queued frame ownership",
  { skip: !can_build },
  async (t) => {
    const { execFileSync } = await import("node:child_process");
    const { project, gateway, input, run } = await setup(t);
    await rm(path.join(project, "Math.md"));
    const fixture = "compiler/examples/meters/";
    await writeFile(path.join(project, "Canvas.md"), await readFile(fixture + "Canvas.md"));
    const lock = JSON.parse(await readFile(fixture + "hushc.lock"));
    Object.assign(lock.plan, {
      width: 801,
      height: 451,
      update: {},
      actions: {
        pointer_y: { height: "value" },
        key_down: { height: "value" },
        key_up: { height: 5 },
      },
    });
    await writeFile(path.join(project, "hushc.lock"), JSON.stringify(lock));
    execFileSync(
      process.env.HUSHC_BIN || path.resolve("compiler/target/debug/hushc"),
      ["build", project],
      { stdio: "pipe" }
    );
    gateway.request = async () => assert.fail("unexpected model call");
    input.messages[0].content = "/hushc live";
    await run();
    const session = gateway.compiler_sessions.get(project);
    const request = (...args) => session.request(args, gateway.controller.signal);
    await request("pause");
    await request("event", "move", 10, 120, 0);
    const [pointer, , down, , up] = await Promise.all([
      request("surface"),
      request("event", "keydown", 0, 0, 65),
      request("surface"),
      request("event", "keyup", 0, 0, 65),
      request("surface"),
    ]);
    const cyan = (f, y) => f.rgba[4 * (f.width * y + 15) + 1];
    assert.deepEqual(
      [pointer.width, pointer.height, pointer.rgba.length],
      [801, 451, 801 * 451 * 4]
    );
    assert.deepEqual(
      [pointer, down, up].map((f) => [cyan(f, 100), cyan(f, 50)]),
      [
        [255, 255],
        [0, 255],
        [0, 0],
      ]
    );
    await assert.rejects(request("event", "down", 802, 10, 0), /outside canvas/);
    await assert.rejects(request("event", "keydown", 0, 0, 256), /invalid input/);
    const [, late] = await Promise.all([request("stop"), request("surface")]);
    assert.equal(late, null);
  }
);

test(
  "background optimization keeps a running world responsive and rejects stale promotion",
  { skip: !can_build },
  async (t) => {
    const { execFileSync } = await import("node:child_process");
    const { copyFile } = await import("node:fs/promises");
    const { project, gateway, input, run } = await setup(t);
    await rm(path.join(project, "Math.md"));
    for (const name of ["Canvas.md", "hushc.lock"])
      await copyFile(
        path.join("compiler/examples/migration/initial", name),
        path.join(project, name)
      );
    const bin = process.env.HUSHC_BIN || path.resolve("compiler/target/debug/hushc");
    execFileSync(bin, ["build", project], { stdio: "pipe" });
    gateway.request = async () => assert.fail("optimizer requested a model");
    const send = async (action) => {
      input.messages[0].content = "/hushc " + action;
      return (await run()).choices[0].message.content;
    };
    const first = await send("live");
    const worker = gateway.compiler_sessions.get(project);
    const initial = worker.pid;
    assert.match(await send("optimize"), /Benchmarking/);
    const job = gateway.compiler_daemon.optimizing;
    await assert.rejects(send("optimize"), /in progress/);
    assert.match(await send("reload"), /Reload committed/);
    const replacement = worker.pid;
    assert.notEqual(initial, replacement);
    assert.match(await send("status"), /paused false/);
    await job;
    const result = await send("optimization");
    assert.match(result, /stale benchmark|Retained/);
    const latest = await send("status");
    assert.equal(worker.pid, replacement);
    assert.equal(latest.split(" pid ")[0], first.split(" pid ")[0]);
    assert.ok(Number(latest.match(/tick (\d+)/)[1]) > Number(first.match(/tick (\d+)/)[1]));
    const report = JSON.parse(
      await readFile(path.join(project, ".hush", "optimization.json"), "utf8")
    );
    assert.equal(report.measurements.length, 3);
    for (const item of report.measurements) assert.equal(item.rounds_ns.length, 5);
    await assert.rejects(
      worker.request(
        ["promote", report.parent, initial, report.candidate || report.parent],
        gateway.controller.signal
      ),
      /stale benchmark/
    );
    await assert.rejects(
      worker.request(
        ["promote", report.parent, replacement, report.parent],
        gateway.controller.signal
      ),
      /unmeasured/
    );
    assert.equal(worker.pid, replacement);
  }
);

test("GPU checkpoint commands only operate on the current project", () => {
  for (const op of ["gpu-import", "gpu-export"]) {
    const parse = (text) => compiler_command([{ role: "user", content: "/hushc " + text }]);
    assert.deepEqual(parse(op), [op]);
    assert.throws(() => parse(op + " other"));
  }
});

test("portable heap growth preserves owner handles and link stride across both banks", () => {
  const graphics = {
    target: { width: 64, height: 64, format: "Bgra8Unorm" },
    clear: [0, 0, 0],
    draws: [
      {
        Particles: {
          buffers: { position_velocity: { elements: 4 }, seed: 1, speed_per_second: 0 },
          partition: { cell_pixels: 2 },
          collisions: { radius: 1, restitution: 1 },
          velocity_colors: [
            [1, 2, 3],
            [4, 5, 6],
          ],
          graph: {
            passes: [
              {
                op: "records",
                name: "history",
                fields: { alive: "bool", peer: { ref: "history" } },
                initial_capacity: 2,
                update: {},
              },
              {
                op: "links",
                name: "ring",
                records: "history",
                degree: 2,
                initial_degree: 1,
                target: ["index"],
                weight: [1],
              },
              {
                op: "solve",
                name: "result",
                input: "ring",
                limit: 1,
                tolerance: 0,
                update: {},
                output: [[0], [0]],
              },
            ],
          },
        },
      },
    ],
  };
  const { plan, initial } = lower(graphics);
  const [pool, ring] = plan.layout;
  const sizes = new Map();
  expand(plan, [pool.tag + 3, ring.tag + 2], sizes);
  assert.throws(() => expand(plan, [pool.tag + 5], sizes));
  for (const tick of [8, 9]) {
    const data = new Uint32Array(16 + plan.extra / 4);
    data.set(new Uint32Array(initial.buffer));
    const heap = data.subarray(16);
    // Owners 2 and 4 refer to each other. Physical slots are in reverse order.
    heap.set([2, 0, 2, 0, 1, 7, 1, 2, 5, 1, 4], pool.start + ((tick + 1) % 2) * pool.size);
    heap.set([4, 0x3f800000], ring.base + 2);
    const schema = " gas1:4";
    const bytes = capture(plan, schema, tick, data);
    const grown = restore(graphics, schema, bytes, sizes);
    const [p, r] = grown.plan.layout;
    assert.equal(p.capacity, 4);
    assert.equal(r.capacity, 2);
    const start = p.start + ((tick + 1) % 2) * p.size;
    assert.deepEqual([...grown.heap.slice(start, start + 11)], [2, 0, 1, 0, 2, 5, 1, 4, 7, 1, 2]);
    assert.deepEqual([...grown.heap.slice(r.base + 4, r.base + 8)], [4, 0x3f800000, 0, 0]);
    assert.throws(() => restore(graphics, schema, bytes.subarray(0, -1)));
    const k = bytes.indexOf(10) + 1 + 8 + 4 + 3 * 4;
    for (const [offset, value] of [
      [4, 2],
      [8, 1],
      [0, 0],
    ]) {
      const broken = Buffer.from(bytes);
      broken.writeUInt32LE(value, k + offset);
      assert.throws(() => restore(graphics, schema, broken));
    }
  }
});

test("Display deadlines follow refresh phase and discard stale callbacks", () => {
  const clock = new DisplayClock();
  const pacer = new FramePacer();
  clock.update(100);
  assert.equal(clock.sample(101), null);
  clock.update(108);
  const sample = clock.sample(111);
  assert.equal(sample[1], 8);
  pacer.reset(111);
  const prior = pacer.target;
  pacer.align(sample, 111);
  assert.equal(pacer.synced, true);
  assert.ok(Math.abs(pacer.target - prior - 0.35) < 1e-8);
  const adjusted = pacer.target;
  for (const bad of [null, [NaN, 8], [sample[0], 0], sample]) {
    pacer.align(bad, 200);
    assert.equal(pacer.synced, false);
    assert.equal(pacer.target, adjusted);
  }
  assert.equal(clock.sample(200), null);
  clock.update(501);
  assert.equal(clock.sample(502), null);
  clock.update(517);
  assert.equal(clock.sample(518)[1], 16);
});

test("GPU pacing tracks absolute deadlines and retires missed periods", () => {
  const pacer = new FramePacer();
  const period = 1000 / 60;
  pacer.reset(0);
  for (let i = 1; i <= 1800; i++) {
    assert.ok(Math.abs(pacer.target - period * i) < 1e-6);
    pacer.paint = i * period - 1;
    pacer.finish(i * period + (i % 2));
  }
  // A stalled compositor must not cause a burst of backlogged frames.
  pacer.paint = 31000;
  pacer.finish(32000);
  assert.ok(pacer.target >= 32000 + period / 2);
  assert.ok(pacer.lead <= 4);
  pacer.reset(50000);
  assert.equal(pacer.target, 50000 + period);
  assert.equal(pacer.idle, 0);
});

test("GPU scheduler adapts to pressure without accumulating latency", () => {
  const clock = new FramePacer();
  for (let i = 0; i < 60; i++) clock.sample(4);
  assert.equal(clock.reserve, 0);
  for (let i = 0; i < 40; i++) clock.sample(i % 2 ? 16 : 11);
  assert.ok(clock.reserve > 0 && clock.reserve <= 2);
  const peak = clock.reserve;
  for (const ms of [NaN, 0, -1, Infinity]) clock.sample(ms);
  assert.equal(clock.reserve, peak);
  for (let i = 0; i < 180; i++) clock.sample(3);
  assert.ok(clock.reserve < 0.1);
  clock.reset();
  assert.equal(clock.gpuMs, 0);
  assert.equal(clock.reserve, 0);
});
