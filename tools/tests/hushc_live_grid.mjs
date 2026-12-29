import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, readFile, readdir, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";

// Solve the quadratic from a finite ray origin, independently of generated code.
function reference(x, y, [cx, cy, r]) {
  const b = -400;
  const c = 200 ** 2 + (x - cx) ** 2 + (y - cy) ** 2 - r * r;
  const d = b * b - 4 * c;
  if (d < 0) return 0;
  const t = (-b - Math.sqrt(d)) / 2;
  return Math.trunc(255 * ((200 - t) / r));
}

export async function grid_test(gateway, model, root, native) {
  const project = path.join(root, "moon");
  await cp("compiler/tests/fixtures/briefs/moon/Grid.md", path.join(project, "Grid.md"));
  assert.deepEqual(await readdir(project), ["Grid.md"]);
  const route = process.argv.includes("--direct") ? "direct" : "litellm";
  const responses = [];
  const request = gateway.request.bind(gateway);
  gateway.request = async (url, body, ...args) => {
    const result = await request(url, body, ...args);
    if (url === "/v1/chat/completions") {
      const answer = result.choices[0].message.content;
      responses.push(answer);
      console.log("Moon completion", answer);
    }
    return result;
  };
  const invoke = (content) =>
    gateway.invoke(
      "agent",
      { project, model, messages: [{ role: "user", content }] },
      (e) => {
        if (e.state === "status") console.log(e.label);
      },
      project
    );
  try {
    const result = await invoke(native ? "/hushc rebuild" : "/hushc emit");
    assert.ok(result.turn_usage.requests >= 3);
    const graph = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
    const { cell, value } = graph.plan;
    console.log("Moon", route, graph.plan, graph.edges, graph.repairs);
    assert.deepEqual(graph.edges.run, [cell]);
    assert.ok(graph.edges[cell].includes(value));
    for (const [key, code] of Object.entries(graph.definitions)) {
      if (key !== "run" && key !== "@type") assert.ok(responses.some((s) => s.trim() === code));
    }
    assert.equal((await invoke("/hushc emit")).turn_usage.requests, 0);
    if (!native) return;
    const binary = path.join(project, "build/program");
    const info = execFileSync("file", [binary], { encoding: "utf8" });
    console.log(info);
    assert.match(info, /Mach-O 64-bit executable arm64/);
    const inputs = [
      [64, 64, 50],
      [30, 81, 17],
      [99, 14, 40],
      [61.5, 47.25, 32.5],
      [0, 0, 1],
      [250, 180, 23],
    ];
    for (const [i, input] of inputs.entries()) {
      const file = path.join(project, "build", i + ".raw");
      execFileSync(binary, ["--out", file, JSON.stringify(input)], { timeout: 5000, env: {} });
      const image = await readFile(file);
      assert.equal(image.length, 16384);
      for (let j = 0; j < image.length; j++) {
        const expected = reference(j % 128, Math.floor(j / 128), input);
        assert.ok(
          Math.abs(expected - image[j]) <= 1,
          `input ${input} byte ${j} expected ${expected} got ${image[j]}`
        );
      }
      if (i === 0)
        await writeFile(
          path.join(project, "build/moon.pgm"),
          Buffer.concat([Buffer.from("P5\n128 128\n255\n"), image])
        );
    }
    console.log("Verified", inputs.length * 16384, "Moon pixels");
  } finally {
    gateway.request = request;
    if (process.env.HUSHC_EVIDENCE) {
      const dest = path.join(process.env.HUSHC_EVIDENCE, route);
      await mkdir(dest, { recursive: true });
      await writeFile(path.join(dest, "responses.json"), JSON.stringify(responses, null, 2));
      await cp(project, dest, { recursive: true });
    }
  }
}
