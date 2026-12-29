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
export async function verifyEclipse(project, emulator) {
  const binary = path.join(project, "build/program");
  if (!emulator)
    assert.match(
      execFileSync("file", [binary], { encoding: "utf8" }),
      /Mach-O 64-bit executable arm64/
    );
  // All these inputs are withheld from the compiler, including the repairs.
  const cases = [
    [72, 32, 21],
    [0, 0, 19],
    [159, 99, 0],
    [40, 81, 1],
    [-45, 25, 20],
    [100, 24, 200],
  ];
  for (const [cx, cy, r] of cases) {
    const file = path.join(project, "build", cx + ".rgb");
    const args = ["--out", file, JSON.stringify([cx, cy, r])];
    execFileSync(emulator || binary, emulator ? [binary, ...args] : args, {
      env: {},
      timeout: 10000,
    });
    const pixels = await readFile(file);
    assert.equal(pixels.length, 48000);
    for (let y = 0; y < 100; y++) {
      // Scan the span between the projected limb intersections on this line.
      const half = Math.sqrt(r * r - (y - cy) ** 2);
      for (let x = 0; x < 160; x++) {
        const expected = x >= cx - half && x <= cx + half ? 255 : 0;
        for (let c = 0; c < 3; c++)
          assert.equal(
            pixels[(y * 160 + x) * 3 + c],
            expected,
            `Eclipse (${cx},${cy},${r}) at ${x},${y} channel ${c}`
          );
      }
    }
  }
  console.log("Verified", cases.length * 16000, "held-out Eclipse pixels");
}

export async function goal_test(gateway, model, root, native, scene) {
  const project = path.join(root, scene);
  const goal = path.join(project, "Goal.md");
  if (scene === "readme") {
    const guide = await readFile("compiler/README.md", "utf8");
    const example = guide.match(/```md\n(## Discover[\s\S]*?)```/);
    assert.ok(example, "missing discovery quick start");
    await mkdir(project);
    await writeFile(goal, example[1]);
  } else {
    await cp(`compiler/tests/fixtures/briefs/${scene}/Goal.md`, goal);
  }
  assert.deepEqual(await readdir(project), ["Goal.md"]);
  const transcript = [];
  const request = gateway.request.bind(gateway);
  gateway.request = async (url, body, ...args) => {
    const result = await request(url, body, ...args);
    if (url === "/v1/chat/completions") {
      const answer = result.choices[0].message.content;
      transcript.push({ model: body.model, messages: body.messages, answer });
      console.log(scene, "response", answer);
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
    assert.ok(result.turn_usage.requests >= (scene === "readme" ? 2 : 3));
    const build = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
    const graph = new Map(
      build.plan.functions.map((f) => [
        f.signature.split("(")[0].trim().split(/\s+/).pop(),
        f.calls,
      ])
    );
    console.log(scene, "graph", graph, build.repairs);
    if (scene !== "readme")
      assert.ok(
        graph
          .get("run")
          .some((a) => a !== "run" && graph.get(a).some((b) => b !== a && b !== "run")),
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
    if (scene !== "ember") {
      const algorithms = Object.values(build.algorithms).flat();
      assert.ok(algorithms.length > 0);
      for (const idea of algorithms)
        assert.ok(
          transcript.some((t) => t.answer.trim() === idea),
          "missing algorithm provenance"
        );
      if (native && scene === "eclipse") await verifyEclipse(project);
      if (native && scene === "readme") {
        const binary = path.join(project, "build/program");
        for (const [input, expected] of [
          [[1, 2, 4, 6], 25],
          [[-2, 7, -2, 0], 49],
          [[0, 1, -5, 1], 25],
          [[7, -4, -1, 2], 100],
          [[5, 4, 7, 7], 13],
        ]) {
          const output = execFileSync(binary, ["run", JSON.stringify(input)], {
            encoding: "utf8",
            timeout: 10000,
          });
          assert.deepEqual(JSON.parse(output), [expected]);
        }
        console.log("Verified discovery quick start");
      }
    } else if (native) await verifyEmber(project);
  } finally {
    gateway.request = request;
    if (process.env.HUSHC_EVIDENCE) {
      const dest = path.join(
        process.env.HUSHC_EVIDENCE,
        scene,
        process.argv.includes("--direct") ? "direct" : "litellm"
      );
      await mkdir(dest, { recursive: true });
      await writeFile(path.join(dest, "transcript.json"), JSON.stringify(transcript, null, 2));
      await cp(project, dest, { recursive: true });
    }
  }
}
