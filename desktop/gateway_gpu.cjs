const { contextBridge, ipcRenderer, sharedTexture } = require("electron");
let received = 0;
if (sharedTexture?.setSharedTextureReceiver)
  sharedTexture.setSharedTextureReceiver(async ({ importedSharedTexture }) => {
    let frame;
    try {
      frame = importedSharedTexture.getVideoFrame();
      document.querySelector("canvas").getContext("2d").drawImage(frame, 0, 0);
      received++;
    } finally {
      frame?.close();
      importedSharedTexture.release();
    }
  });
contextBridge.exposeInMainWorld("gpuBridge", {
  follow: (callback) => ipcRenderer.on("hush:gpu-build", () => callback()),
  request: async (op, payload) => {
    const before = received;
    const reply = await ipcRenderer.invoke("hush:gpu", op, payload);
    if (op === "present" && before === received) throw Error("Vulkan IOSurface was not presented");
    return reply;
  },
});
