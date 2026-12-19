import { get_smoke_runtime } from "../tools/smoke/runtime.js";
import { mount_hush } from "./hush.js";

async function main() {
  if (new URLSearchParams(location.search).has("atlas")) {
    const { mount_atlas } = await import("./atlas.js");
    return mount_atlas();
  }
  if (new URLSearchParams(location.search).has("quick-action")) {
    const { mount_action_editor } = await import("./action_editor.js");
    return mount_action_editor();
  }
  if (new URLSearchParams(location.search).has("session")) {
    const { mount_session } = await import("./session.js");
    return mount_session();
  }
  const runtime = get_smoke_runtime();
  const { redraw, ready, prompt } = mount_hush();
  await ready;
  if (!runtime) return;
  const scenes = new URLSearchParams(location.search).getAll("scene");
  if (runtime.is_sequence || scenes.length !== 1 || scenes[0] !== "Hush") {
    throw new Error("Hush supports isolated smoke runs for the Hush panel only");
  }

  for (let frame = 0; frame < runtime.frames; frame++) {
    redraw();
    await new Promise(requestAnimationFrame);
    if (!prompt()?.used || !prompt().rows.length) throw new Error("Hush composer did not render");
    if (
      document.body.childElementCount !== 1 ||
      document.body.firstElementChild !== prompt().ctx.canvas
    )
      throw new Error("Hush must render in a single canvas");
  }
  await runtime.complete(runtime.frames);
}

void main().catch((error) => {
  console.error(error);
  const runtime = get_smoke_runtime();
  if (runtime?.is_sequence) runtime.abort(error);
  else runtime?.fail();
});
