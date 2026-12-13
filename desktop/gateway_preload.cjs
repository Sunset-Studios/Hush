const { contextBridge, ipcRenderer } = require("electron");

const invoke = (action, input) => ipcRenderer.invoke("hush:gateway", action, input);
contextBridge.exposeInMainWorld("hush", {
  status: () => invoke("status"),
  models: () => invoke("models"),
  addModel: (model) => invoke("addModel", model),
  registerProvider: (provider, apiKey) => invoke("registerProvider", { provider, apiKey }),
  connectAccount: (provider) => invoke("connectAccount", provider),
  disconnectAccount: (provider) => invoke("disconnectAccount", provider),
  installClient: (provider) => invoke("installClient", provider),
  spend: () => invoke("spend"),
  chat: (request) => invoke("chat", request),
  stop: () => invoke("stop"),
  workspace: () => invoke("workspace"),
  openFolder: () => invoke("openFolder"),
});
