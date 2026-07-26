"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("piDesktop", {
  // app / connection
  init: () => ipcRenderer.invoke("app:init"),
  connect: (cwd) => ipcRenderer.invoke("pi:connect", cwd),
  switchSession: (file) => ipcRenderer.invoke("pi:switchSession", file),
  newSession: () => ipcRenderer.invoke("pi:newSession"),
  command: (cmd) => ipcRenderer.invoke("pi:cmd", cmd),
  onEvent: (callback) => {
    const listener = (_event, msg) => callback(msg);
    ipcRenderer.on("pi:event", listener);
    return () => ipcRenderer.removeListener("pi:event", listener);
  },

  // projects & sessions
  listProjects: () => ipcRenderer.invoke("projects:list"),
  addProject: (p) => ipcRenderer.invoke("projects:add", p),
  removeProject: (p) => ipcRenderer.invoke("projects:remove", p),
  pickFolder: () => ipcRenderer.invoke("folder:pick"),
  listSessions: () => ipcRenderer.invoke("sessions:list"),
  deleteSession: (file) => ipcRenderer.invoke("sessions:delete", file),
  setSessionPinned: (file, pinned) => ipcRenderer.invoke("sessions:setPinned", file, pinned),

  // shell
  openExternal: (url) => ipcRenderer.invoke("shell:openExternal", url),
  showItem: (p) => ipcRenderer.invoke("shell:showItem", p),

  // window controls (custom titlebar)
  minimize: () => ipcRenderer.invoke("window:minimize"),
  maximize: () => ipcRenderer.invoke("window:maximize"),
  closeWindow: () => ipcRenderer.invoke("window:close"),
  flashFrame: () => ipcRenderer.invoke("window:flash"),
});
