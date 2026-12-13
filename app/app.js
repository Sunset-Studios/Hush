import { get_smoke_runtime } from "../tools/smoke/runtime.js";
import { mount_hush } from "./hush.js";

async function main() {
  const runtime = get_smoke_runtime();
  const redraw = mount_hush();
  if (!runtime) return;
  const scenes = new URLSearchParams(location.search).getAll("scene");
  if (runtime.is_sequence || scenes.length !== 1 || scenes[0] !== "Hush") {
    throw new Error("Hush supports isolated smoke runs for the Hush panel only");
  }

  await document.fonts.ready;
  for (let frame = 0; frame < runtime.frames; frame++) {
    redraw();
    await new Promise(requestAnimationFrame);
    const prompt = document.querySelector('textarea[aria-label="What would you like to do?"]');
    if (!prompt?.getClientRects().length) throw new Error("Hush composer did not render");
  }
  await runtime.complete(runtime.frames);
}

void main().catch((error) => {
  console.error(error);
  const runtime = get_smoke_runtime();
  if (runtime?.is_sequence) runtime.abort(error);
  else runtime?.fail();
});
