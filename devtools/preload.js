"use strict";

const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("piDevtools", {
  platform: process.platform,
  request: (action, input) => ipcRenderer.invoke("devworkbench:request", action, input),
  subscribe: (callback) => {
    const listener = (_event, run) => callback(run);
    ipcRenderer.on("devworkbench:event", listener);
    return () => ipcRenderer.removeListener("devworkbench:event", listener);
  },
});
