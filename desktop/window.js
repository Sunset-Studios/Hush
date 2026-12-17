import { app, BrowserWindow, shell } from "electron";
import path from "node:path";

export function create_app_window(url, options, web_preferences) {
  const window = new BrowserWindow({
    title: "Hush",
    icon: path.join(app.getAppPath(), "desktop/icons/icon.png"),
    ...options,
    webPreferences: {
      preload: path.join(app.getAppPath(), "desktop/gateway_preload.cjs"),
      ...web_preferences,
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
    },
  });

  const source = new URL(url);
  function block_external_navigation(event) {
    const target = new URL(event.url);
    if (target.protocol !== source.protocol || target.host !== source.host) {
      event.preventDefault();
    }
  }
  window.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url) && URL.canParse(url)) {
      shell.openExternal(url).catch((error) => console.error("Could not open link:", error));
    }
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", block_external_navigation);
  window.webContents.on("will-redirect", block_external_navigation);
  return window;
}
