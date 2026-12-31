const find = (selector) => document.querySelector(selector);
const canvas = find("canvas");
const ctx = canvas.getContext("2d");
const history_list = find("select");
const output = find("output");
let busy = false,
  stopped = false,
  failed = false;

function message(text, error = false) {
  output.textContent = text;
  output.classList.toggle("error", error);
}
function controls() {
  for (const item of document.querySelectorAll("button, input, select"))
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
    if (stopped) find("#state").textContent = "Stopped";
    if (!stopped) await history_options();
  } catch (error) {
    message(error.message, true);
  } finally {
    busy = false;
    controls();
  }
}
for (const name of ["pause", "checkpoint", "reload"]) find("#" + name).onclick = () => action(name);
find("#rollback").onclick = () => action("rollback " + history_list.value);
find("#stop").onclick = () => action(stopped ? "live" : "stop");
find("form").onsubmit = (event) => {
  event.preventDefault();
  const input = find("input").value.trim();
  if (input) action("input " + input);
};
async function refresh() {
  try {
    if (document.hidden || busy) return;
    const frame = await window.preview.request("frame");
    if (busy) return;
    if (!frame) {
      stopped = true;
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
    const { width, height, rgb, tick, id, paused } = frame;
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    const image = ctx.createImageData(width, height);
    for (let i = 0, j = 0; i < rgb.length;) {
      image.data[j++] = rgb[i++];
      image.data[j++] = rgb[i++];
      image.data[j++] = rgb[i++];
      image.data[j++] = 255;
    }
    ctx.putImageData(image, 0, 0);
    find("#id").textContent = id;
    find("#tick").textContent = "Tick " + tick;
    find("#state").textContent = paused ? "Paused" : "Running";
    find("#pause").textContent = paused ? "Resume" : "Pause";
  } catch (error) {
    if (busy) return;
    if (!stopped) message(error.message, true);
    stopped = false;
    failed = true;
    find("#state").textContent = stopped ? "Stopped" : "Unavailable";
    controls();
  } finally {
    setTimeout(refresh, failed || stopped || document.hidden ? 1000 : 100);
  }
}
history_options().catch((error) => message(error.message, true));
refresh();
