import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";

// Compute tile indices directly with integer ratios to avoid rounding at boundaries.
export async function verifyEmber(project, emulator) {
  const binary = path.join(project, "build/program");
  const info = execFileSync("file", [binary], { encoding: "utf8" });
  console.log(info);
  if (!emulator) assert.match(info, /Mach-O 64-bit executable arm64/);
  for (const height of [24, 1, 17, 43, 80]) {
    const file = path.join(project, "build", height + ".rgb");
    const args = ["--out", file, JSON.stringify([height])];
    execFileSync(emulator || binary, emulator ? [binary, ...args] : args, {
      env: {},
      timeout: 10000,
    });
    const image = await readFile(file);
    assert.equal(image.length, 48000);
    for (let i = 0; i < 16000; i++) {
      const x = i % 160,
        y = Math.floor(i / 160);
      const tile = (a) => Math.floor((Math.abs(a) * height) / (16 * (y - 50)));
      const expected =
        y <= 50 ? [255, 180, 90] : (tile(x - 80) + tile(80)) % 2 ? [40, 30, 90] : [240, 240, 240];
      for (let c = 0; c < 3; c++)
        assert.equal(
          image[i * 3 + c],
          expected[c],
          `height ${height} at ${x},${y} channel ${c}: expected ${expected[c]} got ${image[i * 3 + c]}`
        );
    }
    console.log("Verified 16000 pixels at height", height);
    if (height === 24)
      await writeFile(
        path.join(project, "build/ember.ppm"),
        Buffer.concat([Buffer.from("P6\n160 100\n255\n"), image])
      );
  }
}
export async function ember_test(gateway, model, root, native) {
  const project = path.join(root, "ember");
  await cp("compiler/briefs/ember/Goal.md", path.join(project, "Goal.md"));
  assert.deepEqual(await readdir(project), ["Goal.md"]);
  const transcript = [];
  const request = gateway.request.bind(gateway);
  gateway.request = async (url, body, ...args) => {
    const result = await request(url, body, ...args);
    if (url === "/v1/chat/completions") {
      const answer = result.choices[0].message.content;
      transcript.push({ model: body.model, messages: body.messages, answer });
      console.log("Ember response", answer);
    }
    return result;
  };
  try {
    const invoke = (content) =>
      gateway.invoke(
        "agent",
        { project, model, messages: [{ role: "user", content }] },
        (e) => {
          if (e.state === "status") console.log(e.label);
        },
        project
      );
    const result = await invoke(native ? "/hushc rebuild" : "/hushc emit");
    assert.ok(result.turn_usage.requests >= 3);
    const build = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
    const graph = new Map(
      build.plan.functions.map((f) => [
        f.signature.split("(")[0].trim().split(/\s+/).pop(),
        f.calls,
      ])
    );
    console.log("Ember graph", graph, build.repairs);
    assert.ok(
      graph.get("run").some((a) => a !== "run" && graph.get(a).some((b) => b !== a && b !== "run")),
      "expected recursive decomposition"
    );
    for (const source of [...build.plan.records, ...Object.values(build.bodies)]) {
      const compact = (s) => s.replace(/\/\/[^\n]*/g, "").replace(/\s/g, "");
      assert.ok(
        transcript.some((t) => compact(t.answer).includes(compact(source))),
        "missing model provenance for " + source
      );
    }
    assert.equal((await invoke("/hushc emit")).turn_usage.requests, 0);
    if (native) await verifyEmber(project);
  } finally {
    gateway.request = request;
    if (process.env.HUSHC_EVIDENCE) {
      const dest = path.join(
        process.env.HUSHC_EVIDENCE,
        process.argv.includes("--direct") ? "direct" : "litellm"
      );
      await mkdir(dest, { recursive: true });
      await writeFile(path.join(dest, "transcript.json"), JSON.stringify(transcript, null, 2));
      await cp(project, dest, { recursive: true });
    }
  }
}
