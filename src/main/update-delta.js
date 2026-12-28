"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const INDEX = ".pi-reuse.json";

function checkedPath(root, name) {
  if (typeof name !== "string" || /[\\:\0]/.test(name) || name.split("/").some(part => !part || part === "." || part === "..")) {
    throw new Error("增量更新文件路径无效");
  }
  return path.join(root, name);
}

// 只在空的暂存目录中组装。清单不再引用的旧文件不会进入新版本。
async function assembleDelta(target, installed, resolveBase, onProgress) {
  const index = path.join(target, INDEX);
  const files = JSON.parse(await fs.promises.readFile(index, "utf8"));
  if (!Array.isArray(files) || !files.length) throw new Error("缺少增量更新文件清单");
  await fs.promises.unlink(index);
  let fallback;
  let cursor = 0;
  let done = 0;
  onProgress?.(0, files.length);
  async function copyVerified(source, dest, hash) {
    try {
      await fs.promises.copyFile(source, dest, fs.constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    }
    const digest = crypto.createHash("sha256");
    for await (const chunk of fs.createReadStream(dest)) digest.update(chunk);
    if (digest.digest("hex") === hash) return true;
    await fs.promises.unlink(dest);
    return false;
  }
  async function copyNext() {
    while (cursor < files.length) {
      const [name, hash] = files[cursor++];
      const dest = checkedPath(target, name);
      await fs.promises.mkdir(path.dirname(dest), { recursive: true });
      if (!await copyVerified(checkedPath(installed, name), dest, hash)) {
        // 跨版本、文件损坏或某次提交撤销了改动时，只取一次已签名的基准包。
        fallback ||= resolveBase();
        if (!await copyVerified(checkedPath(await fallback, name), dest, hash)) {
          throw new Error("基准包与增量清单不匹配：" + name);
        }
      }
      onProgress?.(++done, files.length);
    }
  }
  await Promise.all(Array.from({ length: 6 }, copyNext));
  return { reused: files.length, usedBase: !!fallback };
}

module.exports = { assembleDelta, INDEX };
