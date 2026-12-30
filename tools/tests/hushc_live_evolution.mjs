// Run only against a live local model. No generated definitions enter either baseline.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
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
import { tmpdir } from "node:os";
import path from "node:path";
import { Gateway } from "../../desktop/gateway.js";
const { HUSHC_EVOLUTION: scene, HUSHC_EVIDENCE: out, RUNNER_TEMP: temp } = process.env;
assert.equal(process.platform, "darwin");
assert.equal(process.arch, "arm64");
assert.ok(["tidepool", "switchback"].includes(scene));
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
async function command(content) {
  return gateway.invoke(
    "agent",
    { project, model, messages: [{ role: "user", content }] },
    (event) => {
      if (event.state === "status" && !event.label.startsWith("Reusing")) console.log(event.label);
    },
    project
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
    writeFileSync(file("Properties.md"), "# Properties\n## run\n- " + property + "\n");
    assert.deepEqual(readdirSync(project).sort(), ["Project.md", "Properties.md"]);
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
  const dim = base.replace(
    "For the ACES fit",
    "If the global length is greater than one, multiply x by 0.5. For the ACES fit"
  );
  await build("exposure", dim, ["Develop"]);
  render([1], 1);
  const low = render([1, 2], 1);
  assert.ok(low > 0 && low < normal);
  const smooth = dim.replace(
    "Start integer pixels",
    "If length is greater than two change samples to two.\nStart integer pixels"
  );
  await build("sampling", smooth, ["Frame"]);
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
    "# Switchback\n\n## Trail report\nWrite only the integer function run with no parameters. The global input contains a report mode at index zero followed by trail elevations. Use integers throughout. ";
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
  async function reject(name, spec, diagnostic) {
    revision = name;
    const start = turns.length;
    writeFileSync(file("Project.md"), spec);
    writeFileSync(path.join(out, name + "-Project.md"), spec);
    await assert.rejects(command("/hushc build"), (error) => {
      console.log("REJECTED", name, error.message.slice(-300));
      return diagnostic.test(error.message);
    });
    assert.equal(turns.length, start + 1);
    assert.deepEqual(
      [sha(readFileSync(binary)), sha(readFileSync(file(".hush/graph.json")))],
      before
    );
    await command("/hushc verify run");
    routes(2);
    console.log("ROLLBACK confirmed", name);
  }
  await reject(
    "regression",
    brief("Always return the constant integer twenty.", "[2,4,9,2,10] gives [20]."),
    /expected (?:13|7), got 20|mismatch for \[(?:0|1),4,9,2,10\]/
  );
  await reject(
    "negative",
    brief(
      "If input[0] equals three immediately return negative one.\n" + descent + distance + select,
      "[3,5,8] gives [-1]."
    ),
    /violates .*bounds.*\[3,5,8\]/
  );
}
if (tide) await tidepool();
else await switchback();
console.log("PASS", scene, model, turns.length);
