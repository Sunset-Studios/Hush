const { contextBridge, ipcRenderer } = require("electron");

const invoke = (action, input) => ipcRenderer.invoke("hush:gateway", action, input);
contextBridge.exposeInMainWorld("hush", {
  status: () => invoke("status"),
  models: () => invoke("models"),
  addModel: (model) => invoke("addModel", model),
  registerProvider: (provider, apiKey) => invoke("registerProvider", { provider, apiKey }),
  connectAccount: (provider) => invoke("connectAccount", provider),
  disconnectAccount: (provider) => invoke("disconnectAccount", provider),
  openRouterKeys: () => invoke("openRouterKeys"),
  chatgptUsage: () => invoke("chatgptUsage"),
  chatgptLogin: () => invoke("chatgptLogin"),
  onDeviceCode: (callback) => ipcRenderer.on("hush:device-code", (_, code) => callback(code)),
  spend: () => invoke("spend"),
  pendingSessions: () => invoke("pendingSessions"),
  resumeSession: (id) => invoke("resumeSession", id),
  savedSession: (id) => invoke("savedSession", id),
  chat: (request) => invoke("chat", request),
  build: (request) => invoke("build", request),
  agent: (request) => invoke("agent", request),
  onActivity: (callback) => ipcRenderer.on("hush:activity", (_, progress) => callback(progress)),
  stop: (id) => invoke("stop", id),
  sessionTitle: (request) => invoke("sessionTitle", request),
  openActionEditor: (index) => invoke("openActionEditor", index),
  openSession: (session) => invoke("openSession", session),
  updateSession: (update) => invoke("updateSession", update),
  readSession: (callback) => {
    ipcRenderer.on("hush:session", (_, update) => callback(update));
    return invoke("readSession");
  },
  sessionStatus: (status) => ipcRenderer.send("hush:session-status", status),
  hidePanel: () => ipcRenderer.send("hush:hide-panel"),
  openAtlas: (project) => invoke("openAtlas", { project }),
  atlasTerminal: (request) => invoke("atlasTerminal", request),
  onAtlasTerminal: (callback) => {
    ipcRenderer.on("hush:terminal", (_, event) => callback(event));
  },
  atlasMinimize: () => invoke("atlasMinimize"),
  atlasMaximize: () => invoke("atlasMaximize"),
  atlasIndex: () => invoke("atlasIndex"),
  atlasChanges: () => invoke("atlasChanges"),
  atlasDiff: (file) => invoke("atlasDiff", { file }),
  atlasRevert: (file, version) => invoke("atlasRevert", { file, version }),
  atlasPreview: (file, offset) => invoke("atlasPreview", { file, offset }),
  atlasSave: (file, text) => invoke("atlasSave", { file, text }),
  projectFiles: (project) => invoke("projectFiles", { project }),
  workspace: () => invoke("workspace"),
  branches: (project, remote = false) => invoke("branches", { project, remote }),
  selectBranch: (project, choice) => invoke("selectBranch", { project, choice }),
  selectProject: (folder) => invoke("selectProject", folder),
  openFolder: () => invoke("openFolder"),
  openAttachment: () => invoke("openAttachment"),
});
