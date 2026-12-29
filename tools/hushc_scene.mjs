// Package the shared Markdown component library separately from each brief.
// Never read lockfiles, generated definitions or assembly.
import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { pathToFileURL } from "node:url";

export function scene_path(name) {
  if (name === "tidepool") return "compiler/examples/tidepool";
  if (name === "lagoon" || name === "solstice") return "compiler/tests/fixtures/scenes/" + name;
  throw Error("Unknown scene " + name);
}

export async function prepare_scene(scene, project) {
  const sources = new Map();
  for (const name of ["lagoon", "solstice", "tidepool"]) {
    const text = await readFile(
      new URL(`../${scene_path(name)}/Project.md`, import.meta.url),
      "utf8"
    );
    sources.set(
      name,
      new Map(
        text
          .split("\n## ")
          .slice(1)
          .map((section) => {
            const index = section.indexOf("\n");
            return [section.slice(0, index), section.slice(index).trim()];
          })
      )
    );
  }
  scene_path(scene);
  const brief = await readFile(
    new URL(
      `../compiler/${scene === "tidepool" ? "" : "tests/fixtures/"}briefs/${scene}/Brief.md`,
      import.meta.url
    ),
    "utf8"
  );
  let library = "";
  function component(title, source, keys) {
    library += "# " + title + "\n";
    for (const key of keys) {
      const body = sources.get(source).get(key);
      if (!body) throw Error("Missing component section " + key);
      library += "\n## " + key + "\n\n" + body + "\n";
    }
  }
  const common =
    "Shared Box Node Split Interval Ray Area Center Score Choose Partition Build Extent Clip Slabs Trace Camera".split(
      " "
    );
  for (const key of common)
    if (sources.get("solstice").get(key) !== sources.get("tidepool").get(key))
      throw Error("Diverging shared component " + key);
  component("acceleration linear - linear search, no hierarchy", "lagoon", []);
  component("acceleration sah - shared SAH BVH", "solstice", common);
  component("geometry flat - linear triangle search", "lagoon", [
    "Intersect a triangle",
    "Find the nearest surface",
  ]);
  component("geometry mesh - triangles with BVH", "solstice", [
    "Leaf",
    "Union",
    "Tree",
    "Lower",
    "Upper",
    "Hit",
  ]);
  component("geometry balls - spheres with BVH", "tidepool", ["Leaf", "Union", "Tree", "Sphere"]);
  component("lighting lake - flat colors with reflections", "lagoon", [
    "Mix a surface color with the lake",
    "Shade the sky and the setting sun",
    "Follow the ray",
  ]);
  component("lighting sunlight - direct sunlight, hard shadows and emissive surfaces", "solstice", [
    "Cast",
    "Diffuse",
    "Shade",
    "Rgb",
    "Sky",
    "Paint",
  ]);
  component("lighting transport - path tracing glass, metal and clay", "tidepool", [
    "Film",
    "Random",
    "Signed sample",
    "Direction",
    "Aim",
    "Gather",
    "Daylight",
    "Glass",
    "Mask",
    "Polished metal",
    "Clay",
    "Scatter",
    "Material",
    "Path",
    "Develop",
    "Pixel",
  ]);
  component("output small - single worker 384 by 240", "lagoon", [
    "Project pixel centers through a pinhole",
    "Write the image",
  ]);
  component("output parallel - parallel output 384 by 240 with four workers", "solstice", [
    "Frame",
    "Run",
  ]);
  component("output wide - parallel 640 by 360", "tidepool", ["Frame", "Run"]);
  await mkdir(project);
  await writeFile(path.join(project, "Library.md"), library);
  await writeFile(
    path.join(project, "Brief.md"),
    brief + "\n## Data\n\n" + sources.get(scene).get("Data") + "\n"
  );
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await prepare_scene(process.argv[2], process.argv[3]);
