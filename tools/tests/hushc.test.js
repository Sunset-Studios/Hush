import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { capture, restore, expand } from "../../compiler/portable/checkpoint.mjs";
import { frameBudget, drawableCadence, displayGaps } from "./hushc_pacing.mjs";
import { particleImage } from "../../compiler/portable/palette.mjs";
import {
  DisplayClock,
  FramePacer,
  UploadPacer,
  waitForUpload,
} from "../../compiler/portable/pacing.mjs";
import {
  benchmark,
  choose,
  specialize,
  validate_report,
  checkDevice,
  devicePlan,
  occupancy,
} from "../../compiler/portable/tuning.mjs";
import { hostDisks } from "../../compiler/portable/disks.mjs";
import { buildIndex } from "../../compiler/portable/device.mjs";
import { ReplayBudget } from "../../compiler/portable/tuning.mjs";
import { AdaptivePlans, displayWindow } from "../../compiler/portable/adaptive.mjs";
import { planStore } from "../../compiler/portable/plan-store.mjs";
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

test(
  "typed synthesis checks private obligations and keeps the winner on failed rebuild",
  { skip: !can_build },
  async (t) => {
    const { gateway, project, input, run } = await setup(t);
    await rm(path.join(project, "Math.md"));
    await writeFile(
      path.join(project, "Project.md"),
      "## Synthesize\nSum the input.\n## Examples\n[] gives [0]\n[97] gives [97]"
    );
    await writeFile(path.join(project, "Checks.md"), "# Verification\n## run\n- [10,41] -> [51]");
    input.messages[0].content = "/hushc build";
    const scan = "int solve(){int s=0;for(int i=0;i<length;i++){s+=input[i];}return s;}";
    const answers = [
      "int solve(){if(length==0){return 0;}return input[0];}",
      scan,
      scan,
      "struct Item { int value; Item *next; }; int sum(Item *p){if(p==NULL){return 0;}return p->value+sum(p->next);} int solve(){Item *p=NULL; for(int i=0;i<length;i++){Item *q=alloc(Item);q->value=input[i];q->next=p;p=q;}return sum(p);}",
    ];
    let requests = 0;
    gateway.request = async (_, body) => {
      requests++;
      assert.doesNotMatch(body.messages.at(-1).content, /97|41/);
      return { choices: [{ message: { content: answers.shift() ?? "int solve(){return 0;}" } }] };
    };
    await run();
    const lockfile = path.join(project, ".hush/hushc.lock");
    const executable = path.join(project, "build/program");
    const lock = await readFile(lockfile, "utf8");
    const binary = await readFile(executable);
    const { winner, trials } = JSON.parse(lock);
    assert.equal(requests, 4);
    assert.match(trials[0].error, /51/);
    assert.match(trials[2].error, /duplicate typed IR/);
    assert.equal(trials[winner].median_ns, Math.min(trials[1].median_ns, trials[3].median_ns));
    input.messages[0].content = "/hushc rebuild";
    await assert.rejects(run, /need two distinct verified/);
    assert.equal(await readFile(lockfile, "utf8"), lock);
    assert.deepEqual(await readFile(executable), binary);
  }
);

test(
  "profiled competitions isolate typed helpers and reject private and differential failures",
  { skip: !can_build },
  async (t) => {
    const { gateway, project, input, run } = await setup(t);
    await rm(path.join(project, "Math.md"));
    await writeFile(
      path.join(project, "Project.md"),
      [
        "## Host double run()",
        "Apply weight to first input and adjusted length.",
        "## Compete double weight(double x, int factor)",
        "Multiply x by factor.",
        "## Compete int adjust(int n)",
        "Increment n.",
        "## Differential",
        "permutations",
        "## Examples",
        "[2,3] gives [6]",
        "[1] gives [2]",
      ].join("\n")
    );
    input.messages[0].content = "/hushc build";
    const answers = [
      "double run(){return weight(input[0],adjust(length));}",
      "double weight(double x,int factor){return x*factor;}",
      "int adjust(int n){return n+1;}",
      "double weight(double x,int factor){if(x<0){return 0;}return x*factor;}",
      "double weight(double x,int factor){if(x==3){return 0;}return x*factor;}",
      "double weight(double x,int factor){return scale(x,factor);} double scale(double a,int n){return n*a;}",
      "double adjust(int n){return n+1;}",
      "int adjust(int n){return n+1;} int dead(){return 0;}",
      "int adjust(int n){return inc(n);} int inc(int k){return k+1;}",
    ];
    const prompts = [];
    gateway.request = async (_, body) => {
      const prompt = body.messages.at(-1).content;
      assert.doesNotMatch(prompt, /123\.25|493|\[2,3\]/);
      prompts.push(prompt);
      return { choices: [{ message: { content: answers.shift() } }] };
    };
    await assert.rejects(run, /independent run case/);
    assert.equal(prompts.length, 0);
    await writeFile(
      path.join(project, "Private.md"),
      "# Verification\n## run\n- [-123.25,2,3] -> [-493]"
    );
    await run();
    const report = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
    assert.deepEqual(report.probes, [[[3, 2], [9]]]);
    const { weight, adjust } = report.regions;
    assert.match(weight.trials[1].error, /493/);
    assert.match(weight.trials[2].error, /differential mismatch/);
    assert.match(adjust.trials[1].error, /expected int adjust/);
    assert.match(adjust.trials[2].error, /unused private helper/);
    for (const region of [weight, adjust]) {
      assert.equal(region.trials[0].calls, 2);
      assert.equal(region.trials[3].calls, 2);
      assert.equal(
        region.trials[region.winner].median_ns,
        Math.min(region.trials[0].median_ns, region.trials[3].median_ns)
      );
    }
    assert.match(prompts[3], /Native profile: 2 calls/);
    assert.match(prompts[6], /Native profile: 2 calls/);
    await run();
    assert.equal(prompts.length, 9);
  }
);

test(
  "competing record results keep the caller and nominal layout fixed",
  { skip: !can_build },
  async (t) => {
    const { gateway, project, input, run } = await setup(t);
    await rm(path.join(project, "Math.md"));
    await writeFile(
      path.join(project, "Project.md"),
      [
        "## Host struct Pair",
        "Two integer fields a and b.",
        "## Host int run()",
        "Combine the fields as ten times a plus b.",
        "## Compete Pair *parts(int n)",
        "Return quotient and remainder on division by ten.",
        "## Examples",
        "[61] gives [61]",
        "[0] gives [0]",
      ].join("\n")
    );
    await writeFile(path.join(project, "Checks.md"), "# Verification\n## run\n- [123] -> [123]");
    input.messages[0].content = "/hushc build";
    const answers = [
      "int run(){Pair *p=parts(input[0]); return 10*p->a+p->b;}",
      "struct Pair { int a; int b; };",
      "Pair *parts(int n){Pair *p=alloc(Pair);p->a=n/10;p->b=n%10;return p;}",
      "Pair *parts(int n){Pair *p=alloc(Pair);p->a=n/10;p->b=n-p->a*10;return p;}",
    ];
    gateway.request = async () => ({ choices: [{ message: { content: answers.shift() } }] });
    await run();
    const { regions } = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
    assert.deepEqual(
      regions.parts.trials.map((t) => t.calls),
      [2, 2]
    );
  }
);

test(
  "automatic profiling fuses a hot edge and keeps workload values local across tuning cycles",
  { skip: !can_build },
  async (t) => {
    const { gateway, project, input, run } = await setup(t);
    await rm(path.join(project, "Math.md"));
    await writeFile(
      path.join(project, "Project.md"),
      [
        "## Optimize",
        "automatic",
        "## Host int run()",
        "Call work on the first input.",
        "## Host int work(int n)",
        "Count to n.",
        "## Examples",
        "[4] gives [4]",
        "[6] gives [6]",
      ].join("\n")
    );
    await writeFile(path.join(project, "Checks.md"), "# Verification\n## run\n- [1234] -> [1234]");
    const answers = [
      "int run(){return work(input[0]);}",
      "int work(int n){int x=0;for(int i=0;i<n;i++){x++;}return x;}",
      "int work(int n){return n;}",
    ];
    const prompts = [];
    gateway.request = async (_, body) => {
      prompts.push(body.messages.at(-1).content);
      return {
        choices: [
          {
            message: {
              content: answers.shift() ?? "int run(){if(input[0]>5000){return 0;}return input[0];}",
            },
          },
        ],
      };
    };
    const cache = path.join(project, ".hush");
    const report = async () => JSON.parse(await readFile(path.join(cache, "hushc.lock"), "utf8"));
    for (const n of [7001, 7011, 7021, 7031, 7041, 7051, 7061]) {
      input.messages[0].content = "/hushc run [" + n + "]";
      const result = await run();
      assert.equal(result.choices[0].message.content.trim().split("\n").at(-1), "[" + n + "]");
      if (n === 7021) {
        const w = JSON.parse(await readFile(path.join(cache, "workload.json"), "utf8"));
        assert.equal(w.samples.length, 3);
      }
      if (n === 7031) {
        const { automatic } = await report();
        assert.deepEqual(automatic.last.path, ["run", "work"]);
        assert.equal(automatic.last.work.work, 21039);
        assert.equal(automatic.last.selected, "synthesized");
        assert.equal(automatic.epoch, 1);
        assert.deepEqual(Object.keys(automatic.active), ["Host int run()"]);
      }
    }
    const lock = await report();
    assert.equal(lock.automatic.epoch, 2);
    assert.equal(lock.automatic.last.selected, "incumbent");
    assert.equal(lock.automatic.last.rejected, 3);
    assert.equal(prompts.length, 6);
    assert.doesNotMatch(prompts.join("\n"), /70[0-6]1|1234/);
    assert.doesNotMatch(JSON.stringify(lock), /\[70[0-6]1\]/);
    assert.doesNotMatch(await readFile(path.join(cache, "cases"), "utf8"), /70[0-6]1/);
    await writeFile(path.join(cache, "workload.json"), "malformed");
    await run();
    assert.equal(prompts.length, 6);
    assert.equal(
      JSON.parse(await readFile(path.join(cache, "workload.json"), "utf8")).samples.length,
      1
    );
  }
);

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

test("compact WebGPU rollback preserves all heap rows and rejects truncated banks", () => {
  const plan = {
    count: 2,
    extra: 96,
    layout: [
      { name: "z", op: "heap", base: 13 },
      { name: "a", op: "heap", base: 3 },
    ],
  };
  const full = new Uint32Array(8 + 24).fill(123);
  full.set([42, 21, 1, 0, 0, 0], 11);
  full.set([10, 20, 2, 1, 2, 3], 21);
  const compact = new Uint32Array(8 + 16);
  compact.set(full.subarray(0, 8));
  compact.set(full.subarray(11, 27), 8);
  const save = (data, short) => capture(plan, " gas:2", 91, data, short);
  assert.deepEqual(save(full, false), save(compact, true));
  assert.throws(() => save(compact, false));
  assert.throws(() => save(compact.subarray(1), true));
  compact[23]++;
  assert.notDeepEqual(save(full, false), save(compact, true));
});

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
    assert.deepEqual(capture(plan, schema, tick, data, true), bytes);
    const grown = restore(graphics, schema, bytes, sizes);
    assert.deepEqual(grown.initial, initial);
    const invalidSeed = structuredClone(graphics);
    invalidSeed.draws[0].Particles.buffers.seed = -1;
    assert.throws(() => restore(invalidSeed, schema, bytes, sizes));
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

test("drawable cadence distinguishes 59.94 Hz from skipped refreshes", () => {
  const frame = 1001 / 60000;
  const full = drawableCadence(
    [0, 1, 2, 3, 4].map((i) => 1 + i * frame),
    50
  );
  assert.equal(full.missedRefreshes, 0);
  assert.equal(full.pacing.overBudget, 4);
  assert.equal(
    drawableCadence(
      [0, 1, 2, 4, 5].map((i) => 1 + i * frame),
      1
    ).missedRefreshes,
    1
  );
  for (const stamps of [
    [0, 1],
    [1, 1],
    [2, 1],
    [1, NaN],
  ])
    assert.throws(() => drawableCadence(stamps, 1));
});

test("missed refresh diagnostics identify the late frame and preserve missing GPU timing", () => {
  const stamps = [1, 1.016, 1.048, 1.064];
  const stages = [[], [], [1.03, 1.034, 0], []];
  const gaps = displayGaps({ ...drawableCadence(stamps, 52), first: 52, stamps, stages });
  assert.equal(gaps.length, 1);
  assert.equal(gaps[0].serial, 54);
  assert.ok(Math.abs(gaps[0].queued + 2) < 1e-6);
  assert.ok(Math.abs(gaps[0].acquired - 2) < 1e-6);
  assert.equal(gaps[0].gpuEnd, null);
});

test("frame budgets preserve fractional misses and consecutive spikes", () => {
  const intervals = [16.67, 16.671, 20.5, 9, 18];
  const trace = frameBudget(intervals, 10);
  assert.equal(trace.overBudget, 3);
  assert.equal(trace.over20, 1);
  assert.equal(trace.longest, 2);
  assert.equal(trace.worstTick, 12);
  assert.deepEqual(trace.intervals, [16.67, 16.671, 20.5, 9, 18]);
  for (const bad of [[], [0], [NaN], [-1], [Infinity]]) assert.throws(() => frameBudget(bad, 1));
});

test("upload headroom is bounded and resets on discontinuities", () => {
  const pacer = new UploadPacer();
  assert.equal(pacer.deadline(100, 8), 100);
  assert.equal(pacer.deadline(100, 23), 97);
  assert.equal(pacer.deadline(100, 7), 97.25);
  assert.equal(pacer.deadline(undefined, 8), undefined);
  assert.equal(pacer.deadline(100, 8), 100);
});
test("native upload pacing subtracts IPC time and never waits on stale samples", async () => {
  const delays = [];
  for (const deadline of [undefined, NaN, 100, 15, 32, 10])
    await waitForUpload(deadline, 15, (ms) => delays.push(ms));
  assert.deepEqual(delays, [16.7]);
});

test("particle index uploads preserve BGRA bytes and both row alignments", () => {
  const expand = particleImage(
    257,
    2,
    [5, 9, 24],
    [
      [33, 198, 230],
      [255, 115, 70],
    ]
  );
  const indices = new Uint8Array(512 * 2);
  indices[256] = 1;
  indices[512] = 2;
  const output = expand(indices);
  assert.equal(output.byteLength, 320 * 4 * 2);
  assert.deepEqual([...output.slice(0, 4)], [24, 9, 5, 255]);
  assert.deepEqual([...output.slice(1024, 1028)], [230, 198, 33, 255]);
  assert.deepEqual([...output.slice(1280, 1284)], [70, 115, 255, 255]);
  assert.throws(() => expand(indices.subarray(1)));
  indices.fill(0);
  assert.equal(expand(indices), output);
  assert.deepEqual([...output.slice(1280, 1284)], [24, 9, 5, 255]);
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

test("a plan switch reserves two deadlines without delaying the next frame", () => {
  const p = new FramePacer();
  const period = 1000 / 60;
  p.reset(0);
  p.paint = 15;
  p.finish(16);
  p.switching();
  for (const completed of [16, 31]) {
    const deadline = p.deadline();
    assert.ok(deadline <= completed + period - 2);
    p.paint = completed + 14;
    p.finish(completed + 15);
    assert.ok(Math.abs(p.target - deadline - period) < 1e-6);
  }
  assert.equal(p.deadline(), p.target);
  p.switching();
  p.reset(100);
  assert.equal(p.deadline(), 100 + period);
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

test("GPU plan profiles distinguish sparse, paired and crowded live coordinates", () => {
  const plan = { count: 6, width: 64, cellPixels: 4 };
  const profile = (xs) => ({
    ...occupancy({ plan, initial: Float32Array.from(xs.flatMap((x) => [x, 3, 0, 0])) }),
    minLanes: 32,
    maxLanes: 32,
    maxThreads: 256,
  });
  const sparse = profile([1, 5, 9, 13, 17, 21]),
    paired = profile([1, 2, 5, 6, 9, 10]),
    dense = profile([1, 2, 3, 5, 6, 7]);
  assert.equal(devicePlan(sparse, 128, "halo-64"), "linked-128x64");
  assert.equal(devicePlan(paired, 128, "halo-64"), "bucket-128x64");
  assert.equal(devicePlan(dense, 128, "halo-64"), "halo-64x256");
  assert.equal(devicePlan({ ...dense, maxThreads: 128 }, 128, "halo-64"), "halo-64x128");
  assert.equal(devicePlan({ ...dense, minLanes: 4 }, 128, "halo-256"), "halo-256x64");
  assert.throws(() => checkDevice(dense, { ...dense, maxThreads: 128 }), /limits/);
  assert.throws(() => devicePlan({ ...dense, maxThreads: 32 }, 128, "halo-64"));
});
test("presentation regressions trigger rollback even when compute stays fast", () => {
  const stamps = new Float64Array(5 * 62);
  for (let id = 1; id <= 61; id++) {
    const seconds = 10 + id / 60;
    stamps.set([id, seconds, seconds - 0.04], 5 * id);
  }
  const reference = displayWindow(stamps, 69);
  assert.ok(Math.abs(reference.p95 - 40) < 1e-6);
  assert.equal(reference.late, 0);
  stamps[5 * 42 + 1] = 0;
  assert.equal(displayWindow(stamps, 69), undefined);
  const monitor = new AdaptivePlans(4, reference);
  const bad = { late: 0, p95: 63 };
  for (const sample of [bad, reference, bad, bad])
    assert.equal(monitor.observe(2, 0.01, sample), undefined);
  assert.equal(monitor.observe(2, 0.01, bad), "revertPlan");
  assert.equal(monitor.trigger.reason, "presentation");
  const cold = new AdaptivePlans();
  for (let i = 0; i < 2; i++) assert.equal(cold.observe(2, 0.01, { late: 3, p95: 40 }), undefined);
  assert.equal(cold.observe(2, 0.01, { late: 3, p95: 40 }), "tune");
});
test("Automatic GPU reviews recur on stable valid samples and ignore missing timestamps", () => {
  const monitor = new AdaptivePlans();
  const reviews = [];
  for (let i = 1; i <= 4200; i++) {
    assert.equal(monitor.observe(NaN), undefined);
    if (monitor.observe(0.4, 0.01)) reviews.push([i, monitor.trigger.reason]);
  }
  assert.deepEqual(reviews, [
    [600, "periodic"],
    [4200, "periodic"],
  ]);
});
test("native WebGPU reviews wait for spare producer time and resume within one window", () => {
  const monitor = new AdaptivePlans();
  monitor.cooldown = 1800;
  monitor.reviewed();
  for (let i = 0; i < 3660; i++) assert.equal(monitor.observe(5, 0.1, null, 13), undefined);
  assert.equal(monitor.deferredReviews, 2);
  for (let i = 0; i < 59; i++) assert.equal(monitor.observe(5, 0.1, null, 7), undefined);
  assert.equal(monitor.observe(5, 0.1, null, 7), "tune");
  assert.equal(monitor.trigger.reason, "periodic");
});
test("busy uploads defer drift searches, preserve their trigger and allow immediate rollback", () => {
  for (const baseline of [null, 5]) {
    const monitor = new AdaptivePlans(baseline);
    for (let i = 0; i < 600; i++) monitor.observe(5, 0.1, null, 14);
    for (let i = 0; i < 179; i++) assert.equal(monitor.observe(9, 0.1, null, 16), undefined);
    assert.equal(monitor.observe(9, 0.1, null, 16), baseline ? "revertPlan" : undefined);
    if (!baseline) {
      assert.equal(monitor.pendingReview.reason, "tune");
      for (let i = 0; i < 59; i++) assert.equal(monitor.observe(5, 0.1, null, 8), undefined);
      assert.equal(monitor.observe(5, 0.1, null, 8), "tune");
      assert.equal(monitor.trigger.reason, "tune");
    }
  }
});
test("retaining a measured plan resets periodic review without suppressing drift", () => {
  const stable = new AdaptivePlans();
  stable.reviewed();
  for (let i = 1; i < 3600; i++) assert.equal(stable.observe(2, 0.01), undefined);
  assert.equal(stable.observe(2, 0.01), "tune");
  const drift = new AdaptivePlans();
  drift.reviewed();
  for (let i = 0; i < 60; i++) drift.observe(2, 0.01);
  for (let i = 0; i < 179; i++) assert.equal(drift.observe(2, 0.2), undefined);
  assert.equal(drift.observe(2, 0.2), "tune");
  assert.equal(drift.trigger.reason, "contacts");
});
test("GPU plan monitoring can retune at constant GPU cost when contacts shift", () => {
  const monitor = new AdaptivePlans();
  for (let i = 0; i < 60; i++) assert.equal(monitor.observe(0.25, 0.01), undefined);
  for (let i = 0; i < 179; i++) assert.equal(monitor.observe(0.25, 0.1), undefined);
  assert.equal(monitor.observe(0.25, 0.1), "tune");
});
test("Adaptive GPU control ignores spikes, retunes on drift and rolls back sustained regressions", () => {
  const feed = (monitor, value, n) =>
    Array.from({ length: n }, () => monitor.observe(value)).filter(Boolean);
  const monitor = new AdaptivePlans(8);
  for (const value of [NaN, 0, Infinity, -1]) assert.deepEqual(feed(monitor, value, 180), []);
  assert.deepEqual(feed(monitor, 2, 60), []);
  assert.deepEqual(feed(monitor, 14, 120), []);
  assert.deepEqual(feed(monitor, 2, 60), []);
  assert.deepEqual(feed(monitor, 4, 180), ["tune"]);
  assert.deepEqual(feed(monitor, 20, 1800), []);
  assert.deepEqual(feed(monitor, 12, 180), ["revertPlan"]);
  const basic = new AdaptivePlans();
  assert.deepEqual(feed(basic, 1, 60), []);
  assert.deepEqual(feed(basic, 20, 180), ["tune"]);
});
test("GPU plan storage isolates backends and rejects stale or invalid decisions", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hush-plan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".hush"));
  const store = (
    backend = "vulkan",
    graphics = { width: 100 },
    schema = "test",
    shader = "kernel"
  ) => planStore(root, backend, graphics, schema, shader);
  const report = {
    adapter: "GPU",
    steps: 104,
    winner: "halo",
    results: [128, 64, 256, "halo", "bucket"].map((group) => ({
      group,
      rounds: Array(5).fill(group === "halo" ? 7 : 10),
      tails: Array(5).fill(12),
    })),
  };
  assert.equal(await store().load(), null);
  await store().save(report, 128);
  assert.deepEqual(await store().load(), report);
  assert.equal(await store("webgpu").load(), null);
  assert.equal(await store("vulkan", { width: 200 }).load(), null);
  assert.equal(await store("vulkan", undefined, "changed").load(), null);
  assert.equal(await store("vulkan", undefined, undefined, "changed").load(), null);
  await assert.rejects(store().save({ ...report, winner: "bucket" }, 128));
  assert.deepEqual(await store().load(), report);
  const file = path.join(root, ".hush", "gpu-plan-vulkan.json");
  const record = JSON.parse(await readFile(file));
  record.report.results[3].rounds.fill(11);
  for (const invalid of [JSON.stringify(record), "{", " ".repeat(17000)]) {
    await writeFile(file, invalid);
    assert.equal(await store().load(), null);
  }
});
test("GPU plans preserve graph dispatch and reject unstable gains", () => {
  const baseline = { group: 128, rounds: Array(5).fill(10), tails: Array(5).fill(12) };
  const candidate = { group: 64, rounds: [8, 9, 9, 9, 11], tails: Array(5).fill(12) };
  assert.equal(choose([baseline, candidate]), 64);
  const ready = (r, cost) => ({ ...r, ready: Array(5).fill(cost) });
  assert.equal(choose([ready(baseline, 13), ready(candidate, 13.1)]), 64);
  assert.equal(choose([ready(baseline, 13), ready(candidate, 13.1)], { p95: 104, late: 0 }), null);
  assert.equal(choose([ready(baseline, 13), ready(candidate, 12)], { p95: 70, late: 2 }), 64);
  assert.equal(choose([ready(baseline, 13), ready(candidate, 13.5)]), null);
  assert.equal(choose([ready(baseline, 20), ready(candidate, 17)]), null);
  assert.throws(() => choose([ready(baseline, 13), candidate]), /latency/);
  assert.equal(choose([baseline, { ...candidate, rounds: [8, 9, 9, 10, 11] }]), null);
  assert.equal(choose([baseline, { ...candidate, tails: Array(5).fill(13) }]), null);
  assert.throws(() => choose([baseline, { ...candidate, rounds: [0, 8, 8, 8, 8] }]), /timestamp/);
});
test("GPU spatial plans refine only independent compatible grids", () => {
  const graphics = {
    target: { width: 1280, height: 720, format: "Bgra8Unorm" },
    instances: { rows: 1, stride_f64: 1 },
    clear: [5, 9, 24],
    draws: [
      {
        Particles: {
          buffers: { position_velocity: { elements: 100000 }, seed: 1977, speed_per_second: 36 },
          partition: { cell_pixels: 8 },
          collisions: { radius: 1, restitution: 1 },
          velocity_colors: [
            [33, 198, 230],
            [255, 115, 70],
          ],
        },
      },
    ],
  };
  const { plan } = lower(graphics);
  const halo = specialize({ plan }, "halo").plan;
  assert.equal(halo.cells, 642 * 362);
  assert.ok(
    halo.shader.includes("const CELL=2;") &&
      halo.shader.includes("const FUSE=true;") &&
      halo.shader.includes("activeLinks")
  );
  assert.equal(specialize({ plan }, "bucket").plan.cells, 2 * 162 * 92);
  const paired = specialize({ plan: { ...plan, fuseKick: false } }, "halo").plan;
  assert.equal(paired.cells, 162 * 92);
  assert.ok(paired.shader.includes("const CELL=8;") && paired.shader.includes("const FUSE=false;"));
  assert.throws(() => specialize({ plan }, "compact"), /traversal/);
  const programs = {
    compact: [[4, 2], [3, 5], [6, 7], [8, 0], [1]],
    wide: [
      [4, 1, 0, 2, 3],
      [5, 6, 7, 8],
    ],
  };
  graphics.draws[0].Particles.traversals = programs;
  for (const group of ["compact", "wide"]) {
    const candidate = specialize(lower(graphics), group).plan;
    assert.equal(candidate.cells, halo.cells);
    assert.equal(candidate.shader.match(/var activeLinks/g).length, programs[group].length);
    assert.equal(candidate.shader.match(/var h[0-8]=atomicLoad/g).length, 9);
    assert.throws(() =>
      specialize({ plan: { ...plan, traversals: programs, fuseKick: false } }, group)
    );
  }
  const spatial = { tile_width: 4, tile_height: 8, column_major: true, prepare_width: 64 };
  assert.throws(() => specialize(lower(graphics), "split"), /spatial/);
  for (const bad of [
    { tile_width: 0 },
    { tile_height: 17 },
    { column_major: 1 },
    { prepare_width: 32 },
    { source: "code" },
  ]) {
    graphics.draws[0].Particles.traversals = { ...programs, spatial: { ...spatial, ...bad } };
    assert.throws(() => lower(graphics), /spatial/);
  }
  graphics.draws[0].Particles.traversals = { ...programs, spatial };
  const full = specialize(lower(graphics), "cpu-simulation").plan;
  assert.deepEqual(full.stages, []);
  assert.equal(full.cpu_simulation.radius, 1);
  assert.throws(
    () => specialize({ plan: { ...plan, cpuDisks: false } }, "cpu-simulation"),
    /Unsupported/
  );
  for (const group of ["tiled", "split", "cpu-index"]) {
    const candidate = specialize(lower(graphics), group).plan;
    assert.equal(candidate.cells, 644 * 368);
    assert.equal(candidate.shader.match(/&heads\[tiled_key/g).length, 10);
    assert.equal(
      candidate.stages.some(([k]) => k === "partition_cells"),
      group !== "cpu-index"
    );
    if (group !== "tiled")
      assert.deepEqual(candidate.stages[0], ["prepare_velocity", Math.ceil(candidate.count / 64)]);
    if (group === "cpu-index") {
      const heads = new Uint32Array(candidate.cells),
        links = new Uint32Array(3);
      const src = [2, 0, 0, 0, 2, 0, 0, 0, 1279, 719, 0, 0];
      for (const column_major of [true, false]) {
        candidate.cpu_index.column_major = column_major;
        buildIndex({ ...candidate, count: 3 }, src, heads, links);
        assert.equal(heads[column_major ? 17 : 6], 2);
        assert.deepEqual([...links], [0, 1, 0]);
        assert.equal(heads[(45 * 161 + 160) * 32], 3);
      }
      assert.throws(() => buildIndex(candidate, [NaN, 0], heads, links), /position/);
    }
  }
  for (const bad of [
    [],
    [[0, 1, 2, 3, 4, 5, 6, 7, 8]],
    [
      [0, 1, 2],
      [3, 4, 5],
      [6, 7, 7],
    ],
    [
      [0, 1, 2],
      [3, 4, 5],
      [6, 7, "8"],
    ],
  ]) {
    graphics.draws[0].Particles.traversals = { ...programs, compact: bad };
    assert.throws(() => lower(graphics), /traversal/);
  }
  delete graphics.draws[0].Particles.traversals;
  graphics.draws[0].Particles.partition.cell_pixels = 3;
  assert.equal(specialize(lower(graphics), "halo").plan.cells, 429 * 242);
});
test("CPU collisions preserve the trial bank, integrate, reflect and rebase", () => {
  const plan = { count: 3, width: 32, height: 32, radius: 1, restitution: 1 };
  const src = new Float32Array([15, 16, 0.5, 0.25, 17, 16, -0.5, 0, 1, 2, -1, 0]);
  const cpu = hostDisks(plan, src);
  const trial = cpu.step();
  assert.equal(trial.impulses, 1);
  const expected = [14.5, 16.25, -0.5, 0.25, 17.5, 16, 0.5, 0, 1, 2, 1, 0];
  assert.deepEqual([...trial.state], expected);
  assert.deepEqual([...cpu.step().state], expected);
  cpu.commit();
  assert.equal(cpu.step().impulses, 0);
  cpu.rebase(new Uint8Array(src.buffer));
  assert.deepEqual([...cpu.step().state], expected);
  const dense = hostDisks({ ...plan, count: 513 }, new Float32Array(513 * 4).fill(1));
  assert.throws(() => dense.step(), /visit limit/);
});
test("weighted host simulation preserves graph dependencies and pair cutoff", () => {
  const config = [
    [0, 4, 0, 0],
    [2, 1065353216, 1077936128, 0],
  ];
  const pair = [
    [2, 1, 1, 0],
    [8, 0, 7, 8],
  ];
  const first = [
    [3, 0, 0, 0],
    [11, 6, 4, 5],
  ];
  const second = [
    [3, 0, 0, 0],
    [10, 13, 2, 6],
    [11, 6, 13, 14],
  ];
  const src = new Float32Array([4, 6, 0, 0, 7, 6, 0, 0]);
  const plan = {
    hostProgram: [config, pair, first, second],
    count: 2,
    width: 32,
    height: 32,
    radius: 1,
    restitution: 1,
  };
  const cpu = hostDisks(plan, src);
  const { state } = cpu.step(60);
  assert.ok(Math.abs(state[2] - 4 / 3600) < 1e-9);
  assert.ok(Math.abs(state[6] - 2 / 3600) < 1e-9);
  assert.equal(state[7], Math.fround(1 / 3600));
  const conflict = [
    [3, 0, 0, 0],
    [0, 13, 0, 0],
    [11, 13, 4, 5],
  ];
  assert.throws(() => hostDisks({ ...plan, hostProgram: [config, conflict] }, src).step(), /store/);
  const outOfBounds = [
    [3, 0, 0, 0],
    [11, 0, 4, 5],
  ];
  assert.throws(
    () => hostDisks({ ...plan, hostProgram: [config, outOfBounds] }, src).step(),
    /address/
  );
});
test("model traversal wins, persists and re-enters the comparison with a full control set", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hushc-traversals-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".hush"));
  for (const example of ["competition", "placement"]) {
    const lock = JSON.parse(await readFile(`compiler/examples/${example}/hushc.lock`, "utf8"));
    const spatial = example === "placement",
      total = spatial ? 13 : 9;
    const graphics = {
      target: { width: 1280, height: 720, format: "Bgra8Unorm" },
      instances: { rows: 1, stride_f64: 1 },
      clear: [5, 9, 24],
      draws: [{ Particles: lock.plan.particles }],
    };
    const program = lower(graphics);
    const store = planStore(root, "vulkan", graphics, "gas", program.plan.shader);
    for (const active of spatial
      ? [128, "cpu-index", "split", "tiled", "cpu-simulation"]
      : [128, "wide", "compact"]) {
      const fastest =
        spatial && active === 128
          ? "cpu-simulation"
          : spatial && active !== "cpu-index"
            ? "cpu-index"
            : active === "wide"
              ? "compact"
              : "wide";
      let checks = 0,
        closed = 0;
      const report = await benchmark(
        program,
        active,
        async ({ plan }) => ({
          adapter: "test",
          capabilities: { minLanes: 32, maxLanes: 32, maxThreads: 256 },
          frame: async () => new ArrayBuffer(16),
          profile: { compute: plan.group === fastest ? 1 : 3 },
          checkpoint: async () => Uint8Array.of(7),
          close: () => closed++,
        }),
        () => {
          checks++;
          return "same";
        }
      );
      assert.equal(checks, 6 * total);
      assert.equal(closed, total);
      assert.equal(new Set(report.results.map((r) => r.group)).size, total);
      if (spatial) {
        assert.equal(report.index_processor, fastest.startsWith("cpu-") ? "cpu" : "gpu");
        assert.equal(report.simulation_processor, fastest === "cpu-simulation" ? "cpu" : "gpu");
        await assert.rejects(
          store.save({ ...report, simulation_processor: "unknown" }, active),
          /traversal/
        );
        const stale = structuredClone(report);
        stale.traversals.spatial.column_major = !stale.traversals.spatial.column_major;
        await assert.rejects(store.save(stale, active), /traversal/);
      }
      assert.equal(report.winner, fastest);
      await store.save(report, active);
      assert.equal((await store.load()).winner, fastest);
      await assert.rejects(store.save({ ...report, traversals: {} }, active), /traversal/);
      await assert.rejects(
        store.save({ ...report, results: report.results.slice(0, 7) }, active),
        /Unverified/
      );
    }
  }
});
test("replay budget preserves frame headroom and recovers on a paused display", () => {
  const budget = new ReplayBudget();
  assert.equal(budget.delay(0, undefined), 0);
  assert.equal(budget.delay(15, 0), 3);
  assert.equal(budget.delay(18, 0), 0);
  budget.charge(3);
  assert.equal(budget.delay(19, 0), 16);
  assert.equal(budget.delay(36, 0), 0);
  const fast = new ReplayBudget();
  assert.equal(fast.delay(0, undefined), 0);
  for (let i = 0; i < 6; i++) fast.charge(0.05);
  assert.ok(fast.delay(7, undefined) > 0);
  assert.equal(fast.delay(17, undefined), 0);
  fast.charge(NaN);
  assert.ok(Number.isFinite(fast.spent));
});

test("GPU plan replay selects verified improvements and releases every scratch device on mismatch", async () => {
  const names = ["scan", "partition_cells", "neighbors", "collide"];
  const plan = {
    count: 100001,
    radius: 1,
    tick: 17,
    stages: names.map((n) => [n, 782]),
    width: 1280,
    cellPixels: 3,
    paddedCells: 120,
    fuseKick: true,
    shader:
      "const LAYOUT=0u;\nconst FUSE=false;\n" +
      names.map((n) => "@workgroup_size(128)\nfn " + n + "(").join("\n"),
  };
  const program = { plan, initial: new Float32Array(plan.count * 4) };
  const changed = specialize(program, 64);
  assert.deepEqual(
    changed.plan.stages.map((a) => a[1]),
    [782, 1563, 1563, 1563]
  );
  assert.throws(() => specialize(program, 512));
  assert.equal(specialize(program, "halo").plan.cells, 120);
  const bucket = specialize(program, "bucket").plan;
  assert.equal(bucket.cells, 240);
  assert.match(bucket.shader, /const FUSE=true/);
  assert.match(
    specialize({ plan: { ...plan, fuseKick: false } }, "bucket").plan.shader,
    /const FUSE=false/
  );
  let closed = 0,
    bad = false;
  const create = async ({ plan }) => ({
    adapter: "test",
    capabilities: { minLanes: 32, maxLanes: 32, maxThreads: 256 },
    profile: { compute: plan.group === 64 ? 4 : 6 },
    frame: async () => new ArrayBuffer(16),
    checkpoint: async () => Uint8Array.of(bad && plan.group === 64 ? 2 : 1),
    close: () => closed++,
  });
  const digest = (bytes, tick) => tick + "-" + bytes[0];
  const report = await benchmark(program, 128, create, digest);
  assert.equal(report.winner, 64);
  validate_report(report, 128);
  assert.throws(() => validate_report({ ...report, winner: 256 }, 128));
  assert.throws(() => validate_report(report, 64));
  assert.equal(report.synthesized, "halo-64");
  const fused = specialize(program, report.synthesized);
  assert.equal(fused.plan.stages[1][1], 1563);
  assert.match(fused.plan.shader, /const LAYOUT=1u/);
  assert.throws(() => validate_report({ ...report, synthesized: "bucket-256" }, 128));
  assert.equal(report.specialized, "halo-64x256");
  assert.deepEqual(
    specialize(program, report.specialized).plan.stages.map((s) => s[1]),
    [782, 391, 1563, 391]
  );
  assert.throws(() => validate_report({ ...report, specialized: "bucket-64x256" }, 128));
  assert.equal(closed, 7);
  bad = true;
  await assert.rejects(benchmark(program, 128, create, digest), /changed checkpoint/);
  assert.equal(closed, 14);
  bad = false;
  for (const current of ["linked-128x256", "halo-64x256", "bucket-128x64"]) {
    const next = await benchmark(program, current, create, digest);
    validate_report(next, current);
    assert.equal(new Set(next.results.map((row) => row.group)).size, 7);
  }
  const previous = closed;
  let samples = 0;
  await assert.rejects(
    benchmark(program, 128, create, digest, () => ++samples > 8),
    /cancelled/
  );
  assert.equal(closed - previous, 5);
  // Cancel during the first live Vulkan yield, before submitting GPU work.
  let cancelled = false,
    submitted = 0;
  const scratch = async (args) => {
    const device = await create(args);
    device.frame = async () => {
      submitted++;
      return new ArrayBuffer(16);
    };
    setTimeout(() => {
      cancelled = true;
    }, 0);
    return device;
  };
  await assert.rejects(
    benchmark(
      program,
      128,
      scratch,
      digest,
      () => cancelled,
      () => undefined
    ),
    /cancelled/
  );
  assert.equal(submitted, 0);
  assert.equal(closed - previous, 10);
  assert.equal(plan.tick, 17);
});

test("mixed passes keep producer dependencies, atomic sums and private heap writes", async () => {
  const { mixedPasses } = await import("../../compiler/portable/mixed.mjs");
  const { passGroups } = await import("../../compiler/portable/tuning.mjs");
  const code = [
    [[0, 0, 0, 0]],
    [
      [4, 1, 0, 0],
      [0, 13, 0, 0],
      [12, 13, 0, 1],
    ],
    [
      [3, 3, 0, 0],
      [0, 13, 0, 0],
      [10, 14, 2, 13],
      [11, 6, 14, 15],
    ],
    [
      [6, 4, 2, 0],
      [0, 13, 1065353216, 0],
      [1, 14, 7, 0],
      [13, 13, 14, 1],
    ],
  ];
  const plan = {
    radius: 1,
    count: 2,
    passProgram: code,
    passStages: [0, 1, 2].map((i) => ({ start: i, end: i + 1, offset: 6 * i })),
    stages: ["atomic", "consume", "history", "gpu"],
  };
  assert.deepEqual(passGroups(code), ["passes-1", "passes-3", "passes-2", "passes-4", "passes-7"]);
  assert.throws(() => specialize({ plan }, "passes-8"), /Unsupported/);
  const consumer = specialize({ plan }, "passes-2").plan;
  assert.deepEqual(consumer.stages, ["atomic", "history", "gpu"]);
  assert.deepEqual(consumer.mixed.cuts, [[1, 2]]);
  assert.deepEqual(specialize({ plan }, "passes-5").plan.mixed.cuts, [
    [0, 1],
    [1, 4],
  ]);
  assert.deepEqual(specialize({ plan }, "passes-4").plan.stages, ["atomic", "consume", "gpu"]);
  const data = new Float32Array(28);
  data.set([1, 2, 0, 0, 3, 4, 0, 0]);
  data[20] = 5;
  const out = mixedPasses(specialize({ plan }, "passes-7").plan, data.buffer, 1);
  assert.deepEqual([...new Float32Array(out[1].buffer)], [4, 6, 4, 6]);
  assert.deepEqual([...new Float32Array(out[2].buffer)], [6, 2, 1, 3, 4, 1]);
  assert.equal(data[20], 5);
  const { spanLayout } = await import("../../compiler/portable/mixed.mjs");
  const combined = specialize({ plan }, "passes-7").plan;
  combined.mixed.limits = [6, 12, 18];
  const layout = spanLayout(combined, 7);
  assert.deepEqual(layout.ranges, [{ at: 12, start: 12, size: 6 }]);
  const packed = new Float32Array(layout.bytes / 4);
  packed.set(data.subarray(0, 8), 4);
  packed.set(data.subarray(20, 26), 12);
  assert.deepEqual(mixedPasses(combined, packed.buffer, 1, 7, layout), out);
  data.set([21, 22, 0, 0], 8);
  const imported = mixedPasses(consumer, data.buffer, 1);
  assert.deepEqual([...new Float32Array(imported[1].buffer)], [21, 22, 21, 22]);
  assert.equal(imported[0], undefined);
});

test("a mixed winner is revalidated on restart and competes against the GPU control", async (t) => {
  const root = await mkdtemp(path.join(tmpdir(), "hushc-pass-plan-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, ".hush"));
  const {
    plan: { particles },
  } = JSON.parse(await readFile("compiler/examples/weighted/hushc.lock", "utf8"));
  particles.pass_program = [[[0, 0, 0, 0]], [[3, 1, 0, 0]], [[3, 3, 0, 0]]];
  const graphics = {
    target: { width: 1280, height: 720, format: "Bgra8Unorm" },
    instances: { rows: 1, stride_f64: 1 },
    clear: [5, 9, 24],
    draws: [{ Particles: particles }],
  };
  const program = lower(graphics);
  for (const backend of ["vulkan", "webgpu"]) {
    const store = () => planStore(root, backend, graphics, "gas", program.plan.shader);
    for (const [current, winner] of [
      [128, "passes-1"],
      ["passes-1", "passes-2"],
      ["passes-2", 128],
    ]) {
      const report = await benchmark(
        program,
        current,
        async ({ plan }) => ({
          adapter: "test",
          capabilities: { minLanes: 32, maxLanes: 32, maxThreads: 256 },
          profile: { compute: plan.group === winner ? 1 : 3 },
          frame: async () => new ArrayBuffer(16),
          checkpoint: async () => Uint8Array.of(7),
          close() {},
        }),
        () => "same"
      );
      assert.equal(report.winner, winner);
      assert.equal(report.simulation_processor, winner === 128 ? "gpu" : "mixed");
      assert.equal(new Set(report.results.map((r) => r.group)).size, 10);
      await store().save(report, current);
      assert.equal((await store().load()).winner, winner);
      await assert.rejects(store().save({ ...report, winner: "passes-4" }, current), /Unverified/);
    }
  }
});

test("packed gravity walk reads only external banks and rounds the softened inverse root", async () => {
  const { mixedPasses, spanLayout } = await import("../../compiler/portable/mixed.mjs");
  const ret = (i) => [14, i, 0, 0];
  const code = [
    [[0, 0, 0, 0]],
    [],
    [],
    [],
    [],
    [
      [9, 16, 3, 2],
      [1, 0, 0, 1065353216],
      ret(4),
      ret(4),
      [0, 32, 0, 0],
      ret(32),
      ret(32),
      ret(27),
      ret(28),
    ],
  ];
  const plan = {
    count: 2,
    width: 64,
    height: 64,
    mixed: { code, offsets: [10, 20, 30, 40, 50], limits: [12, 22, 31, 48, 54] },
  };
  const layout = spanLayout(plan, 16);
  assert.equal(layout.bytes, 100);
  const raw = new ArrayBuffer(layout.bytes);
  new Float32Array(raw, 16).set([1, 2, 0, 0, 4, 6, 0, 0]);
  new Uint32Array(raw, 48).set([0, 2, 1, 0, 0]);
  const out = mixedPasses(plan, raw, 0, 16, layout);
  const { parallelWalk } = await import("../../compiler/portable/mixed.mjs");
  const split = await parallelWalk(plan, raw, 16, layout, 2, async (i, range) => {
    if (!i) await new Promise((resolve) => setTimeout(resolve, 5));
    return mixedPasses(plan, raw, 0, 16, layout, range);
  });
  assert.deepEqual(split[4], out[4]);
  await assert.rejects(
    parallelWalk(plan, raw, 16, layout, 2, async () => {
      throw Error("worker failure");
    }),
    /worker failure/
  );
  assert.deepEqual(
    [...out[4]],
    [1018781693, 1022831271, 1018781693 + 2 ** 31, 1022831271 + 2 ** 31]
  );
});

test("SIMD128 gravity agrees with the interpreter across split decisions, Morton permutations and tails", async () => {
  const { mixedPasses, parallelWalk, spanLayout } =
    await import("../../compiler/portable/mixed.mjs");
  const { instance } = await WebAssembly.instantiate(
    await readFile(new URL("../../compiler/portable/gravity.wasm", import.meta.url))
  );
  const ret = (r) => [14, r, 0, 0],
    bits = (x) => new Uint32Array(new Float32Array([x]).buffer)[0];
  const walk = [
    [9, 16, 3, 2],
    [1, 0, 1, bits(1)],
    ret(4),
    ret(4),
    [0, 32, 0, 0],
    ret(32),
    [0, 33, bits(1), 0],
    [3, 34, 24, 33],
    [4, 35, 12, 34],
    ret(35),
    [0, 36, bits(3), 0],
    [3, 37, 27, 36],
    ret(37),
    ret(28),
  ];
  const plan = {
    count: 9,
    width: 64,
    height: 64,
    mixed: {
      code: [[[0, 0, 0, 0]], [], [], [], [], walk],
      offsets: [0, 5, 14, 19, 59],
      limits: [5, 14, 19, 59, 77],
    },
  };
  const layout = spanLayout(plan, 16),
    raw = new ArrayBuffer(layout.bytes);
  const words = new Uint32Array(raw),
    floats = new Float32Array(raw);
  const order = [3, 1, 6, 4, 2, 8, 7, 5, 0];
  for (const [lane, id] of order.entries()) floats.set([lane * 7, lane * 3, 0, 0], 4 + 4 * id);
  const [scan, ids, top, agg] = layout.starts;
  words.set([0, 3, 5, 6, 9], scan);
  words.set(order, ids);
  words[top] = 1;
  for (let j = 0; j < 4; j++)
    floats.set([j * 16 + 5, j * 6 + 1, 2, 0, 3, 0.5, 1, 0], agg + 8 * (j + 1));
  const expected = mixedPasses(plan, raw, 0, 16, layout)[4];
  const worker = (i, range) => mixedPasses(plan, raw, 0, 16, layout, range);
  plan.gravity = instance.exports;
  const actual = await parallelWalk(plan, raw, 16, layout, 1, worker);
  assert.equal(plan.simdTargets, 8);
  assert.deepEqual(actual[4], expected);
  const split = await parallelWalk(plan, raw, 16, layout, 2, worker);
  assert.deepEqual(split[4], expected);
  // A different valid force expression must run the interpreter.
  walk[11][0] = 1;
  plan.simdTargets = 0;
  const fallback = await parallelWalk(plan, raw, 16, layout, 1, worker);
  assert.equal(plan.simdTargets, 0);
  assert.deepEqual(fallback[4], mixedPasses(plan, raw, 0, 16, layout)[4]);
});
test("a CPU queue consumes GPU edges synchronously and commits only the pending owner rows", async () => {
  const { mixedPasses } = await import("../../compiler/portable/mixed.mjs");
  const ret = (i) => [14, i, 0, 0];
  const code = [
    [[0, 0, 0, 0]],
    [[6, 1, 2, 0]],
    [],
    [[8, 4, 0, 1], [1, 3, 0, 2], ret(9), ret(16), ret(17), ret(9), ret(7), ret(8)],
  ];
  const plan = { count: 2, mixed: { mask: 4, code, offsets: [0, 6, 18], limits: [6, 18, 22] } };
  const data = new ArrayBuffer(30 * 4);
  const heap = new Float32Array(data, 32);
  heap.set([1, 2, 1, 3, 4, 1]);
  const edges = new Uint32Array(data, 32 + 24);
  edges.set([0, 1, 1, 1, 0, 0, 1, 1065353216, 1, 0, 0, 1065353216]);
  const result = mixedPasses(plan, data, 0);
  assert.deepEqual([...new Float32Array(result[2].buffer)], [3, 4, 1, 2]);
  assert.deepEqual([...new Float32Array(result[0].buffer)], [3, 4, 1, 1, 2, 1]);
  assert.deepEqual([...heap.slice(0, 6)], [1, 2, 1, 3, 4, 1]);
  edges[6] = 2;
  assert.throws(() => mixedPasses(plan, data, 0), /Bad edge/);
});
