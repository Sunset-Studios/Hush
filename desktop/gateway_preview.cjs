const { contextBridge, ipcRenderer, sharedTexture } = require("electron");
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
    if (reply?.metal && before === received) return ipcRenderer.invoke("hush:preview", "fallback");
    return reply;
  },
});
if (sharedTexture?.setSharedTextureReceiver) ipcRenderer.send("hush:metal-ready");
