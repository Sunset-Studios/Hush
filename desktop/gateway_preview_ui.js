import { DisplayClock } from "../compiler/portable/pacing.mjs";
const display = new DisplayClock();
const find = (selector) => document.querySelector(selector);
const canvas = find("canvas");
const ctx = canvas.getContext("2d");
const history_list = find("select");
const output = find("output");
let gpuMean = 0;
let busy = false,
  stopped = false,
  failed = false;

function message(text, error = false) {
  output.textContent = text;
  output.classList.toggle("error", error);
}
find("#project").textContent = new URLSearchParams(location.search).get("project");
mount_window_actions("Preview", window.preview.request, (error) => message(error.message, true));
function controls() {
  for (const item of document.querySelectorAll(".session button, footer button, input, select"))
    item.disabled = busy || (stopped && item.id !== "stop");
  find("#stop").textContent = stopped ? "Resume session" : "Stop";
}
async function history_options() {
  const list = await window.preview.request("history");
  const options = list
    .split("\n")
    .filter((line) => line.includes(" application "))
    .map((line) => {
      const [id, status] = line.split(" ");
      return new Option(id + " · " + status, id);
    });
  history_list.replaceChildren(...options);
}
async function action(command) {
  if (busy) return;
  busy = true;
  controls();
  try {
    message(await window.preview.request(command));
    stopped = command === "stop";
    if (stopped) {
      release();
      find("#state").textContent = "Stopped";
      find("#rate").textContent = "";
    }
    if (!stopped) await history_options();
  } catch (error) {
    message(error.message, true);
  } finally {
    busy = false;
    controls();
  }
}
for (const name of ["pause", "checkpoint", "reload"]) find("#" + name).onclick = () => action(name);
const adaptive = find("#adaptive");
adaptive.onclick = async () => {
  try {
    const enabled = await window.preview.request(
      adaptive.getAttribute("aria-pressed") === "true" ? "auto-off" : "auto-on"
    );
    message(enabled ? "Monitoring GPU workload" : "Automatic optimization off");
  } catch (e) {
    message(e.message, true);
  }
};
find("#rollback").onclick = () => action("rollback " + history_list.value);
find("#stop").onclick = () => action(stopped ? "live" : "stop");
find("form").onsubmit = (event) => {
  event.preventDefault();
  const input = find("input").value.trim();
  if (input) action("input " + input);
};
// A single read in flight bounds latency when simulation or IPC falls behind.
let inFlight = false,
  due = 0,
  direct = false;
let pointer,
  motion,
  pressed = new Set(),
  buttons = new Set();
let count = 0,
  started = 0,
  lastDraw = 0;
function send(kind, code, pos = pointer) {
  if (!direct || stopped || !pos) return;
  window.preview
    .request("event " + [kind, pos.x, pos.y, code].join(" "))
    .catch((error) => message(error.message, true));
}
function point(event, clamp) {
  const rect = canvas.getBoundingClientRect();
  const scale = Math.min(rect.width / canvas.width, rect.height / canvas.height);
  if (!scale) return;
  const x = Math.floor((event.clientX - rect.left - rect.width / 2) / scale + canvas.width / 2);
  const y = Math.floor((event.clientY - rect.top - rect.height / 2) / scale + canvas.height / 2);
  if (!clamp && (x < 0 || x >= canvas.width || y < 0 || y >= canvas.height)) return;
  return {
    x: Math.max(0, Math.min(canvas.width - 1, x)),
    y: Math.max(0, Math.min(canvas.height - 1, y)),
  };
}
canvas.onpointerdown = (e) => {
  const pos = point(e, false);
  if (!direct || stopped || !e.isPrimary || !pos) return;
  canvas.focus();
  canvas.setPointerCapture(e.pointerId);
  pointer = pos;
  motion = null;
  buttons.add(e.button);
  send("down", e.button);
};
canvas.oncontextmenu = (e) => e.preventDefault();
canvas.onpointermove = (e) => {
  if (!e.isPrimary || !direct || stopped) return;
  const pos = point(e, !!buttons.size);
  if (pos) {
    pointer = pos;
    motion = e.buttons & 255;
  }
};
canvas.onpointerup = (e) => {
  if (!e.isPrimary || !buttons.delete(e.button)) return;
  pointer = point(e, true) || pointer;
  motion = null;
  send("up", e.button);
};
function release() {
  motion = null;
  for (const code of pressed) send("keyup", code);
  for (const button of buttons) send("up", button);
  pressed.clear();
  buttons.clear();
}
canvas.onpointercancel = canvas.onblur = window.onblur = release;
canvas.onkeydown = (e) => {
  if (
    !direct ||
    stopped ||
    e.isComposing ||
    e.metaKey ||
    e.ctrlKey ||
    e.altKey ||
    e.key === "Tab" ||
    e.keyCode > 255
  )
    return;
  e.preventDefault();
  if (!e.repeat && !pressed.has(e.keyCode)) {
    pressed.add(e.keyCode);
    send("keydown", e.keyCode);
  }
};
canvas.onkeyup = (e) => {
  if (pressed.delete(e.keyCode)) send("keyup", e.keyCode);
};
function schedule(time) {
  display.update(time);
  requestAnimationFrame(schedule);
  if (inFlight || document.hidden || busy || time < due - 1) return;
  const interval = failed || stopped ? 500 : direct ? 1000 / 60 : 100;
  due = (time - due >= interval ? time : due) + interval;
  void refresh();
}
async function refresh() {
  inFlight = true;
  let followClock = false;
  try {
    if (document.hidden || busy) return;
    if (motion != null) {
      send("move", motion);
      motion = null;
    }
    const frame = await window.preview.request("frame", display.sample());
    if (busy) return;
    if (!frame) {
      stopped = true;
      find("#rate").textContent = "";
      release();
      find("#state").textContent = "Stopped";
      controls();
      return;
    }
    if (stopped || failed) {
      stopped = failed = false;
      controls();
      message("Connected");
      await history_options();
    }
    const { width, height, rgba, rgb, tick, id, paused, metal } = frame;
    direct = !!rgba || metal;
    const transport = metal ? "metal" : rgba ? "shared" : "legacy";
    if (
      canvas.dataset.transport !== transport ||
      !pointer ||
      canvas.width !== width ||
      canvas.height !== height ||
      find("#id").textContent !== id
    ) {
      pointer = { x: Math.floor(width / 2), y: Math.floor(height / 2) };
      find("#size").textContent = width + " × " + height;
      canvas.dataset.transport = transport;
      find("#backend").textContent = frame.compute
        ? "Metal Compute"
        : metal
          ? "Metal"
          : rgba
            ? "CPU"
            : "Legacy";
      canvas.title = direct
        ? "Click to focus · Pointer and keyboard input"
        : "Rebuild and reload for direct input";
      count = 0;
      started = performance.now();
    }
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    if (!metal) {
      const image = rgba ? new ImageData(rgba, width, height) : ctx.createImageData(width, height);
      if (!rgba)
        for (let i = 0, j = 0; i < rgb.length;) {
          image.data[j++] = rgb[i++];
          image.data[j++] = rgb[i++];
          image.data[j++] = rgb[i++];
          image.data[j++] = 255;
        }
      ctx.putImageData(image, 0, 0);
    }
    const now = performance.now();
    if (now - lastDraw > 250) {
      count = 0;
      started = now;
      find("#rate").textContent = "";
    } else count++;
    lastDraw = now;
    adaptive.hidden = !(metal && frame.particles);
    if (!adaptive.hidden && adaptive.getAttribute("aria-pressed") !== String(frame.automatic)) {
      adaptive.setAttribute("aria-pressed", String(frame.automatic));
      adaptive.textContent = frame.automatic ? "Auto on" : "Auto";
    }
    if (metal && frame.particles) {
      const ms = frame.gpuMs + frame.simulation[1];
      gpuMean = gpuMean ? gpuMean * 0.9 + ms * 0.1 : ms;
    } else gpuMean = 0;
    if (now - started >= 1000) {
      find("#rate").title = gpuMean
        ? "Latest simulation " +
          frame.simulation[1].toFixed(2) +
          " ms · Render " +
          frame.gpuMs.toFixed(2) +
          " ms"
        : "Frames drawn per second";
      find("#rate").textContent =
        Math.round((count * 1000) / (now - started)) +
        " FPS" +
        (gpuMean ? " · GPU " + gpuMean.toFixed(1) + " ms" : "");
      count = 0;
      started = now;
    }
    if (find("#id").textContent !== id) find("#id").textContent = id;
    if (frame.nativeFrame) canvas.dataset.nativeFrame = String(frame.nativeFrame);
    if (frame.synced) canvas.dataset.sync = String(Number(canvas.dataset.sync || 0) + 1);
    if (frame.particles) canvas.dataset.vertices = frame.sharedVertices ? "mapped" : "copy";
    if (frame.probe)
      canvas.dataset.probe = JSON.stringify([
        frame.gpuMs,
        frame.instances,
        ...frame.probe,
        ...frame.simulation,
      ]);
    find("#tick").textContent = "Tick " + tick;
    find("#state").textContent = paused ? "Paused" : "Running";
    find("#pause").textContent = paused ? "Resume" : "Pause";
    // The worker holds graphics requests until a distinct fixed tick. Waiting
    // for another animation callback here can cost an entire display period.
    followClock = frame.compute && metal && !paused;
  } catch (error) {
    if (busy) return;
    find("#rate").textContent = "";
    if (!stopped) message(error.message, true);
    stopped = false;
    failed = true;
    find("#state").textContent = stopped ? "Stopped" : "Unavailable";
    controls();
  } finally {
    inFlight = false;
    if (followClock && !busy && !document.hidden) queueMicrotask(refresh);
  }
}
history_options().catch((error) => message(error.message, true));
requestAnimationFrame(schedule);
