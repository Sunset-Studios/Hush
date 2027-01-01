const { contextBridge, ipcRenderer } = require("electron");
contextBridge.exposeInMainWorld("workbench", {
  request: (action, input) => ipcRenderer.invoke("hush:workbench", action, input),
  select: (callback) => ipcRenderer.on("hush:workbench-select", (_, folder) => callback(folder)),
  progress: (callback) => ipcRenderer.on("hush:workbench-progress", (_, text) => callback(text)),
});
