// metis-reverse 逆向 MCP 的开发期接入（https://github.com/Wholiver/metis-reverse）。
//
// 主进程用它获取仓库、安装依赖与校验状态；pi 扩展用它生成 MCP 服务配置。只依赖 Node 内置
// 模块，扩展与单测共用。仓库放在本地目录（默认 userData/dev-workbench/metis-reverse），
// 运行时直接启动 uv sync 生成的 .venv 入口，不经过 uv / npx，冷启动不联网。
"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn } = require("node:child_process");

const REPOSITORY = "https://github.com/Wholiver/metis-reverse.git";
const SERVER_NAME = "metis-reverse";
const SKILL_DIR = path.join("skills", "metis-reverse");
const SYNC_ARGS = Object.freeze(["sync", "--frozen", "--no-dev"]);

function isMetisRoot(root) {
  return !!root && fs.existsSync(path.join(root, "pyproject.toml")) && fs.existsSync(path.join(root, "src", "metis_reverse", "server.py"));
}

/** uv sync 生成的控制台入口；平台按运行 pi 的环境算（WSL 里是 Linux 布局）。 */
function serverExecutable(root, platform = process.platform) {
  return platform === "win32"
    ? path.win32.join(root, ".venv", "Scripts", "metis-reverse.exe")
    : path.posix.join(root, ".venv", "bin", "metis-reverse");
}

function metisStatus(root, platform = process.platform) {
  const cloned = isMetisRoot(root);
  const executable = root ? serverExecutable(root, platform) : "";
  return { cloned, ready: cloned && fs.existsSync(executable), executable };
}

/** 给 pi.registerMcpServer 的 stdio 配置。31 个工具走 deferred：由 tool_search 按需加载，不占常驻上下文。 */
function serverConfig(root, platform = process.platform) {
  return {
    command: serverExecutable(root, platform),
    args: ["mcp", "--transport", "stdio"],
    cwd: root,
    env: { PYTHONUNBUFFERED: "1", PYTHONIOENCODING: "utf-8", FASTMCP_SHOW_SERVER_BANNER: "false" },
    exposure: "deferred",
    // 反编译、重构整个工程可能跑好几分钟；服务端的进度通知会重置这个计时。
    timeout: 600,
    description: "Reverse engineering: decompile ELF/PE/Mach-O/APK/Electron/.NET targets into recompilable source trees and verify them",
  };
}

/** 给 frontmatter 里含 ": " 或 " #" 的裸值补上引号；已加引号或块标量的保持原样。 */
function quoteFrontmatter(text) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return text;
  const body = match[1].split(/\r?\n/).map((line) => {
    const field = /^([A-Za-z_][\w-]*):[ \t]+(.+)$/.exec(line);
    if (!field) return line;
    const value = field[2].trim();
    if (/^["'|>[{&*!]/.test(value) || !/: | #/.test(value)) return line;
    return `${field[1]}: ${JSON.stringify(value)}`;
  }).join("\n");
  return `---\n${body}\n---${text.slice(match[0].length)}`;
}

/**
 * 上游 SKILL.md 的 description 没加引号又含 ": "，pi 的 YAML 解析会拒收整份技能。不改仓库，
 * 在 baseDir 下按内容哈希生成补好引号的副本（连同 references/，相对链接照常可用）；先写临时
 * 目录再 rename，多个 pi 进程同时加载也不会读到半份文件。返回技能目录。
 */
function prepareSkill(root, baseDir) {
  const source = path.join(root, SKILL_DIR);
  const skill = quoteFrontmatter(fs.readFileSync(path.join(source, "SKILL.md"), "utf8"));
  const referencesDir = path.join(source, "references");
  const references = fs.existsSync(referencesDir)
    ? fs.readdirSync(referencesDir).filter((name) => name.endsWith(".md")).sort().map((name) => [name, fs.readFileSync(path.join(referencesDir, name))])
    : [];
  const hash = crypto.createHash("sha256").update(skill);
  for (const [name, content] of references) hash.update(`\0${name}\0`).update(content);
  const target = path.join(baseDir, hash.digest("hex").slice(0, 16));
  const skillDir = path.join(target, "metis-reverse");
  const complete = () => fs.existsSync(path.join(skillDir, "SKILL.md"))
    && references.every(([name]) => fs.existsSync(path.join(skillDir, "references", name)));
  if (complete()) return skillDir;

  const staging = `${target}.${process.pid}.tmp`;
  fs.rmSync(staging, { recursive: true, force: true });
  fs.mkdirSync(path.join(staging, "metis-reverse", "references"), { recursive: true });
  for (const [name, content] of references) fs.writeFileSync(path.join(staging, "metis-reverse", "references", name), content);
  fs.writeFileSync(path.join(staging, "metis-reverse", "SKILL.md"), skill);
  // macOS 会定期删掉 $TMPDIR 里几天没访问的文件、只留空目录骨架；残缺的旧副本先挪走再删，
  // 否则 rename 会一直 ENOTEMPTY。挪走前再查一次，别把别的进程刚落好的那份删了。
  if (fs.existsSync(target) && !complete()) {
    const stale = `${target}.${process.pid}.stale`;
    try {
      fs.renameSync(target, stale);
      fs.rmSync(stale, { recursive: true, force: true });
    } catch {
      // 另一个进程已经挪走了，下面的 rename 照常进行。
    }
  }
  try {
    fs.renameSync(staging, target);
  } catch (error) {
    // 另一个进程先一步落盘：用它的那份。
    fs.rmSync(staging, { recursive: true, force: true });
    if (!complete()) throw error;
  }
  return skillDir;
}

/** 原生 MCP 或 tool_search 被停用时，注册的服务连不上或工具调不到；开启前就拦下（Seep 开关共用）。 */
function piSettingsProblem(agentDir) {
  let settings;
  try {
    settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
  } catch {
    return "";
  }
  const extensions = Array.isArray(settings && settings.extensions) ? settings.extensions : [];
  if (extensions.includes("-builtin:mcp")) return "原生 MCP 已停用（扩展管理里切到了旧适配器），逆向 MCP 需要原生 MCP";
  if (extensions.includes("-builtin:tool-search")) return "内置 tool-search 已停用，逆向 MCP 的工具按需加载，需要它";
  return "";
}

function run(command, args, { cwd, timeoutMs, label, spawnFn }) {
  return new Promise((resolve, reject) => {
    const child = spawnFn(command, args, { cwd, windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error(`${label}超时，请检查网络后重试`)); }, timeoutMs);
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-5000); });
    child.on("error", (error) => { clearTimeout(timer); reject(new Error(`无法启动 ${command}：${error.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`${label}失败：${stderr.trim() || `${command} 退出码 ${code}`}`));
    });
  });
}

/**
 * 没有仓库时 git clone --depth 1，然后按 uv.lock 安装依赖（angr、frida 等，首次需要几分钟）。
 * 已有仓库不会 pull，只重新 sync；不运行仓库里的 setup，也不改任何全局 MCP 配置。
 */
async function installMetis(root, { spawnFn = spawn } = {}) {
  if (!root || !path.isAbsolute(root)) throw new Error("metis-reverse 目录必须是绝对路径");
  if (!isMetisRoot(root)) {
    if (fs.existsSync(root) && fs.readdirSync(root).length) throw new Error(`目录不为空，也不是 metis-reverse 仓库：${root}`);
    fs.mkdirSync(path.dirname(root), { recursive: true });
    await run("git", ["clone", "--depth", "1", REPOSITORY, root], { timeoutMs: 5 * 60 * 1000, label: "获取 metis-reverse ", spawnFn });
  }
  await run("uv", SYNC_ARGS, { cwd: root, timeoutMs: 30 * 60 * 1000, label: "安装 metis-reverse 依赖", spawnFn });
  const status = metisStatus(root);
  if (!status.ready) throw new Error(`依赖安装完成但没有找到入口：${status.executable}`);
  return status;
}

module.exports = {
  REPOSITORY, SERVER_NAME, SKILL_DIR, SYNC_ARGS,
  isMetisRoot, serverExecutable, metisStatus, serverConfig, quoteFrontmatter, prepareSkill, piSettingsProblem, installMetis,
};
