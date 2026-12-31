"use strict";

const { spawn } = require("node:child_process");
const { createHash } = require("node:crypto");
const { once } = require("node:events");
const fs = require("node:fs");
const path = require("node:path");
const { pipeline } = require("node:stream/promises");
const { createZstdDecompress } = require("node:zlib");

function complete(root) {
  return ["usr/bin/bash.exe", "usr/bin/sh.exe", "mingw64/bin/git.exe", "SOURCE.json"]
    .every(name => fs.existsSync(path.join(root, name)));
}

async function restoreLinks(staging, links) {
  for (const [original, duplicate] of links) {
    const from = path.resolve(staging, original);
    const to = path.resolve(staging, duplicate);
    if (!from.startsWith(staging + path.sep) || !to.startsWith(staging + path.sep)) throw new Error("Git Bash 归档路径无效");
    try { await fs.promises.link(from, to); }
    catch { await fs.promises.copyFile(from, to, fs.constants.COPYFILE_EXCL); }
  }
}

// 归档随只读安装包分发。按内容区分版本，防止升级时覆盖仍在工作的终端。
async function prepareBash(appRoot, runtimeRoot, { systemTar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe") } = {}) {
  const runtime = path.join(appRoot, "runtime");
  const { bash } = JSON.parse(fs.readFileSync(path.join(runtime, "bundle.json"), "utf8"));
  if (!bash) return null;
  if (!/^[a-f0-9]{64}$/.test(bash.sha256)) throw new Error("内置 Git Bash 清单无效");
  const parent = path.join(runtimeRoot, "bash");
  const key = createHash("sha256").update(bash.sha256).update(JSON.stringify(bash.links || [])).digest("hex");
  const target = path.join(parent, key.slice(0, 16));
  const executable = path.join(target, "usr", "bin", "bash.exe");
  if (complete(target)) return executable;

  const archive = path.join(runtime, "git-bash.tar.zst");
  const hash = createHash("sha256");
  const input = () => fs.createReadStream(archive, { highWaterMark: 512 * 1024 });
  await pipeline(input(), hash);
  if (hash.digest("hex") !== bash.sha256) throw new Error("内置 Git Bash 归档校验失败");
  fs.mkdirSync(parent, { recursive: true });
  const temp = fs.mkdtempSync(path.join(parent, ".extract-"));
  let staging = path.join(temp, "system");
  const incomplete = path.join(temp, "incomplete");
  try {
    const decompress = () => createZstdDecompress({ chunkSize: 512 * 1024 });
    const finish = async () => {
      if (bash.links) await restoreLinks(staging, bash.links);
      if (!complete(staging)) throw new Error("内置 Git Bash 解压不完整");
    };
    let extracted = false;
    if (fs.existsSync(systemTar)) {
      try {
        // cwd 由 Windows 以 Unicode 传递，避免旧版 tar 按本地代码页解析中文 -C 参数。
        fs.mkdirSync(staging);
        const tar = spawn(systemTar, ["-xf", "-"], { cwd: staging, windowsHide: true, stdio: ["pipe", "ignore", "inherit"] });
        const [exit, write] = await Promise.allSettled([once(tar, "close"), pipeline(input(), decompress(), tar.stdin)]);
        if (exit.status === "rejected") throw exit.reason;
        if (write.status === "rejected") throw write.reason;
        if (exit.value[0] !== 0) throw new Error("tar.exe 退出码 " + exit.value[0]);
        await finish();
        extracted = true;
      } catch (error) {
        console.warn("系统 tar 解压失败，正在改用内置工具：", error.message);
      }
    }
    if (!extracted) {
      // 缺少 tar、提前退出或只写入部分文件时，重新打开已校验的归档，在独立目录重试。
      staging = path.join(temp, "bundled");
      fs.mkdirSync(staging);
      const node = require("./node-runtime").nodeExeAt(path.join(runtime, "node"));
      const tar = require(path.join(path.dirname(node), "node_modules", "npm", "node_modules", "tar"));
      await pipeline(input(), decompress(), tar.x({ cwd: staging, strict: true }));
      await finish();
    }
    // 同一安装可能同时打开两次，只接纳完整解压的目录。
    if (!complete(target)) {
      if (fs.existsSync(target)) {
        fs.renameSync(target, incomplete);
      }
      try { fs.renameSync(staging, target); }
      catch (error) { if (!complete(target)) throw error; }
    }
    return executable;
  } finally {
    await fs.promises.rm(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { prepareBash };
