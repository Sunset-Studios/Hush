const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("preview", {
  request: (command) => ipcRenderer.invoke("hush:preview", command),
});
