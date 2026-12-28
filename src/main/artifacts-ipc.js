"use strict";

const path = require("node:path");
const { errorText } = require("./error-text");

function errorResult(error) {
  return { ok: false, error: errorText(error) };
}

function safeFileName(title) {
  const name = String(title || "artifact").replace(/[\\/:*?"<>|\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return name || "artifact";
}

function registerArtifactIpc({ ipcMain, store, dialog, shell, fs, BrowserWindow, getWindow, onChange = () => {} }) {
  const handle = (channel, run) => ipcMain.handle(channel, async (event, payload) => {
    try {
      return { ok: true, ...(await run(payload || {}, event)) };
    } catch (error) {
      return errorResult(error);
    }
  });

  handle("artifacts:list", () => ({ items: store.list() }));
  handle("artifacts:get", ({ id }) => ({ artifact: store.get(id) }));
  handle("artifacts:read", ({ id, version }) => {
    const { artifact, version: resolved, content } = store.read(id, version);
    return { artifact, version: resolved, content };
  });
  // 用户在查看页里直接编辑：改一块（editBlock）或整篇保存（save），都落成作者为用户的新版本
  handle("artifacts:editBlock", (payload) => {
    const result = store.editBlock(payload);
    if (!result.unchanged) onChange({ id: payload.id, version: result.version, action: "edit", author: "user" });
    return { artifact: result.artifact, version: result.version };
  });
  handle("artifacts:save", (payload) => {
    const result = store.save(payload);
    if (!result.unchanged) onChange({ id: payload.id, version: result.version, action: "edit", author: "user" });
    return { artifact: result.artifact, version: result.version };
  });
  handle("artifacts:delete", ({ id }) => {
    store.remove(id);
    onChange({ id, deleted: true });
    return {};
  });
  handle("artifacts:reveal", ({ id, version }) => {
    shell.showItemInFolder(store.read(id, version).file);
    return {};
  });
  handle("artifacts:openDefault", async ({ id, version }) => {
    const error = await shell.openPath(store.read(id, version).file);
    if (error) throw new Error(error);
    return {};
  });
  handle("artifacts:export", async ({ id, version, format }, event) => {
    const { artifact, file, content } = store.read(id, version);
    const diagram = artifact.type === "diagram";
    const extension = diagram ? (format === "svg" ? ".svg" : ".drawio") : path.extname(file);
    const parent = BrowserWindow.fromWebContents(event.sender) || getWindow();
    const result = await dialog.showSaveDialog(parent, {
      title: diagram ? "导出图解" : "导出 Artifact",
      defaultPath: `${safeFileName(artifact.title)}${extension}`,
      filters: [{ name: diagram ? (format === "svg" ? "SVG" : "draw.io") : artifact.typeLabel, extensions: [extension.slice(1)] }],
    });
    if (result.canceled || !result.filePath) return { cancelled: true };
    if (diagram) {
      const output = require("./diagram-render").exportDiagram(content, artifact.title, format);
      await fs.promises.writeFile(result.filePath, output, "utf8");
    } else await fs.promises.copyFile(file, result.filePath);
    return { file: result.filePath };
  });
}

module.exports = { registerArtifactIpc, safeFileName };
