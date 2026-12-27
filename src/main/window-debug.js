"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { resolveArtifactPath } = require("./browser-artifacts");

const ACTIONS = ["inspect", "screenshot", "invoke", "toggle", "select", "fill"];
const ERRORS = {
  OUTSIDE_PROJECT: "只能调试当前 Windows 会话内、项目目录下的可执行程序",
  NO_WINDOW: "该进程没有可调试的主窗口，请确认程序已启动",
  BAD_SIZE: "目标窗口尺寸无效或超过 1600 万像素",
  NO_IMAGE: "应用不支持窗口截图，请改用应用内截图或无头浏览器",
  STALE_CONTROL: "控件不可用，请重新 inspect 后使用新的 ref",
};

function runWindowCommand(command, signal) {
  const exe = path.resolve(__dirname, "../../runtime/native/windows-ui/window-debug.exe");
  return new Promise((resolve, reject) => {
    const child = execFile(exe, [], {
      cwd: __dirname, windowsHide: true, timeout: 15000, signal, maxBuffer: 12 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (!error) return resolve(stdout.trim());
      const reason = Object.keys(ERRORS).find(code => stderr.includes(code));
      reject(new Error(ERRORS[reason] || (signal?.aborted ? "调试已取消" : error.killed
        ? "调试超时或截图过大，请缩小目标窗口" : "无法调试窗口，请确认会话已解锁，且程序支持此操作")));
    });
    child.stdin.on("error", () => { /* execFile reports a failed child. */ });
    child.stdin.end(JSON.stringify(command) + "\n");
  });
}

async function debugWindow(cwd, { pid, action, ref, value }, signal) {
  if (process.platform !== "win32") throw new Error("窗口调试仅支持 Windows");
  if (!Number.isSafeInteger(pid) || pid <= 0 || !ACTIONS.includes(action)) throw new Error("需要有效的项目 PID 和调试动作");
  const root = fs.realpathSync.native(cwd);
  if (root === path.parse(root).root || root.startsWith("\\\\")) throw new Error("请使用本地项目子目录");
  if (action !== "inspect" && action !== "screenshot" &&
      (typeof ref !== "string" || !/^[\d.-]{1,256}$/.test(ref))) throw new Error("请先 inspect 获取控件 ref");
  if (action === "fill" && (typeof value !== "string" || value.length > 2048)) throw new Error("需要不超过 2048 字的测试文本");
  const output = await runWindowCommand({ cwd: root, pid, action, ref, value }, signal);
  if (action === "inspect") {
    const controls = JSON.parse(output);
    return { text: JSON.stringify(controls, null, 2) };
  }
  if (action !== "screenshot") {
    if (output !== "ok") throw new Error("操作未确认，请重新检查窗口");
    return { text: "控件操作已完成，请重新检查状态" };
  }
  const bytes = Buffer.from(output, "base64");
  if (!bytes.subarray(0, 8).equals(Buffer.from("89504e470d0a1a0a", "hex"))) throw new Error("未返回有效截图");
  const target = resolveArtifactPath(root, null, ".png");
  fs.writeFileSync(target, bytes, { flag: "wx" });
  // Preserve the channel's path spelling (e.g. an 8.3 Windows path). Only a
  // project-relative reference is needed in the mobile debug panel.
  const relative = path.relative(root, target);
  return { text: "项目窗口截图已保存 " + relative, path: path.resolve(cwd, relative), data: output };
}

if (require.main === module) {
  const [action, rawId, ref, value] = process.argv.slice(2);
  if (action === "--help") console.log("node window-debug.js " + ACTIONS.join("|") + " PID [ref] [value]");
  else debugWindow(process.cwd(), { action, pid: Number(rawId), ref, value })
    .then(result => console.log(result.text))
    .catch(error => { console.error(error.message); process.exitCode = 1; });
}

module.exports = { debugWindow, ACTIONS };
