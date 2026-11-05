"use strict";

const path = require("path");
const { spawn } = require("child_process");
const { resolvePiCli } = require("./pi-path");
const { getAgentDir } = require("./sessions");
const { errorText } = require("./error-text");

function nodeRuntimeEnv() {
  const env = { ...process.env };
  const { resolveNodeForSpawn } = require("../../tools/node-runtime");
  const sys = resolveNodeForSpawn();
  if (sys) {
    delete env.ELECTRON_RUN_AS_NODE;
    // Pi's package manager invokes the configured npm command as a child
    // process. The bundled npm.cmd/npm lives beside the bundled Node and is
    // not necessarily available on the user's PATH.
    const pathKey = Object.keys(env).find((key) => key.toLowerCase() === "path") || "PATH";
    const currentPath = env[pathKey] || "";
    const runtimeDir = path.dirname(sys);
    const pathEntries = currentPath.split(path.delimiter).filter(Boolean);
    const alreadyIncluded = pathEntries.some((entry) =>
      process.platform === "win32"
        ? entry.toLowerCase() === runtimeDir.toLowerCase()
        : entry === runtimeDir
    );
    if (!alreadyIncluded) env[pathKey] = [runtimeDir, currentPath].filter(Boolean).join(path.delimiter);
    return { runtimeEnv: env, nodeExecutable: () => sys };
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  return { runtimeEnv: env, nodeExecutable: () => process.execPath };
}
// ---------------------------------------------------------------------------
// 包操作：spawn pi CLI（install / remove / update）
// ---------------------------------------------------------------------------

/**
 * 诊断扩展加载错误：起一个短命 RPC 进程，收集 stderr。
 * 扩展加载失败时 pi 会直接退出并在 stderr 打印
 *   Error: Failed to load extension "<path>": <message>
 * 因此：拿到 get_state 响应 = 无致命加载错误；进程退出 = 解析 stderr。
 */
function diagnoseExtensions() {
  return new Promise((resolve) => {
    const cliPath = resolvePiCli();
    if (!cliPath) {
      resolve({ errors: [], diagError: "找不到 pi CLI" });
      return;
    }
    const { runtimeEnv, nodeExecutable } = nodeRuntimeEnv();
    const env = { ...runtimeEnv, PI_SKIP_VERSION_CHECK: "1" };
    const proc = spawn(nodeExecutable(), [cliPath, "--mode", "rpc"], {
      cwd: getAgentDir(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve(result);
    };
    const timer = setTimeout(() => finish({ errors: [], diagError: "诊断超时" }), 25000);

    proc.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
      // 任何一条 RPC 响应都说明扩展加载阶段已挺过
      if (/"type"\s*:\s*"response"/.test(stdout)) finish({ errors: [] });
    });
    proc.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-100 * 1024);
    });
    proc.on("error", (err) => finish({ errors: [], diagError: errorText(err) }));
    // close 才保证 stderr 已排空，否则扩展加载错误会被截掉尾巴
    proc.on("close", () => {
      finish({ errors: parseLoadErrors(stderr), rawStderr: stderr.trim() || null });
    });

    proc.stdin.write(JSON.stringify({ type: "get_state", id: "diag-1" }) + "\n");
  });
}

/** 从 stderr 解析扩展加载错误（消息可能跨多行，到下一个 Error:/Hint: 或结尾） */
function parseLoadErrors(stderr) {
  const errors = [];
  const re = /Failed to load extension "([^"]+)"\s*:\s*([\s\S]*?)(?=\n(?:Error|Hint):|$)/g;
  let m;
  while ((m = re.exec(stderr || ""))) {
    const message = m[2]
      .replace(/^Failed to load extension:\s*/, "")
      .replace(/\nHint:[^\n]*/g, "")
      .trim();
    errors.push({ path: m[1], message });
  }
  return errors;
}

/**
 * @param {"install"|"remove"|"update"} action
 * @param {string|null} source 包来源（update 可为空 = 全部更新）
 * @param {(line: string) => void} onOutput 流式输出回调
 */
function runPackageCommand(action, source, onOutput) {
  return new Promise((resolve, reject) => {
    const cliPath = resolvePiCli();
    if (!cliPath) {
      reject(new Error("找不到 pi CLI"));
      return;
    }
    const args = [cliPath];
    if (action === "install") args.push("install", source);
    else if (action === "remove") args.push("remove", source);
    else if (action === "update") {
      args.push("update");
      if (source) args.push(source);
      else args.push("--extensions");
    } else {
      reject(new Error("未知操作"));
      return;
    }

    const { runtimeEnv, nodeExecutable } = nodeRuntimeEnv();
    const env = { ...runtimeEnv, PI_SKIP_VERSION_CHECK: "1" };
    const proc = spawn(nodeExecutable(), args, {
      cwd: getAgentDir(),
      env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let tail = "";
    const feed = (chunk) => {
      const text = chunk.toString();
      tail = (tail + text).slice(-4000);
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (t) onOutput(t);
      }
    };
    proc.stdout.on("data", feed);
    proc.stderr.on("data", feed);
    proc.on("error", (err) => {
      err.detail = tail.trim();
      reject(err);
    });
    proc.on("close", (code) => {
      if (code === 0) {
        resolve({ ok: true });
      } else {
        const err = new Error(`pi ${action} 退出码 ${code}`);
        err.detail = tail.trim(); // 完整输出尾部，供界面展开查看
        reject(err);
      }
    });
  });
}

module.exports = { diagnoseExtensions, parseLoadErrors, runPackageCommand, nodeRuntimeEnv };
