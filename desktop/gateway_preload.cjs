const { contextBridge, ipcRenderer } = require("electron");

const invoke = (action, input) => ipcRenderer.invoke("hush:gateway", action, input);
contextBridge.exposeInMainWorld("hush", {
  status: () => invoke("status"),
  models: () => invoke("models"),
  addModel: (model) => invoke("addModel", model),
  registerProvider: (provider, apiKey) => invoke("registerProvider", { provider, apiKey }),
  connectAccount: (provider) => invoke("connectAccount", provider),
  disconnectAccount: (provider) => invoke("disconnectAccount", provider),
  chatgptUsage: () => invoke("chatgptUsage"),
  chatgptLogin: () => invoke("chatgptLogin"),
  onDeviceCode: (callback) => ipcRenderer.on("hush:device-code", (_, code) => callback(code)),
  spend: () => invoke("spend"),
  chat: (request) => invoke("chat", request),
  agent: (request) => invoke("agent", request),
  onActivity: (callback) => ipcRenderer.on("hush:activity", (_, progress) => callback(progress)),
  stop: () => invoke("stop"),
  openSession: (session) => invoke("openSession", session),
  readSession: () => invoke("readSession"),
  hidePanel: () => ipcRenderer.send("hush:hide-panel"),
  projectFiles: (project) => invoke("projectFiles", { project }),
  workspace: () => invoke("workspace"),
  branches: (project, remote = false) => invoke("branches", { project, remote }),
  switchBranch: (project, branch, remote) => invoke("switchBranch", { project, branch, remote }),
  selectProject: (folder) => invoke("selectProject", folder),
  openFolder: () => invoke("openFolder"),
  openAttachment: () => invoke("openAttachment"),
});
