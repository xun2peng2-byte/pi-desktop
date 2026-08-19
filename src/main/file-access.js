"use strict";

function createFileAccess({ path, platform = process.platform }) {
  const authorized = new Map();
  const normalize = (value) => {
    const resolved = path.resolve(String(value || ""));
    return platform === "win32" ? resolved.toLowerCase() : resolved;
  };
  const senderFiles = (event) => {
    const id = event && event.sender && event.sender.id;
    if (!Number.isInteger(id)) throw new Error("文件授权来源无效");
    if (!authorized.has(id)) authorized.set(id, new Set());
    return authorized.get(id);
  };
  return {
    authorize(event, file) {
      if (typeof file !== "string" || !file) throw new TypeError("文件路径无效");
      senderFiles(event).add(normalize(file));
      return file;
    },
    assertAuthorized(event, file) {
      if (typeof file !== "string" || !file || !senderFiles(event).has(normalize(file))) {
        throw new Error("文件路径未经用户授权");
      }
      return file;
    },
    clear(senderId) {
      authorized.delete(senderId);
    },
  };
}

module.exports = { createFileAccess };
