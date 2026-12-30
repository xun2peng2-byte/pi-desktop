// GitHub 的 Mac 安装包只供手动安装。完成签名清单所要求的校验后才交由系统打开。
"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { GITHUB_LATEST } = require("./github-updates");

/** 限定手动安装的渠道、文件名和版本，下载目录由主进程提供。 */
function installerName(status, platform) {
  if (platform !== "darwin" || status.manifestUrl !== GITHUB_LATEST || !status.manifestVerified) {
    throw new Error("仅支持来自已验签 GitHub 发布的 Mac 安装包");
  }
  if (!/^\d+\.\d+\.\d+$/.test(status.latestVersion)) throw new Error("Mac 安装包版本号无效");
  return "PI Desktop " + status.latestVersion + ".dmg";
}

/** 在独立目录暂存下载，校验失败移除未完成文件；打开失败时保留已校验 DMG 和位置。 */
async function downloadMacInstaller(status, options, io) {
  const name = installerName(status, options.platform ?? process.platform);
  await fs.mkdir(options.downloadDir, { recursive: true });
  const directory = await fs.mkdtemp(path.join(options.downloadDir, "PI Desktop-"));
  const installerPath = path.join(directory, name);
  const partial = installerPath + ".part";
  try {
    await io.download(status, partial, io.report);
    io.report("verify");
    await io.verify(partial, status);
    await fs.rename(partial, installerPath);
  } catch (error) {
    await fs.rm(directory, { recursive: true });
    throw new Error("下载或校验 Mac 安装包失败：" + error.message, { cause: error });
  }
  const steps = ["已验证发布清单签名、安装包大小和 SHA-256"];
  const message = await options.openInstaller(installerPath);
  if (message) return { ok: false, error: "无法打开 Mac 安装包：" + message, detail: installerPath, steps };
  return { ok: true, manualInstall: true, installerPath, steps };
}

module.exports = { downloadMacInstaller };
