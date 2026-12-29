import { scene_input, verify_plan } from "./hushc_live_brief.mjs";
// The two PPM digests come from an independent brute-force sphere renderer.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

// This project is new for each route. The CLI lock and previous builds never
// enter the project. Only save evidence after the model has answered.
export async function tidepool_test(gateway, model, root, native, direct) {
  const project = path.join(root, "tidepool");
  const file = await scene_input("tidepool", project);
  if (!process.env.HUSHC_BRIEFS) assert.deepEqual(await readdir(project), ["Project.md"]);
  const source = await readFile("compiler/examples/tidepool/Project.md", "utf8");
  const goal = (await readFile(file, "utf8")).split("\n## Examples")[0].trim();
  const sections = new Map(
    source
      .split("\n## ")
      .slice(1)
      .map((s) => {
        const [heading, ...lines] = s.split("\n");
        return [heading, lines.join("\n").trim()];
      })
  );
  for (const key of ["Data", "Shared", "Workers"]) assert.ok(sections.delete(key));
  if (process.env.HUSHC_BRIEFS) sections.set("@plan", goal);
  const route = direct ? "direct" : "litellm";
  const evidence = path.join(root, "evidence", route);
  await mkdir(evidence, { recursive: true });
  // Inspect the actual completion boundary. Match every section's text to
  // one model response, then require the published definitions to match.
  const responses = new Map();
  let retries = 0;
  const request = gateway.request.bind(gateway);
  gateway.request = async (url, body, key, timeout, signal, method, onRetry, onAttempt) => {
    if (url !== "/v1/chat/completions")
      return request(url, body, key, timeout, signal, method, onRetry, onAttempt);
    const input = body.messages.at(-1).content;
    const section =
      process.env.HUSHC_BRIEFS && input.startsWith(goal + "\n\nCatalog:\n") && !input.includes("|")
        ? "@plan"
        : [...sections].find(([, value]) => value === input)?.[0];
    assert.ok(section && !responses.has(section), "unexpected or duplicate model input");
    // Slow CPU inference can trigger transport retries within one completion.
    const reply = await request(
      url,
      body,
      key,
      timeout,
      signal,
      method,
      (label) => {
        retries++;
        onRetry?.(label);
      },
      onAttempt
    );
    const answer = reply.choices[0].message.content.trim();
    assert.ok(answer);
    responses.set(section, answer);
    return reply;
  };
  try {
    const result = await gateway.invoke(
      "agent",
      {
        project,
        model,
        messages: [{ role: "user", content: native ? "/hushc rebuild" : "/hushc emit" }],
      },
      (e) => {
        if (e.state === "status") console.log(e.label);
      },
      project
    );
    console.log("Tidepool generation", route, model, result.turn_usage);
    console.log("Transport retries", retries);
    assert.equal(result.turn_usage.requests, sections.size + retries);
    assert.ok(result.turn_usage.output > 0);
    assert.equal(responses.size, sections.size);
    const lock = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
    assert.deepEqual(Object.keys(lock).sort(), [...sections.keys()].sort());
    if (process.env.HUSHC_BRIEFS) await verify_plan(project, result.turn_usage.requests);
    for (const [key, answer] of responses)
      assert.equal(
        lock[key].code,
        key === "@plan" ? answer.replace(/^```json([\s\S]*)```$/, "$1").trim() : answer
      );
    console.log("Verified all", responses.size, "entries against raw completions");
    if (native) {
      const dir = path.join(project, "build");
      const info = execFileSync("file", [path.join(dir, "program")], { encoding: "utf8" });
      console.log(info);
      assert.match(info, /Mach-O 64-bit executable arm64/);
      verify_tidepool(dir);
    }
  } catch (error) {
    for (const [section, code] of responses) console.log("Generated", section, code);
    throw error;
  } finally {
    gateway.request = request;
    if (process.env.HUSHC_EVIDENCE) {
      await writeFile(
        path.join(evidence, "responses.json"),
        JSON.stringify(Object.fromEntries(responses), null, 2)
      );
      for (const relative of [
        "Project.md",
        "Brief.md",
        "Library.md",
        ".hush/run.s",
        ".hush/hushc.lock",
        "build",
      ]) {
        const from = path.join(project, relative);
        if (existsSync(from))
          await cp(from, path.join(evidence, path.basename(from)), { recursive: true });
      }
      await cp(evidence, path.join(process.env.HUSHC_EVIDENCE, route), {
        recursive: true,
        errorOnExist: true,
        force: false,
      });
    }
  }
}

const quick = "9c6f0b8fb795b302b91a4840f46e2155126230258e9367ec431b536b4fa09792";
const full = "6b227051d43a9143741b57797600fc8746eadd9ba756a3796f772680ac820e4e";

function render(dir, file, input, serial, expected) {
  const start = Date.now();
  const out = spawnSync("./program", ["--out", file, input], {
    cwd: dir,
    env: { HUSHC_TRACE: "1", ...(serial ? { HUSHC_SERIAL: "1" } : {}) },
    encoding: "utf8",
    maxBuffer: 16 << 20,
    timeout: 300000,
  });
  if (out.error) throw out.error;
  assert.equal(out.status, 0, out.stderr.slice(-1000));
  const ms = Date.now() - start;
  const image = readFileSync(dir + "/" + file);
  const digest = createHash("sha256").update(image).digest("hex");
  const calls = (name) =>
    [...out.stderr.matchAll(new RegExp("calls " + name + " (\\d+)", "g"))].reduce(
      (n, m) => n + Number(m[1]),
      0
    );
  const ids = [...out.stderr.matchAll(/worker (\d+) of 8 ThreadId\((\d+)\)/g)];
  const threads = new Set(ids.map((m) => m[2])).size;
  const stats = Object.fromEntries(
    ["tree", "leaf", "camera", "pixel", "path", "hit", "glass", "clay", "metal"].map((n) => [
      n,
      calls(n),
    ])
  );
  console.log("Tidepool", { file, ms, threads, ...stats, digest });
  assert.equal(threads, serial ? 1 : 8);
  assert.equal(stats.tree, 1);
  assert.equal(stats.leaf, 44);
  assert.equal(stats.camera, 16);
  assert.equal(stats.pixel, 640 * 360);
  assert.equal(stats.path, stats.pixel * (input === "[]" ? 96 : 1));
  assert.ok(stats.glass > 0 && stats.metal > 0 && stats.clay > 0);
  assert.equal(digest, expected);
}

export function verify_tidepool(dir) {
  render(dir, "quick.ppm", "[1]", false, quick);
  render(dir, "serial.ppm", "[1]", true, quick);
  render(dir, "tidepool.ppm", "[]", false, full);
}
