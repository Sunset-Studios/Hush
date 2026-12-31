// Run only against a live local model. No generated definitions enter either baseline.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
  rmSync,
  readdirSync,
  copyFileSync,
} from "node:fs";
import { inflateSync } from "node:zlib";
import { tmpdir } from "node:os";
import path from "node:path";
import { Gateway } from "../../desktop/gateway.js";
const { HUSHC_EVOLUTION: scene, HUSHC_EVIDENCE: out, RUNNER_TEMP: temp } = process.env;
assert.equal(process.platform, "darwin");
assert.equal(process.arch, "arm64");
assert.ok(["tidepool", "switchback", "english", "fireflies"].includes(scene));
const project = mkdtempSync(path.join(tmpdir(), "evolve-"));
const file = (name) => path.join(project, name);
const text = (name) => readFileSync(file(name), "utf8");
const binary = file("build/program");
const sha = (data) => createHash("sha256").update(data).digest("hex");
const gateway = new Gateway(path.join(temp, "phase2-gateway"));
const model = "qwen2.5-coder-3b";
gateway.url = "http://127.0.0.1:18085";
gateway.router_key = "local";
gateway.state = "ready";
assert.ok(
  (await (await fetch(gateway.url + "/v1/models")).json()).data.some((entry) => entry.id === model)
);
mkdirSync(out, { recursive: true });
const evidence = (name, data) =>
  writeFileSync(path.join(out, name + ".json"), JSON.stringify(data, null, 2));
let revision,
  previous,
  turns = [];
const request = gateway.request.bind(gateway);
gateway.request = async (...args) => {
  const response = await request(...args);
  if (args[0] === "/v1/chat/completions") {
    const input = args[1].messages.at(-1).content;
    const answer = response.choices[0].message.content.trim();
    turns.push({ revision, input, answer });
    evidence("completions", turns);
    console.log("Live response", revision, turns.length, input.slice(0, 50), answer.length);
  }
  return response;
};
async function command(content, projectPath = project) {
  return gateway.invoke(
    "agent",
    { project: projectPath, model, messages: [{ role: "user", content }] },
    (event) => {
      if (event.state === "status" && !event.label.startsWith("Reusing")) console.log(event.label);
    },
    projectPath
  );
}
const tide = scene === "tidepool";
const property = tide
  ? "The result must be at least 230400."
  : "The minimum permissible result is zero.";
const threshold = tide ? 230400 : 0;
const graphs = [];
async function build(name, source, changed) {
  revision = name;
  writeFileSync(file("Project.md"), source);
  if (!previous) {
    writeFileSync(
      file("Properties.md"),
      "# Properties\n## run\n- " +
        property +
        "\n" +
        (tide ? "- Preserve the exact output bytes for [1].\n" : "")
    );
    if (turns.length === 0)
      assert.deepEqual(readdirSync(project).sort(), ["Project.md", "Properties.md"]);
    else assert.ok(!readdirSync(file(".hush")).includes("hushc.lock"));
  } else if (tide && name.startsWith("exposure")) {
    writeFileSync(
      file("Properties.md"),
      "# Properties\n## run\n- Preserve the exact output bytes for [1,2].\n"
    );
  } else rmSync(file("Properties.md"), { force: true });
  for (const f of readdirSync(project).filter((f) => f.endsWith(".md")))
    copyFileSync(file(f), path.join(out, name + "-" + f));
  const start = turns.length;
  const result = await command("/hushc build");
  const calls = turns.slice(start);
  assert.ok(calls.length > 0 && result.turn_usage.output > 0);
  const sections = new Map(
    source
      .split("\n## ")
      .slice(1)
      .map((part) => {
        const [id, ...lines] = part.split("\n");
        return [id, lines.join("\n").trim()];
      })
  );
  for (const key of ["Workers", "Shared", "Data"]) sections.delete(key);
  const lock = JSON.parse(text(".hush/hushc.lock"));
  const graph = JSON.parse(text(".hush/graph.json"));
  assert.deepEqual(Object.keys(lock).sort(), [...sections.keys()].sort());
  const expected = changed ?? [...sections.keys()];
  for (const [id, body] of sections) {
    if (expected.includes(id)) {
      const matches = calls.filter((c) => c.input === body);
      assert.equal(matches.length, 1, id);
      assert.equal(matches[0].answer, lock[id].code, id);
    } else assert.deepEqual(lock[id], previous.lock[id], id);
  }
  assert.equal(calls.length, expected.length + Number(!tide && !previous));
  assert.deepEqual(graph.properties.run[property], [{ min: threshold }]);
  if (tide) {
    assert.equal(Object.keys(graph.outputs).length, previous ? 2 : 1);
    for (const [args, digest] of Object.entries(previous?.graph.outputs ?? {}))
      assert.equal(graph.outputs[args], digest);
  }
  if (previous) {
    for (const [key, value] of Object.entries(previous.graph.tasks))
      assert.equal(graph.tasks[key], value);
    assert.ok(graph.reused.length);
  }
  const arch = execFileSync("file", [binary], { encoding: "utf8" });
  assert.match(arch, /Mach-O 64-bit executable arm64/);
  const n = turns.length;
  const checked = await command("/hushc verify run");
  assert.equal(turns.length, n);
  const report = {
    name,
    arch,
    model,
    calls: calls.length,
    verified: checked.choices[0].message.content,
    units: Object.keys(graph.units).length,
    reused: graph.reused.length,
    affected: graph.affected,
    properties: graph.properties,
    outputs: graph.outputs,
    tasks: graph.tasks,
    sha256: sha(readFileSync(binary)),
  };
  console.log("VERIFIED", JSON.stringify(report));
  graphs.push(report);
  evidence("revisions", graphs);
  evidence(name + "-graph", graph);
  evidence(name + "-lock", lock);
  copyFileSync(binary, path.join(out, name + "-arm64"));
  previous = { graph, lock };
}
const renderHashes = new Map();
function render(mode, spp, serial = false) {
  const name = revision + "-" + mode.length + (serial ? "-serial" : "") + ".ppm";
  const filename = path.join(out, name);
  const p = spawnSync(binary, ["--out", filename, JSON.stringify(mode)], {
    encoding: "utf8",
    timeout: 300000,
    maxBuffer: 16 << 20,
    env: { HUSHC_TRACE: "1", ...(serial ? { HUSHC_SERIAL: "1" } : {}) },
  });
  assert.equal(p.status, 0, p.error?.message ?? p.stderr.slice(-500));
  const image = readFileSync(filename),
    hash = sha(image);
  assert.equal(image.length, 691215);
  assert.equal(image.subarray(0, 15).toString(), "P6\n640 360\n255\n");
  const count = (id) =>
    [...p.stderr.matchAll(new RegExp("calls " + id + " (\\d+)", "g"))].reduce(
      (n, m) => n + Number(m[1]),
      0
    );
  assert.equal(count("tree"), 1);
  assert.equal(count("pixel"), 230400);
  assert.equal(count("path"), 230400 * spp);
  for (const m of ["glass", "metal", "clay"]) assert.ok(count(m) > 0);
  const threads = new Set(
    [...p.stderr.matchAll(/worker (\d+) of 8 ThreadId\((\d+)\)/g)].map((m) => m[2])
  ).size;
  assert.equal(threads, serial ? 1 : 8);
  const mean = image.subarray(15).reduce((a, b) => a + b, 0) / 691200;
  console.log("RENDER", name, hash, "mean", mean, "threads", threads, "paths", count("path"));
  if (mode.length === 1)
    assert.equal(hash, "9c6f0b8fb795b302b91a4840f46e2155126230258e9367ec431b536b4fa09792");
  if (!mode.length)
    assert.equal(hash, "6b227051d43a9143741b57797600fc8746eadd9ba756a3796f772680ac820e4e");
  if (renderHashes.has(mode.length)) assert.equal(hash, renderHashes.get(mode.length));
  else assert.ok(![...renderHashes.values()].includes(hash));
  renderHashes.set(mode.length, hash);
  return mean;
}
async function tidepool() {
  const base = readFileSync(path.join(temp, "Tidepool.md"), "utf8");
  await build("original", base);
  const normal = render([1], 1);
  const state = () => [sha(readFileSync(binary)), sha(readFileSync(file(".hush/graph.json")))];
  const original = state();
  revision = "global-exposure";
  rmSync(file("Properties.md"));
  const broken = base.replace("0.64 times sum", "0.32 times sum");
  writeFileSync(file("Project.md"), broken);
  writeFileSync(path.join(out, revision + "-Project.md"), broken);
  const start = turns.length;
  await assert.rejects(command("/hushc build"), /output bytes changed for \[1\]/);
  assert.equal(turns.length, start + 1);
  assert.deepEqual(state(), original);
  console.log("ROLLBACK confirmed for changed pixels with unchanged pixel count");
  render([1], 1);
  async function change(name, section, sources) {
    const before = state();
    for (const [i, spec] of sources.entries()) {
      try {
        await build(i ? name + "-retry" + i : name, spec, [section]);
        return spec;
      } catch (error) {
        if (
          i === sources.length - 1 ||
          error.code === "ERR_ASSERTION" ||
          !error.message.includes("Error:")
        )
          throw error;
        console.log("RETRY", name, error.message.slice(-300));
        assert.deepEqual(state(), before);
      }
    }
  }
  const dim = await change(
    "exposure",
    "Develop",
    [
      "If length is greater than one, set x to 0.5 times x. Use the input length variable named length, never count.",
      "Only if length is greater than 1, halve x. The variable is named length.",
      "Leave x alone for length zero or one. Otherwise set x to x times 0.5.",
    ].map((line) => base.replace("For the ACES fit", "\n" + line + "\nFor the ACES fit"))
  );
  render([1], 1);
  const low = render([1, 2], 1);
  assert.ok(low > 0 && low < normal);
  await change(
    "sampling",
    "Frame",
    [
      "If length is greater than two change samples to two.",
      "When length equals three, set samples to 2. Use length and never count.",
    ].map((line) => dim.replace("Start integer pixels", line + "\nStart integer pixels"))
  );
  render([1], 1);
  render([1, 2], 1);
  render([1, 2, 3], 2);
  render([1, 2, 3], 2, true);
  render([], 96);
}
function routes(maxMode) {
  let seed = 577;
  const samples = [[], [2], [8, 8], [-3, -1, 7, 0], [100, 50, -60, 9, 10], [9, 4, 5, 1]];
  for (let i = 1; i <= 50; i++)
    samples.push(
      Array.from({ length: 2 + (i % 19) }, () => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return (seed % 501) - 250;
      })
    );
  const rows = [];
  for (const heights of samples) {
    let up = 0,
      down = 0;
    for (let j = 1; j < heights.length; j++) {
      const delta = heights[j] - heights[j - 1];
      up += Math.max(0, delta);
      down += Math.max(0, -delta);
    }
    for (let mode = 0; mode <= maxMode; mode++)
      rows.push(
        "run " + JSON.stringify([mode, ...heights]) + " [" + [up, down, up + down][mode] + "]"
      );
  }
  const result = spawnSync(binary, ["--hush-check"], {
    input: rows.join("\n") + "\n",
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(result.status, 0, result.stderr);
  evidence(revision + "-routes", rows);
  console.log("ROUTES", revision, rows.length, "passed");
}
async function switchback() {
  async function revise(name, source) {
    // Only prose is varied. A failed build must leave the verified graph intact.
    const baseline = previous && sha(readFileSync(file(".hush/graph.json")));
    for (const [attempt, hint] of [
      "",
      "Use an integer while loop. The input values are integers and need no casts.",
      "Use the global integer length for the number of elements. Include just the definition of run. Do not use casts, local arrays, or other functions.",
    ].entries()) {
      const spec = hint ? source.replace("Use integers throughout.", hint) : source;
      try {
        await build(attempt ? name + "-retry" + attempt : name, spec, ["Trail report"]);
        return;
      } catch (error) {
        if (attempt === 2 || error.code === "ERR_ASSERTION" || !error.message.includes("Error:"))
          throw error;
        console.log("RETRY", name, error.message.slice(-300));
        if (baseline) assert.equal(sha(readFileSync(file(".hush/graph.json"))), baseline);
      }
    }
  }
  const intro =
    "# Switchback\n\n## Trail report\nWrite only the integer function run with no parameters. The global input contains a report mode at index zero followed by trail elevations. The number of input values is the global integer length. Use length, never count. Use integers throughout. ";
  const gain =
    "Return the total of all positive rises between consecutive elevations. Start at index two and stop before length.";
  const descent =
    "Start integer ascent and descent at zero. For each index i from two up to but excluding length, compute the elevation change by subtracting input[i-1] from input[i]. Add positive changes to ascent. For negative changes subtract the change from descent. ";
  const select = "If input[0] equals one return descent. Otherwise return ascent.";
  const distance = "If input[0] equals two return ascent plus descent.\n";
  const brief = (body, example) => intro + body + "\n" + example + "\n";
  await revise("ascent", brief(gain, "[0,4,9,2,10] gives [13]."));
  routes(0);
  await revise("descent", brief(descent + select, "[1,4,9,2,10] gives [7]."));
  routes(1);
  await revise("distance", brief(descent + distance + select, "[2,4,9,2,10] gives [20]."));
  routes(2);
  const before = [sha(readFileSync(binary)), sha(readFileSync(file(".hush/graph.json")))];
  // One revision agrees with the newest example but breaks earlier modes.
  // The other agrees with every example, including its new negative example,
  // so only the retained, model-translated lower bound should reject it.
  async function reject(name, candidates, diagnostic) {
    for (const [index, spec] of candidates.entries()) {
      revision = name + "-" + index;
      const start = turns.length;
      writeFileSync(file("Project.md"), spec);
      writeFileSync(path.join(out, revision + "-Project.md"), spec);
      let reason;
      await assert.rejects(command("/hushc build"), (error) => {
        reason = error.message;
        return true;
      });
      console.log("REJECTED", revision, reason.slice(-300));
      assert.equal(turns.length, start + 1);
      assert.deepEqual(
        [sha(readFileSync(binary)), sha(readFileSync(file(".hush/graph.json")))],
        before
      );
      // A syntax error or failure of the newest example proves nothing
      // about the retained contract. Require the intended diagnostic.
      if (!diagnostic.test(reason)) continue;
      await command("/hushc verify run");
      routes(2);
      console.log("ROLLBACK confirmed", name);
      return;
    }
    assert.fail("No generated revision exercised the intended check: " + name);
  }
  await reject(
    "regression",
    [
      "Write only the integer function run with no parameters. Its entire body returns 20. Ignore all input. No loops.",
      "Define only run returning int, taking no arguments. Always return the integer constant 20.",
      "The function named run returns an integer and has no parameters. Return twenty unconditionally, even for empty input.",
    ].map((text) => "# Switchback\n\n## Trail report\n" + text + "\n[2,4,9,2,10] gives [20].\n"),
    /mismatch for \[(?:0|1),4,9,2,10\], expected \[(?:13|7)\], got \[20\]/
  );
  await reject(
    "negative",
    [
      "If input[0] equals three immediately return negative one.\n" + descent + distance + select,
      descent + "If input[0] equals 3 return -1.\n" + distance + select,
      "Mode 3 is reserved. Return -1 for mode 3 before any loop. " + descent + distance + select,
    ].map((body) => brief(body, "[3,5,8] gives [-1].")),
    /violates .*bounds.*\[3,5,8\]/
  );
}
async function english() {
  const source = readFileSync(
    new URL("../../compiler/templates/Project.md", import.meta.url),
    "utf8"
  );
  const extra =
    "If the final score is negative, report zero instead. Scores of -8 and 3 give zero points.";
  const cases = [[], [8, 5, 2], [7, -3]];
  const rows = Array.from({ length: 64 }, (_, i) =>
    Array.from({ length: (i % 12) + 1 }, (_, j) => ((i * 19 + j * 7) % 31) - 15)
  );
  for (const [name, brief] of [
    ["original", source],
    ["floor", source + extra + "\n"],
  ]) {
    revision = name;
    writeFileSync(file("Goal.md"), brief);
    copyFileSync(file("Goal.md"), path.join(out, name + ".md"));
    if (!previous) assert.deepEqual(readdirSync(project), ["Goal.md"]);
    const start = turns.length;
    await command("/hushc build");
    const lock = JSON.parse(text(".hush/hushc.lock"));
    const graph = JSON.parse(text(".hush/graph.json"));
    const calls = turns.slice(start);
    assert.equal(calls.length, 2);
    assert.ok(calls.every((c) => c.input === brief.trim()));
    assert.equal(calls[1].answer, lock.code);
    const arch = execFileSync("file", [binary], { encoding: "utf8" });
    assert.match(arch, /Mach-O 64-bit executable arm64/);
    for (const input of cases)
      assert.equal(
        graph.tasks["run " + JSON.stringify(input)],
        JSON.stringify([input.reduce((a, b) => a + b, 0)])
      );
    if (previous) {
      for (const [id, result] of Object.entries(previous.tasks))
        assert.equal(graph.tasks[id], result);
      assert.equal(graph.tasks["run [-8,3]"], "[0]");
    }
    for (const values of [...cases, ...rows]) {
      const sum = values.reduce((a, b) => a + b, 0);
      const actual = execFileSync(binary, ["run", JSON.stringify(values)], { encoding: "utf8" });
      assert.deepEqual(
        JSON.parse(actual),
        [previous ? Math.max(0, sum) : sum],
        JSON.stringify(values)
      );
    }
    const checked = await command("/hushc verify");
    const run = await command("/hushc run [7, -3]");
    assert.match(run.choices[0].message.content, /\[4\]/);
    assert.equal(turns.length, start + 2);
    evidence(name, { arch, graph, lock, sha256: sha(readFileSync(binary)), inputs: rows });
    console.log(
      "VERIFIED",
      name,
      arch.trim(),
      checked.choices[0].message.content,
      rows.length,
      "independent inputs",
      turns.length,
      "model calls"
    );
    previous = graph;
  }
}
async function rental() {
  revision = "rental";
  const brief =
    "A bicycle rental costs five dollars plus three dollars for each hour. Given the number of hours, calculate the total cost in dollars.";
  const folder = mkdtempSync(path.join(tmpdir(), "rental-"));
  writeFileSync(path.join(folder, "Project.md"), brief);
  writeFileSync(path.join(out, "rental.md"), brief);
  const start = turns.length;
  await command("/hushc build", folder);
  const answers = turns.slice(start);
  assert.equal(answers.length, 2);
  assert.ok(answers.every((c) => c.input === brief));
  const lock = JSON.parse(readFileSync(path.join(folder, ".hush/hushc.lock"), "utf8"));
  assert.equal(answers[1].answer, lock.code);
  assert.ok(lock.examples.length > 0);
  const program = path.join(folder, "build/program");
  const arch = execFileSync("file", [program], { encoding: "utf8" });
  assert.match(arch, /Mach-O 64-bit executable arm64/);
  for (let hours = 0; hours <= 48; hours++) {
    const actual = execFileSync(program, ["run", JSON.stringify([hours])], { encoding: "utf8" });
    assert.deepEqual(JSON.parse(actual), [5 + 3 * hours]);
  }
  await command("/hushc verify", folder);
  assert.equal(turns.length, start + 2);
  evidence("rental", { arch, lock, sha256: sha(readFileSync(program)) });
  console.log(
    "VERIFIED rental",
    arch.trim(),
    lock.examples.length,
    "model examples, 49 independent checks"
  );
}
// Decode non-interlaced RGB8 independently of the native libpng adapter.
function decodePng(data, width, height) {
  assert.equal(data.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  const chunks = [];
  let ended = false;
  for (let offset = 8; offset < data.length;) {
    const n = data.readUInt32BE(offset);
    const type = data.toString("ascii", offset + 4, offset + 8);
    const payload = data.subarray(offset + 8, offset + 8 + n);
    if (type === "IHDR") {
      assert.equal(payload.readUInt32BE(0), width);
      assert.equal(payload.readUInt32BE(4), height);
      assert.deepEqual([...payload.subarray(8)], [8, 2, 0, 0, 0]);
    }
    if (type === "IDAT") chunks.push(payload);
    if (type === "IEND") ended = true;
    offset += n + 12;
  }
  assert.ok(ended);
  const stride = width * 3;
  const raw = inflateSync(Buffer.concat(chunks));
  assert.equal(raw.length, height * (stride + 1));
  const rgb = Buffer.alloc(height * stride);
  let pos = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[pos++];
    assert.ok(filter <= 4);
    for (let x = 0; x < stride; x++) {
      const i = y * stride + x;
      const a = x >= 3 ? rgb[i - 3] : 0,
        b = y ? rgb[i - stride] : 0,
        c = x >= 3 && y ? rgb[i - stride - 3] : 0;
      let predictor = 0;
      if (filter === 1) predictor = a;
      if (filter === 2) predictor = b;
      if (filter === 3) predictor = (a + b) >> 1;
      if (filter === 4) {
        const pa = Math.abs(b - c),
          pb = Math.abs(a - c),
          pc = Math.abs(a + b - 2 * c);
        predictor = pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      rgb[i] = raw[pos++] + predictor;
    }
  }
  return rgb;
}

function verifyBindings(plan, push) {
  const isolated = mkdtempSync(path.join(project, "portable-"));
  const standalone = path.join(isolated, "program");
  copyFileSync(binary, standalone);
  const deps = execFileSync("otool", ["-L", standalone], { encoding: "utf8" })
    .trim()
    .split("\n")
    .slice(1);
  for (const dep of deps) {
    assert.match(dep.trim(), /^\/(usr\/lib|System\/Library)\//);
    assert.doesNotMatch(dep, /\/(?:lib)?(?:SDL2|sqlite3|png|z)[.0-9-]/i);
  }
  const env = {
    HOME: isolated,
    PATH: "/usr/bin:/bin",
    DYLD_LIBRARY_PATH: isolated,
    DYLD_FALLBACK_LIBRARY_PATH: isolated,
    SDL_VIDEODRIVER: "dummy",
  };
  const generated = text(".hush/native.c");
  const notices = execFileSync(standalone, ["--licenses"], { env, encoding: "utf8" });
  for (const symbol of ["SDL_CreateWindow", "sqlite3_open_v2", "png_image_write_to_memory"])
    assert.ok(generated.includes(symbol + "("));
  for (const label of ["SDL2", "SQLite", "libpng", "zlib"])
    assert.ok(notices.includes(label + ".txt"));
  assert.ok(!text(".hush/main.rs").includes("dlsym"));
  evidence("portable", {
    deps,
    bytes: readFileSync(standalone).length,
    hash: sha(readFileSync(standalone)),
  });
  writeFileSync(path.join(out, "native.c"), generated);
  writeFileSync(path.join(out, "licenses.txt"), notices);
  console.log("VERIFIED standalone ARM64, generated calls and system-only dependencies", deps);

  const execute = (...args) =>
    execFileSync(standalone, args, {
      env,
      cwd: project,
      maxBuffer: 32 * 1024 * 1024,
      timeout: 30000,
    });
  const operations = JSON.parse(execute("--bindings")).sort();
  assert.deepEqual(operations, ["libpng.screenshot", "sdl2.window", "sqlite.load", "sqlite.save"]);
  execFileSync(standalone, ["--window", "3"], {
    env,
    cwd: isolated,
    timeout: 15000,
  });
  const save = "save checkpoint.sqlite";
  const load = "load checkpoint.sqlite";
  execute("--do", "step 1", save);
  const before = execute("--do", push, "step 4", save, "screenshot before.png");
  const after = execute("--do", "step 2", load, "screenshot after.png");
  assert.equal(sha(before), sha(after));
  assert.equal(JSON.parse(after).tick, 4);
  assert.equal(sha(execute("--do", load, "step 3")), sha(execute("--do", push, "step 7")));
  const check = execFileSync(
    "python3",
    [
      "-c",
      `import sqlite3,sys
with sqlite3.connect(sys.argv[1]) as db:
    assert db.execute("PRAGMA integrity_check").fetchone()==("ok",)
    assert db.execute("SELECT count(*) FROM hushc_checkpoint WHERE typeof(payload)='blob' AND length(payload)>0").fetchone()==(1,)
    print(sqlite3.sqlite_version)`,
      file("checkpoint.sqlite"),
    ],
    { encoding: "utf8" }
  ).trim();
  const pixels = execute("--rgb", "4", push).subarray(-plan.width * plan.height * 3);
  for (const name of ["before.png", "after.png"]) {
    const png = readFileSync(file(name));
    assert.equal(sha(decodePng(png, plan.width, plan.height)), sha(pixels));
  }
  copyFileSync(file("after.png"), path.join(out, "fireflies.png"));
  copyFileSync(file("checkpoint.sqlite"), path.join(out, "checkpoint.sqlite"));
  evidence("bindings", { operations, sqlite: check, state: sha(after), rgb: sha(pixels) });
  console.log(
    "VERIFIED SDL2 dummy window, SQLite checkpoint across processes and resumed ticks, libpng exact RGB",
    operations,
    check
  );
}

// Independent file-format oracle. Never passed to hushc or the model.
function qoiPixels(data, width, height) {
  assert.equal(data.toString("ascii", 0, 4), "qoif");
  assert.equal(data.readUInt32BE(4), width);
  assert.equal(data.readUInt32BE(8), height);
  assert.deepEqual([...data.subarray(12, 14)], [3, 0]);
  const rgb = Buffer.alloc(width * height * 3);
  const index = Array.from({ length: 64 }, () => [0, 0, 0, 0]);
  let r = 0,
    g = 0,
    b = 0,
    a = 255,
    offset = 14,
    remaining = 0;
  const read = () => data.readUInt8(offset++);
  for (let i = 0; i < rgb.length; i += 3) {
    if (remaining) remaining--;
    else {
      const tag = read();
      if (tag === 254 || tag === 255) {
        r = read();
        g = read();
        b = read();
        if (tag === 255) a = read();
      } else if (tag < 64) [r, g, b, a] = index[tag];
      else if (tag < 128) {
        r += ((tag >> 4) & 3) - 2;
        g += ((tag >> 2) & 3) - 2;
        b += (tag & 3) - 2;
      } else if (tag < 192) {
        const dg = (tag & 63) - 32,
          diff = read();
        r += dg + (diff >> 4) - 8;
        g += dg;
        b += dg + (diff & 15) - 8;
      } else remaining = tag & 63;
      r &= 255;
      g &= 255;
      b &= 255;
      index[(3 * r + 5 * g + 7 * b + 11 * a) % 64] = [r, g, b, a];
    }
    rgb[i] = r;
    rgb[i + 1] = g;
    rgb[i + 2] = b;
  }
  assert.equal(remaining, 0);
  assert.deepEqual([...data.subarray(offset)], [0, 0, 0, 0, 0, 0, 0, 1]);
  return rgb;
}

async function foreignIr() {
  const folder = mkdtempSync(path.join(tmpdir(), "curve-"));
  const local = (name) => path.join(folder, name);
  const read = (name) => readFileSync(local(".hush/" + name), "utf8");
  process.env.HUSHC_SOURCES = path.resolve("tools/tests/hushc_live_sources.json");
  try {
    writeFileSync(
      local("Canvas.md"),
      "Make a 320 by 180 black canvas with four cyan rectangles. Each item has progress initially 0.25*i and level initially 0. Every tick update only level to 16 * curve(progress). Use the supplied curve function by name. Draw each at x=40*i, y=20, width 20, height level. No actions."
    );
    let prior;
    for (const [kind, symbol, expected] of [
      ["quadratic", "QuadraticEaseIn", [0, 1, 4, 9]],
      ["cubic", "CubicEaseIn", [0, 0.25, 2, 6.75]],
    ]) {
      revision = "curve-" + kind;
      writeFileSync(
        local("Foreign.md"),
        `## curve
Use AHEasing to compute the ${kind} ease-in curve of one progress value. Only ease in.
- ["0"] => 0
${prior ? "" : '- ["1"] => 1'}
`
      );
      const start = turns.length;
      await command("/hushc build", folder);
      const graph = JSON.parse(read("graph.json"));
      const lock = JSON.parse(read("hushc.lock"));
      const calls = turns.slice(start);
      const proposal = calls.filter((t) => t.input.startsWith("Use AHEasing")).at(-1);
      assert.ok(proposal && !proposal.input.includes('["0"]'));
      assert.deepEqual(
        JSON.parse(
          proposal.answer.slice(proposal.answer.indexOf("{"), proposal.answer.lastIndexOf("}") + 1)
        ),
        lock.foreign[0].workflow
      );
      assert.deepEqual(lock.foreign[0].workflow.calls, [symbol]);
      assert.equal(graph.imports.curve.symbol, symbol);
      const declaration = "extern/aheasing/" + symbol;
      assert.deepEqual(graph.nodes["foreign/curve"].dependencies, [declaration]);
      assert.deepEqual(graph.nodes[declaration].dependencies, ["package/aheasing"]);
      assert.equal(graph.declarations[declaration].result, "double");
      const caller = Object.keys(graph.nodes).find((id) =>
        graph.nodes[id].dependencies.includes("foreign/curve")
      );
      assert.ok(caller && graph.nodes["fn/run"].dependencies.includes(caller));
      assert.ok(read("run.ir").includes("ForeignCall") && read("run.ir").includes(symbol));
      assert.match(read("run.s"), new RegExp("(bl|call)\\s+_?" + symbol + "\\b"));
      const exe = local("build/program");
      const arch = execFileSync("file", [exe], { encoding: "utf8" });
      assert.match(arch, /Mach-O 64-bit executable arm64/);
      const state = JSON.parse(execFileSync(exe, ["--state", "1"], { encoding: "utf8" }));
      const levels = state.rows.map((row) => row[state.fields.indexOf("level")]);
      assert.deepEqual(levels, expected);
      assert.equal(graph.foreign.curve.length, 2);
      await command("/hushc verify curve", folder);
      if (prior) {
        assert.ok(calls.every((t) => t.input.startsWith("Use AHEasing")));
        assert.equal(lock.fingerprint, prior.lock.fingerprint);
        assert.notEqual(graph.units[caller], prior.graph.units[caller]);
        assert.ok(graph.reused.some((id) => id.startsWith("fn/callback_")));
        for (const id of ["foreign/curve", caller, "fn/run"])
          assert.ok(graph.affected.includes(id));
        assert.ok(!graph.affected.includes("package/aheasing"));
      } else
        assert.ok(calls.some((t) => t.input.includes("320 by 180") && t.answer.includes("curve(")));
      prior = { graph, lock };
      evidence(revision, { graph, lock, state, arch, ir: read("run.ir"), assembly: read("run.s") });
      console.log(
        "VERIFIED",
        revision,
        symbol,
        levels,
        arch.trim(),
        "affected",
        graph.affected,
        "reused",
        graph.reused
      );
    }
    const start = turns.length;
    await command("/hushc build", folder);
    assert.equal(turns.length, start);
  } finally {
    delete process.env.HUSHC_SOURCES;
  }
}

async function discoverForeign() {
  revision = "foreign";
  const folder = mkdtempSync(path.join(tmpdir(), "foreign-"));
  const local = (name) => path.join(folder, name);
  const isolated = mkdtempSync(path.join(tmpdir(), "foreign-only-"));
  const exe = path.join(isolated, "program");
  const spec = String.raw`## calculate
Use TinyExpr to compile the input expression without variables, then evaluate the compiled expression and return the numeric result. Release all resources. Do not use the one-shot shortcut.
- ["6*7"] => 42
- ["sqrt(81)+0.25"] => 9.25
- ["1+"] => error

## settings
Use inih to parse a zero-terminated INI string already in memory. Return all rows from the callback with section, name and value, in order. No files or explicit length.
- ["[display]\nwidth=1600\nheight=900"] => [["display","width","1600"],["display","height","900"]]
- ["[broken"] => error
`;
  const inventory = path.resolve("tools/tests/hushc_live_sources.json");
  process.env.HUSHC_SOURCES = inventory;
  try {
    copyFileSync(
      path.join(temp, "offline-examples/fireflies/Application.md"),
      local("Application.md")
    );
    writeFileSync(local("Foreign.md"), spec);
    assert.deepEqual(readdirSync(folder).sort(), ["Application.md", "Foreign.md"]);
    const start = turns.length;
    await command("/hushc build", folder);
    const after = turns.length;
    const calls = turns.slice(start);
    const lock = JSON.parse(readFileSync(local(".hush/hushc.lock"), "utf8"));
    assert.equal(lock.foreign.length, 2);
    const graph = JSON.parse(readFileSync(local(".hush/graph.json"), "utf8"));
    const ir = readFileSync(local(".hush/run.ir"), "utf8");
    const scope = graph.scopes.calculate;
    assert.ok(ir.includes("ForeignScope calculate"));
    assert.deepEqual(scope.inputs, ["BorrowedText"]);
    assert.deepEqual(scope.calls[0].result, { Owned: "te_expr*" });
    assert.deepEqual(scope.calls[1].args, [{ Borrow: { owner: 0, read_only: true } }]);
    assert.deepEqual(scope.releases, [{ owner: 0, symbol: "te_free", lifetime: "Invocation" }]);
    assert.ok(graph.scopes.settings.callback);
    for (const symbol of ["te_compile", "te_eval", "te_free"]) {
      const id = "extern/tinyexpr/" + symbol;
      assert.ok(graph.nodes["foreign/calculate"].dependencies.includes(id));
      assert.ok(ir.includes("Declare " + id + " "));
    }
    assert.ok(
      graph.nodes["foreign/settings"].dependencies.some((s) =>
        s.startsWith("extern/inih/ini_parse_string")
      )
    );
    await command("/hushc verify settings", folder);
    for (const entry of lock.foreign) {
      const last = calls
        .filter((t) => t.input.toLowerCase().startsWith("use " + entry.package + " "))
        .at(-1);
      assert.ok(last && !last.input.includes("6*7") && !last.input.includes("width=1600"));
      assert.deepEqual(
        entry.workflow,
        JSON.parse(last.answer.slice(last.answer.indexOf("{"), last.answer.lastIndexOf("}") + 1))
      );
    }
    const generated = readFileSync(local(".hush/foreign.c"), "utf8");
    assert.match(generated, /te_compile\(/);
    assert.match(generated, /te_eval\(/);
    assert.equal(generated.match(/te_free\(/g)?.length, 1);
    assert.match(generated, /ini_parse_string(?:_length)?\(/);
    assert.match(generated, /static int event_settings\(/);
    copyFileSync(local("build/program"), exe);
    const arch = execFileSync("file", [exe], { encoding: "utf8" });
    assert.match(arch, /Mach-O 64-bit executable arm64/);
    const opts = {
      cwd: isolated,
      env: { HOME: isolated, PATH: "/usr/bin:/bin", DYLD_FALLBACK_LIBRARY_PATH: isolated },
      timeout: 10000,
    };
    const run = (...args) => execFileSync(exe, args, opts).toString();
    assert.match(run("--licenses"), /codeplea\/tinyexpr/);
    assert.match(run("--licenses"), /benhoyt\/inih/);
    const calculate = (input) => JSON.parse(run("--call", "calculate", input));
    assert.equal(calculate("(12+3)*4-2^3"), 52);
    assert.equal(calculate("abs(-5)+sqrt(4)"), 7);
    const rows = JSON.parse(
      run("--call", "settings", '[a]\nkey=red\nkey=blue\n[b]\ntext=one"two\nsize=3*9')
    );
    assert.deepEqual(rows, [
      ["a", "key", "red"],
      ["a", "key", "blue"],
      ["b", "text", 'one"two'],
      ["b", "size", "3*9"],
    ]);
    assert.equal(calculate(rows.at(-1)[2]), 27);
    for (const [op, input] of [
      ["calculate", "1+("],
      ["settings", "[bad"],
    ]) {
      const result = spawnSync(exe, ["--call", op, input], opts);
      assert.equal(result.status, 1);
      assert.equal(result.stdout.length, 0);
    }
    await command("/hushc build", folder);
    assert.equal(turns.length, after);
    const damaged = structuredClone(lock);
    damaged.foreign.find((x) => x.name === "calculate").workflow.cleanup = [];
    writeFileSync(local("hushc.lock"), JSON.stringify(damaged));
    const before = sha(readFileSync(local("build/program")));
    const rejected = spawnSync(process.env.HUSHC_BIN, ["build", folder], {
      encoding: "utf8",
      timeout: 30000,
    });
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /foreign operation calculate failed/);
    assert.equal(sha(readFileSync(local("build/program"))), before);
    evidence("foreign", {
      arch,
      bindings: lock.foreign,
      rows,
      rejected: rejected.stderr,
      requests: after - start,
    });
    copyFileSync(inventory, path.join(out, "sources.json"));
    writeFileSync(path.join(out, "foreign.c"), generated);
    writeFileSync(path.join(out, "Foreign.md"), spec);
    console.log(
      "VERIFIED foreign workflows",
      arch.trim(),
      JSON.stringify(lock.foreign),
      "callback rows",
      JSON.stringify(rows),
      "cache replay, malformed inputs and rollback"
    );
  } finally {
    delete process.env.HUSHC_SOURCES;
    rmSync(folder, { force: true, recursive: true });
    rmSync(isolated, { force: true, recursive: true });
  }
}

async function discoverCodec() {
  revision = "discover";
  const folder = mkdtempSync(path.join(tmpdir(), "codec-"));
  const local = (name) => path.join(folder, name);
  const spec =
    "Use QOI for lossless snapshots of the current frame. Keep the colors exactly as displayed.";
  copyFileSync(
    path.join(temp, "offline-examples/fireflies/Application.md"),
    local("Application.md")
  );
  writeFileSync(local("Library.md"), spec);
  assert.deepEqual(readdirSync(folder).sort(), ["Application.md", "Library.md"]);
  const start = turns.length;
  await command("/hushc build", folder);
  const after = turns.length;
  const calls = turns.slice(start).filter((t) => t.input.startsWith(spec));
  assert.ok(calls.length >= 1 && calls.length <= 3);
  const final = calls.at(-1);
  assert.match(final.input, /void \*qoi_encode\(/);
  assert.match(final.input, /returned qoi data should be free/);
  const lock = JSON.parse(readFileSync(local(".hush/hushc.lock"), "utf8"));
  const { binding, operation } = lock.discovery;
  assert.deepEqual(
    binding,
    JSON.parse(final.answer.slice(final.answer.indexOf("{"), final.answer.lastIndexOf("}") + 1))
  );
  const generated = readFileSync(local(".hush/codec.c"), "utf8");
  for (const fn of [binding.encode, binding.decode]) assert.ok(generated.includes(fn + "("));
  const portable = mkdtempSync(path.join(tmpdir(), "codec-only-"));
  const exe = path.join(portable, "program");
  copyFileSync(local("build/program"), exe);
  const arch = execFileSync("file", [exe], { encoding: "utf8" });
  assert.match(arch, /Mach-O 64-bit executable arm64/);
  const run = (...args) =>
    execFileSync(exe, args, {
      cwd: portable,
      env: { HOME: portable, PATH: "/usr/bin:/bin", DYLD_FALLBACK_LIBRARY_PATH: portable },
      maxBuffer: 32000000,
      timeout: 15000,
    });
  assert.ok(JSON.parse(run("--bindings")).includes(operation));
  assert.match(run("--licenses").toString(), /phoboslab\/qoi/);
  const hashes = [];
  for (const ticks of [1, 4]) {
    const name = "frame" + ticks + ".qoi";
    run("--do", "step " + ticks, "export " + name);
    const image = readFileSync(path.join(portable, name));
    const pixels = qoiPixels(image, 1600, 900);
    assert.equal(sha(pixels), sha(run("--rgb", String(ticks)).subarray(-pixels.length)));
    hashes.push(sha(pixels));
    writeFileSync(path.join(out, name), image);
  }
  assert.notEqual(...hashes);
  await command("/hushc build", folder);
  assert.equal(turns.length, after);
  // Reprocess the same saved proposal offline with a deliberately wrong ABI.
  const damaged = structuredClone(lock);
  damaged.discovery.binding.encode = binding.decode;
  writeFileSync(local("hushc.lock"), JSON.stringify(damaged));
  const before = sha(readFileSync(local("build/program")));
  const rejected = spawnSync(process.env.HUSHC_BIN, ["build", folder], {
    encoding: "utf8",
    timeout: 30000,
  });
  assert.equal(rejected.status, 1);
  assert.match(rejected.stderr, /binding discovery failed/);
  assert.equal(sha(readFileSync(local("build/program"))), before);
  evidence("discovered", {
    arch,
    operation,
    binding,
    hashes,
    attempts: calls.length,
    rejected: rejected.stderr,
  });
  writeFileSync(path.join(out, "codec.c"), generated);
  console.log(
    "VERIFIED discovered binding",
    JSON.stringify(binding),
    "attempts",
    calls.length,
    "independent RGB comparisons",
    hashes,
    "cached rebuild without model calls"
  );
  rmSync(portable, { recursive: true, force: true });
  rmSync(folder, { recursive: true, force: true });
}

async function fireflies() {
  const features = readFileSync(path.join(temp, "offline-examples/fireflies/Features.md"), "utf8");
  writeFileSync(file("Features.md"), features);
  writeFileSync(path.join(out, "Features.md"), features);
  const original = readFileSync(
    path.join(temp, "offline-examples/fireflies/Application.md"),
    "utf8"
  );
  const gravity =
    original +
    "\nAdd gravitational attraction between particles within four pixels. The acceleration is 12 divided by the square of the distance. Particles still pass through one another.\n";
  const dense =
    gravity +
    "Increase the population to 100000 particles. Replace pass-through behavior with perfectly elastic collisions between touching particles.\n";
  const near = (a, b) => assert.ok(Math.abs(a - b) < 1e-8, a + " versus " + b);
  let queries;
  const simulate = (isolated, row) => {
    const swap = ([x, y, vx, vy]) => [vx, vy, x, y];
    const input = [...swap(row), ...swap(row.slice(4))];
    const mask = queries.reduce((bits, q, i) => bits | (q.within === 2 ? 1 << i : 0), 0);
    const args = ["--probe", JSON.stringify(input)];
    if (isolated) args.push(String(mask));
    return JSON.parse(execFileSync(binary, args, { encoding: "utf8" })).flatMap(swap);
  };
  let player;
  let terminal = "";
  const waitFor = async (pattern) => {
    for (let i = 0; i < 150; i++) {
      if (pattern.test(terminal)) return;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    assert.fail(terminal.slice(-800));
  };
  try {
    for (const [name, brief] of [
      ["drift", original],
      ["gravity", gravity],
      ["elastic", dense],
    ]) {
      revision = name;
      writeFileSync(file("Application.md"), brief);
      if (name === "drift")
        assert.deepEqual(readdirSync(project).sort(), ["Application.md", "Features.md"]);
      copyFileSync(file("Application.md"), path.join(out, name + ".md"));
      const start = turns.length;
      await command("/hushc build");
      assert.equal(turns.length, start + 3);
      assert.equal(turns[start].input, brief.trim());
      assert.ok(turns[start + 1].input.endsWith(brief.trim().split("\n").at(-1)));
      assert.equal(turns[start + 2].input, features.trim());
      const lock = JSON.parse(text(".hush/hushc.lock"));
      const arch = execFileSync("file", [binary], { encoding: "utf8" });
      assert.match(arch, /Mach-O 64-bit executable arm64/);
      const plan = lock.plan;
      queries = plan.space.queries;
      assert.deepEqual(
        [plan.width, plan.height, plan.circles[0].radius, plan.count],
        [1600, 900, 1, name === "elastic" ? 100000 : 256]
      );
      assert.deepEqual(
        queries.map((q) => q.within).sort(),
        name === "elastic" ? [2, 4] : name === "gravity" ? [4] : []
      );
      assert.equal(plan.circles[0].color.toUpperCase().replace("#", ""), "FFD166");
      assert.equal(plan.space.boundary, "reflect");
      const push = Object.keys(plan.actions).find((key) => /right|push/i.test(key));
      assert.ok(push);
      if (name === "drift") {
        verifyBindings(plan, push);
        const rows = (cmd) =>
          JSON.parse(execFileSync(binary, ["--state", "1", ...cmd], { encoding: "utf8" })).rows;
        const original = rows([]),
          pushed = rows([push]);
        assert.equal(original.length, 256);
        for (let i = 0; i < 4; i++) assert.ok(new Set(original.map((r) => r[i])).size > 200);
        assert.ok(
          pushed.filter((r, i) => r[0] > original[i][0] && r[1] === original[i][1]).length >= 250
        );
      }
      const far = simulate(false, [10, 10, 6, 3, 80, 60, 0, 0]);
      near(far[0], 10.1);
      near(far[1], 10.05);
      near(far[2], 6);
      const wall = simulate(false, [1, 10, -1, 0, 80, 60, 0, 0]);
      near(wall[2], 1);
      for (const d of [2, 3, 4, 5]) {
        const row = simulate(false, [20, 20, 0, 0, 20 + d, 20, 0, 0]);
        near(row[2], name === "drift" || d > 4 ? 0 : 12 / (d * d * 60));
        near(row[2] + row[6], 0);
      }
      const impact = simulate(true, [20, 20, 3, 2, 22, 20, -1, -3]);
      near(impact[2], name === "elastic" ? -1 : 3);
      if (name === "elastic") {
        for (let i = 0; i < 32; i++) {
          const theta = i * 0.15;
          const x = Math.cos(theta),
            y = Math.sin(theta);
          const v = [x * 3 - y, y * 3 + x, -x, -y];
          const result = simulate(true, [
            20,
            20,
            v[0],
            v[1],
            20 + 1.999 * x,
            20 + 1.999 * y,
            v[2],
            v[3],
          ]);
          near(result[2] + result[6], v[0] + v[2]);
          near(result[3] + result[7], v[1] + v[3]);
          near(result[2] * x + result[3] * y, -1);
          near(result[2] ** 2 + result[3] ** 2 + result[6] ** 2 + result[7] ** 2, 11);
        }
        console.log("32 isolated elastic collisions conserved momentum and energy");
      }
      const frame = path.join(out, name + ".ppm");
      const stats = execFileSync(binary, ["--frames", name === "elastic" ? "240" : "60", frame], {
        encoding: "utf8",
        timeout: 120000,
      });
      if (name === "elastic") {
        const samples = [stats];
        for (let i = 0; i < 2; i++)
          samples.push(
            execFileSync(binary, ["--frames", "240"], { encoding: "utf8", timeout: 120000 })
          );
        const fps = samples
          .map((sample) => Number(sample.match(/fps=([\d.]+)/)[1]))
          .sort((a, b) => a - b);
        evidence("throughput", { samples, median: fps[1], baseline: 118.77 });
        console.log("240-frame samples", ...samples.map((s) => s.trim()));
        console.log(
          "Median headless throughput versus previous ARM64 run",
          ((100 * fps[1]) / 118.77).toFixed(1) + "%"
        );
      }
      const image = readFileSync(frame);
      assert.equal(image.length, 1600 * 900 * 3 + Buffer.byteLength("P6\n1600 900\n255\n"));
      assert.ok(image.includes(Buffer.from([255, 209, 102])));
      await command("/hushc verify");
      assert.equal(turns.length, start + 3);
      if (!player) {
        player = spawn(binary, ["--live"]);
        let partial = "";
        player.stderr.on("data", (chunk) => {
          const lines = (partial + chunk).split("\n");
          partial = lines.pop();
          for (const line of lines) {
            if (line.includes(" records ")) terminal = (terminal + line + "\n").slice(-40000);
          }
        });
        await waitFor(/256 records \| tick [1-9]/);
        player.stdin.write("pause\n" + push + "\n");
      } else {
        terminal = "";
        player.stdin.write("reload\n");
        await waitFor(/Resumed 256 records at tick [1-9]/);
        console.log(terminal.match(/Resumed .+/)[0]);
        await waitFor(new RegExp(plan.count + " records \\| tick"));
      }
      evidence(name, { plan, arch, stats, sha256: sha(readFileSync(binary)), frame: sha(image) });
      console.log("VERIFIED", name, arch.trim(), stats.trim());
    }
  } finally {
    if (player) {
      player.stdin.end("quit\n");
    }
  }
}

async function meters() {
  revision = "meters";
  const folder = mkdtempSync(path.join(tmpdir(), "canvas-"));
  const brief = readFileSync(path.join(temp, "offline-examples/meters/Canvas.md"), "utf8");
  writeFileSync(path.join(folder, "Canvas.md"), brief);
  const start = turns.length;
  await command("/hushc build", folder);
  assert.equal(turns.length, start + 1);
  assert.equal(turns[start].input, brief.trim());
  const exe = path.join(folder, "build/program");
  const arch = execFileSync("file", [exe], { encoding: "utf8" });
  assert.match(arch, /Mach-O 64-bit executable arm64/);
  for (const [ticks, commands] of [
    [1, []],
    [3, ["boost"]],
    [4, Array(13).fill("boost")],
  ]) {
    const pixels = execFileSync(exe, ["--rgb", String(ticks), ...commands]);
    const expected = Buffer.alloc(320 * 180 * 3);
    for (let i = 0; i < 8; i++) {
      const h = Math.min(140, 10 + 5 * i + ticks + 10 * commands.length);
      for (let y = 20; y < 20 + h; y++) {
        const offset = 3 * (y * 320 + 12 + 36 * i);
        expected.fill(Buffer.from([0, 255, 255]), offset, offset + 24 * 3);
      }
    }
    assert.equal(pixels.length, ticks * expected.length);
    assert.equal(sha(pixels.subarray(-expected.length)), sha(expected));
  }
  const stats = execFileSync(exe, ["--budget", "120", "60"], { encoding: "utf8" });
  await command("/hushc verify", folder);
  assert.equal(turns.length, start + 1);
  evidence("meters", {
    brief,
    arch,
    stats,
    plan: JSON.parse(readFileSync(path.join(folder, ".hush/hushc.lock"), "utf8")).plan,
  });
  console.log("VERIFIED meters, exact RGB, boost and cap", arch.trim(), stats.trim());
}
if (scene === "fireflies") {
  await foreignIr();
  await discoverForeign();
  await discoverCodec();
  await meters();
  await fireflies();
} else if (scene === "english") {
  await english();
  await rental();
} else if (tide) await tidepool();
else await switchback();
console.log("PASS", scene, model, turns.length);
