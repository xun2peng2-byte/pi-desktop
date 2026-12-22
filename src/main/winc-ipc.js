"use strict";

const crypto = require("node:crypto");
const nodeOs = require("node:os");
const {
  WINC_DOWNLOAD_URL,
  buildWincOpenArgs,
  isValidWincSshUrl,
} = require("./winc-discovery");
const { errorText } = require("./error-text");

const DIFF_TMP_DIRNAME = "pi-desktop-winc-diff";
const DIFF_TMP_TTL_MS = 24 * 60 * 60 * 1000;
const DIFF_BASE_LIMIT = 2 * 1024 * 1024;

function missingWincResult() {
  return {
    ok: false,
    notInstalled: true,
    downloadUrl: WINC_DOWNLOAD_URL,
    error: "未检测到 Winc，请先安装或手动选择 Winc 可执行文件",
  };
}

function registerWincIpc(deps) {
  const {
    ipcMain,
    fs,
    path,
    os = nodeOs,
    resolveTarget,
    filePreview = null,
    git = null,
    getWincCommand,
    chooseWincCommand = null,
    launchProjectOpener,
    platform = process.platform,
  } = deps;

  async function resolveWincBin(force = false) {
    let command = await getWincCommand({ force: !!force });
    if (!command && !force) command = await getWincCommand({ force: true });
    return command || null;
  }

  async function cleanupStaleSnapshots(dir) {
    try {
      const entries = await fs.promises.readdir(dir, { withFileTypes: true });
      const cutoff = Date.now() - DIFF_TMP_TTL_MS;
      await Promise.all(entries.map(async (entry) => {
        if (!entry.isFile()) return;
        const full = path.join(dir, entry.name);
        try {
          const st = await fs.promises.stat(full);
          if (st.mtimeMs < cutoff) await fs.promises.rm(full, { force: true });
        } catch {
          // 忽略并发清理导致的 ENOENT
        }
      }));
    } catch {
      // 忽略目录尚不存在
    }
  }

  async function writeHeadSnapshot(workingFile, headText) {
    const dir = path.join(os.tmpdir(), DIFF_TMP_DIRNAME);
    await fs.promises.mkdir(dir, { recursive: true });
    await cleanupStaleSnapshots(dir);
    const hash = crypto.createHash("sha256").update(workingFile).digest("hex").slice(0, 10);
    const safeName = path.basename(workingFile).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_");
    const snapshotPath = path.join(dir, `HEAD-${hash}-${safeName}`);
    await fs.promises.writeFile(snapshotPath, headText, "utf8");
    return snapshotPath;
  }

  async function readGitHeadText(workingFile, token) {
    if (token && filePreview && typeof filePreview.base === "function") {
      const res = await filePreview.base(String(token));
      if (res && res.ok && typeof res.base === "string") return res.base;
    }
    if (git && typeof git.runGit === "function") {
      const res = await git.runGit(["show", `HEAD:./${path.basename(workingFile)}`], path.dirname(workingFile));
      if (res && res.code === 0 && !res.truncated && typeof res.stdout === "string" && res.stdout.length <= DIFF_BASE_LIMIT) {
        return res.stdout;
      }
    }
    return null;
  }

  ipcMain.handle("winc:status", async (_event, payload) => {
    try {
      const command = await getWincCommand({ force: !!(payload && payload.force) });
      return { ok: true, available: !!command, downloadUrl: WINC_DOWNLOAD_URL };
    } catch (error) {
      return { ok: false, available: false, downloadUrl: WINC_DOWNLOAD_URL, error: errorText(error) };
    }
  });

  ipcMain.handle("winc:choose", async (event) => {
    if (typeof chooseWincCommand !== "function") {
      return { ok: false, error: "当前环境不支持手动选择 Winc" };
    }
    try {
      const selected = await chooseWincCommand(event);
      if (selected && selected.cancelled) return { ok: false, cancelled: true };
      if (!selected || !selected.ok) return { ok: false, error: (selected && selected.error) || "选择 Winc 失败" };
      return { ok: true, available: true };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle("winc:open", async (_event, payload) => {
    try {
      const command = await resolveWincBin(false);
      if (!command) return missingWincResult();

      if (payload && typeof payload.sshUrl === "string" && payload.sshUrl.trim()) {
        const sshUrl = payload.sshUrl.trim();
        if (!isValidWincSshUrl(sshUrl)) return { ok: false, error: "无效的 SSH 路径" };
        const args = buildWincOpenArgs({
          target: sshUrl,
          line: payload.line,
          column: payload.column,
        });
        await launchProjectOpener(command, args, { platform });
        return { ok: true, target: sshUrl };
      }

      if (!payload || !payload.path || !String(payload.path).trim()) {
        await launchProjectOpener(command, [], { platform });
        return { ok: true, empty: true };
      }

      const { info, result } = await resolveTarget(payload);
      if (result) return result;
      const args = buildWincOpenArgs({
        target: info.resolved,
        line: info.isDir ? null : (payload && payload.line) || info.line || null,
        column: info.isDir ? null : (payload && payload.column) || null,
        add: info.isDir && !!(payload && payload.add),
      });
      await launchProjectOpener(command, args, { platform });
      return { ok: true, resolved: info.resolved, isDir: info.isDir };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });

  ipcMain.handle("winc:diff", async (_event, payload) => {
    try {
      const command = await resolveWincBin(false);
      if (!command) return missingWincResult();

      if (payload && payload.left && payload.right) {
        const [leftRes, rightRes] = await Promise.all([
          resolveTarget({ path: payload.left, cwd: payload.cwd }),
          resolveTarget({ path: payload.right, cwd: payload.cwd }),
        ]);
        if (leftRes.result) return leftRes.result;
        if (rightRes.result) return rightRes.result;
        if (leftRes.info.isDir || rightRes.info.isDir) {
          return { ok: false, error: "仅支持对文件进行并排对比" };
        }
        const args = buildWincOpenArgs({
          diff: { left: leftRes.info.resolved, right: rightRes.info.resolved },
        });
        await launchProjectOpener(command, args, { platform });
        return { ok: true, left: leftRes.info.resolved, right: rightRes.info.resolved };
      }

      const { info, result } = await resolveTarget(payload);
      if (result) return result;
      if (info.isDir) return { ok: false, error: "文件夹不支持 Git HEAD 对比" };

      const headText = await readGitHeadText(info.resolved, payload && payload.token);
      if (headText == null) {
        return { ok: false, noBase: true, error: "该文件没有 Git HEAD 基线可供对比" };
      }
      const snapshotPath = await writeHeadSnapshot(info.resolved, headText);
      const args = buildWincOpenArgs({ diff: { left: snapshotPath, right: info.resolved } });
      await launchProjectOpener(command, args, { platform });
      return { ok: true, left: snapshotPath, right: info.resolved };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
}

module.exports = { registerWincIpc };
