const { contextBridge, ipcRenderer, sharedTexture } = require("electron");
// Send normalized viewport bounds only on layout changes. The transparent
// native view leaves input and window controls in the renderer.
window.addEventListener("DOMContentLoaded", () => {
  const update = () => {
    const rect = document.querySelector("canvas")?.getBoundingClientRect();
    if (!rect || !innerWidth || !innerHeight) return;
    ipcRenderer.send(
      "hush:viewport",
      [
        rect.x / innerWidth,
        rect.y / innerHeight,
        rect.width / innerWidth,
        rect.height / innerHeight,
      ].map((v) => Math.min(1, Math.max(0, v)))
    );
  };
  const observer = new ResizeObserver(update);
  for (const element of document.querySelectorAll("body, header, main, footer, canvas"))
    observer.observe(element);
  window.addEventListener("resize", update);
  update();
});
let received = 0;
if (sharedTexture?.setSharedTextureReceiver) {
  sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }, width, height) => {
    let frame;
    try {
      const canvas = document.querySelector("canvas");
      if (canvas.width !== width || canvas.height !== height) {
        canvas.width = width;
        canvas.height = height;
      }
      frame = importedSharedTexture.getVideoFrame();
      canvas.getContext("2d").drawImage(frame, 0, 0);
      received++;
    } finally {
      frame?.close();
      importedSharedTexture.release();
    }
  });
}
contextBridge.exposeInMainWorld("preview", {
  request: async (command, display) => {
    const before = received;
    const reply = await ipcRenderer.invoke("hush:preview", command, display);
    if (reply?.metal && !reply.nativeFrame && before === received)
      return ipcRenderer.invoke("hush:preview", "fallback");
    return reply;
  },
});
if (sharedTexture?.setSharedTextureReceiver) ipcRenderer.send("hush:metal-ready");
