// The host supplies only geometry, sampling, camera and image output.
// Build a fresh project by allowlist. Never copy an integrator or any description of one.
import { readFile, writeFile, mkdir, copyFile } from "node:fs/promises";
import path from "node:path";
import { goal_test } from "./hushc_live_ember.mjs";
const source = "compiler/examples/tidepool";
const fixture = "compiler/tests/fixtures/briefs/transport";
export async function prepare(project) {
  const lock = JSON.parse(await readFile(source + "/hushc.lock", "utf8"));
  const table = (await readFile(source + "/Project.md", "utf8")).split("## Data")[1];
  const data = table
    .trim()
    .split("\n")
    .slice(2)
    .flatMap((line) => line.trim().slice(1, -1).split("|").map(Number));
  const definitions = {};
  for (const name of [
    "Aim",
    "Area",
    "Box",
    "Build",
    "Camera",
    "Center",
    "Choose",
    "Clip",
    "Develop",
    "Direction",
    "Extent",
    "Film",
    "Frame",
    "Interval",
    "Leaf",
    "Node",
    "Partition",
    "Pixel",
    "Random",
    "Ray",
    "Run",
    "Score",
    "Signed sample",
    "Slabs",
    "Sphere",
    "Split",
    "Trace",
    "Tree",
    "Union",
  ]) {
    definitions[name] = lock[name].code.replaceAll("Film", "Scene").replaceAll("draw(", "rand01(");
  }
  definitions.Film = definitions.Film.replace(
    "{",
    "{ Node *root; int queries,first,transmit,reflectGlass,reflectMetal,exitGlass,diffuse,paired; double ox,oy,oz;"
  );
  definitions.Direction = definitions.Direction.replace("int direction", "vec3 randomUnit").replace(
    "return 0;",
    "return vec3(f->x,f->y,f->z);"
  );
  definitions.Pixel = definitions.Pixel.replace(
    "path(root, f);",
    `
    f->root=root;
    vec3 rgb=radiance(f,vec3(r->x,r->y,r->z),vec3(r->u,r->v,r->w));
    f->red+=rgb.x; f->green+=rgb.y; f->blue+=rgb.z;`
  );
  definitions.query = `
    float castRay(Scene *s,vec3 origin,vec3 dir){
      Ray *r=s->shadow;
      if(length==2){
        s->queries+=1;
        if(s->queries==2 && r->index>=0){
          s->first=material(s);
          float side=dot(dir,normal(s));
          if(s->first==2){
            if(side<0 && dot(vec3(r->u,r->v,r->w),dir)<0.99999) s->transmit+=1;
            if(side>0) s->reflectGlass+=1;
          }
          if(s->first==1 && side>0) s->reflectMetal+=1;
          if(s->first==0 && side>0) s->diffuse+=1;
          s->ox=origin.x; s->oy=origin.y; s->oz=origin.z;
        }
        if(s->queries==3){
          if(s->first==2 && r->index>=0){
            if(material(s)==2 && dot(dir,normal(s))>0) s->exitGlass+=1;
          }
          vec3 delta=origin-vec3(s->ox,s->oy,s->oz);
          if(s->first==0 && dot(delta,delta)<0.001 && dot(dir,vec3(r->u,r->v,r->w))<0.9999) s->paired+=1;
        }
      }
      r->x=origin.x; r->y=origin.y; r->z=origin.z;
      r->u=dir.x; r->v=dir.y; r->w=dir.z;
      r->index=-1; r->limit=1e6;
      trace(s->root,r);
      if(r->index<0)return -1;
      return r->limit;
    }
    vec3 normal(Scene *s){
      Ray *r=s->shadow;
      int i=r->index;
      return (vec3(r->x,r->y,r->z)+r->limit*vec3(r->u,r->v,r->w)-vec3(data[i],data[i+1],data[i+2]))/data[i+3];
    }
    vec3 color(Scene *s){
      int i=s->shadow->index;
      return vec3(data[i+4],data[i+5],data[i+6]);
    }
    int material(Scene *s){
      double id=data[s->shadow->index+7];
      if(id==2)return 2;
      return id==1;
    }
    float param(Scene *s){return data[s->shadow->index+8];}`;
  // Observe real ray queries over many primary directions, without sampling
  // the production image or passing any reference radiance to the model.
  definitions.Run = definitions.Run.replace(
    "run() {",
    `run() {
    if(length==2){
      if(worker!=0)return 0;
      Scene *s=alloc(Scene);
      s->root=tree(); s->shadow=camera(); s->seed=197;
      for(int k=0;k<2048;k++){
        s->queries=0; s->first=-1;
        vec3 d=normalize(vec3(rand01(s)-0.5,rand01(s)*0.5-0.4,1));
        radiance(s,vec3(0,1.68,0),d);
      }
      if(input[0]==1)return s->transmit>10;
      if(input[0]==2)return s->exitGlass>10;
      if(input[0]==3)return s->reflectGlass>0;
      if(input[0]==4)return s->reflectMetal>10;
      if(input[0]==5)return s->diffuse>10;
      return s->paired>10;
    }`
  );
  await mkdir(project);
  for (const file of ["Goal.md", "Interface.md"])
    await copyFile(path.join(fixture, file), path.join(project, file));
  await writeFile(
    path.join(project, "library.json"),
    JSON.stringify({
      definitions,
      data,
      workers: 8,
      shared: "tree",
      tests: [...[1, 2, 3, 4, 5, 6].map((i) => [[i, 0], [1]]), [[1], [230400]]],
    })
  );
}

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";
import { Gateway } from "../../desktop/gateway.js";

export async function benchmark(gateway, model, project, native = true, standalone = false) {
  if (standalone) {
    await mkdir(project);
    // The model chooses its own helper contracts. Extra inputs stay out of the brief.
    await writeFile(
      path.join(project, "Goal.md"),
      `## Decompose
Return the area of a rectangle given two opposite corners (x0, y0) and (x1, y1).
The answer must be nonnegative regardless of corner order.

## Examples

[0,0,3,4] gives [12]
[1,3,1,5] gives [0]
[3,4,-1,7] gives [12]
`
    );
  } else await prepare(project);
  const request = gateway.request.bind(gateway);
  const transcript = [];
  gateway.request = async (url, body, ...args) => {
    const response = await request(url, body, ...args);
    if (url === "/v1/chat/completions") {
      transcript.push({
        model: body.model,
        messages: body.messages,
        answer: response.choices[0].message.content,
      });
      console.log("proposal", transcript.length, transcript.at(-1).answer);
      await writeFile(path.join(project, "transcript.json"), JSON.stringify(transcript, null, 2));
    }
    return response;
  };
  try {
    const invoke = (content) =>
      gateway.invoke(
        "agent",
        { model, project, messages: [{ role: "user", content }] },
        (e) => {
          if (e.state === "status") console.log(e.label);
        },
        project
      );
    await invoke(native ? "/hushc rebuild" : "/hushc emit");
    const lock = JSON.parse(await readFile(path.join(project, ".hush/hushc.lock"), "utf8"));
    assert.ok(transcript.length > 0);
    assert.deepEqual(
      [
        ...lock.trace,
        ...lock.answers.flatMap((answer, i) =>
          lock.reviews?.[i] ? [lock.reviews[i], answer] : [answer]
        ),
      ],
      transcript.map((t) =>
        t.answer
          .trim()
          .replace(/^```json\n([\s\S]*)```$/, "$1")
          .trim()
      )
    );
    assert.equal((await invoke("/hushc emit")).turn_usage.requests, 0);
    if (!native) return;
    const binary = path.join(project, "build/program");
    assert.match(
      execFileSync("file", [binary], { encoding: "utf8" }),
      /Mach-O 64-bit executable arm64/
    );
    if (standalone) {
      assert.ok(lock.plan.helpers.length > 0);
      for (const [input, expected] of [
        [[-1, -2, 3, 6], 32],
        [[3, 6, -1, -2], 32],
        [[-2.5, 1, 1.5, 1.5], 2],
        [[2, 4, 9, 4], 0],
      ]) {
        const result = execFileSync(binary, ["run", JSON.stringify(input)], {
          encoding: "utf8",
          timeout: 5000,
        });
        assert.deepEqual(JSON.parse(result), [expected]);
      }
      console.log("Verified standalone decomposition", model, Object.keys(lock.bodies));
      return;
    }
    const image = path.join(project, "build/transport.ppm");
    const run = execFileSync(binary, ["--out", image, "[]"], {
      env: { HUSHC_TRACE: "1" },
      encoding: "utf8",
      timeout: 300000,
      stdio: ["ignore", "pipe", "inherit"],
    });
    console.log(run);
    const ppm = await readFile(image);
    assert.equal(ppm.length, 691215);
    assert.equal(ppm.subarray(0, 15).toString(), "P6\n640 360\n255\n");
    const colors = new Set();
    for (let i = 15; i < ppm.length; i += 3) colors.add(ppm.readUIntBE(i, 3));
    assert.ok(colors.size > 256, "insufficient color variation");
    console.log("Transport verified", model, colors.size, "colors");
  } finally {
    gateway.request = request;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [directory, model] = process.argv.slice(2);
  if (!directory || !model)
    throw new Error("Expected an empty output directory and the local model name.");
  const gateway = new Gateway(path.resolve(directory, "../gateway"));
  gateway.url = "http://127.0.0.1:18085";
  gateway.router_key = "local";
  gateway.state = "ready";
  try {
    const native = !process.argv.includes("--emit");
    const root = path.resolve(directory);
    if (process.argv.includes("--decompose")) {
      await benchmark(gateway, model, root, native, true);
    } else if (process.argv.includes("--compare")) {
      await mkdir(root);
      // Exercise the guide independently. One task failing must not skip the other.
      const failures = [];
      for (const [name, test] of [
        ["guide", () => goal_test(gateway, model, root, native, "readme")],
        ["transport", () => benchmark(gateway, model, path.join(root, "transport"), native)],
      ]) {
        try {
          await test();
          console.log("Verified", model, name);
        } catch (error) {
          console.error(model, name, error);
          failures.push(name);
        }
      }
      assert.deepEqual(failures, [], "Failed checks for " + model + ": " + failures.join(", "));
    } else await benchmark(gateway, model, root, native);
  } finally {
    await gateway.stop();
  }
}
