// pi 扩展与插件管理：扫描并管理「原始 pi 之外」的所有附加内容 ——
//   ~/.pi/agent/extensions/  扩展（.ts/.js 单文件 或 带子目录入口的包）
//   ~/.pi/agent/skills/      技能（SKILL.md 目录 或 顶层 .md）
//   ~/.pi/agent/prompts/     提示词模板（.md）
//   ~/.pi/agent/themes/      主题（.json）
//   settings.json            packages（npm:/git:/本地路径 的 pi 包）
//   settings.json            extensions/skills/prompts/themes 额外路径条目
//
// 启用/禁用规则与 `pi config` 完全对齐：pattern 为相对 agentDir 的 posix
// 路径，写入 settings.json 对应数组；`-pattern` 禁用、`+pattern` 强制启用。
// 包安装/移除/更新通过 spawn `node cli.js install|remove|update` 完成。
"use strict";

const fs = require("fs");
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");

// 见 rpc-client.js：优先真实 Node 跑 pi 子进程，避免 macOS 上 Electron 二进制
// 被注册成 GUI 应用（Dock 多出“exec”图标）；找不到则回退 Electron-as-Node。
function nodeRuntimeEnv() {
  const env = { ...process.env };
  const { resolveNodeForSpawn } = require("../../tools/node-runtime");
  const sys = resolveNodeForSpawn();
  if (sys) {
    delete env.ELECTRON_RUN_AS_NODE;
    return { runtimeEnv: env, nodeExecutable: () => sys };
  }
  env.ELECTRON_RUN_AS_NODE = "1";
  return { runtimeEnv: env, nodeExecutable: () => process.execPath };
}
const { shell } = require("electron");
const { getAgentDir } = require("./sessions");
const { resolvePiCli } = require("./pi-path");

const RESOURCE_TYPES = ["extensions", "skills", "prompts", "themes"];

const TYPE_LABEL = {
  extensions: "扩展",
  skills: "技能",
  prompts: "提示词",
  themes: "主题",
};

// pi 上下文文件：每个目录按此候选顺序只取第一个存在的文件（CLAUDE.md 为备选），
// 全局 = agentDir 下，项目级 = 从会话 cwd 逐级向上（本面板只管理全局）。
// 与 pi resource-loader.js 的 loadContextFileFromDir 保持一致。
const CONTEXT_CANDIDATES = ["AGENTS.md", "AGENTS.MD", "CLAUDE.md", "CLAUDE.MD"];
const CONTEXT_CREATABLE = ["AGENTS.md", "CLAUDE.md"];

// ---------------------------------------------------------------------------
// settings.json 读写（保留未知字段）
// ---------------------------------------------------------------------------

function settingsPath() {
  return path.join(getAgentDir(), "settings.json");
}

function readSettings() {
  try {
    return JSON.parse(fs.readFileSync(settingsPath(), "utf8"));
  } catch {
    return {};
  }
}

function writeSettings(json) {
  fs.mkdirSync(path.dirname(settingsPath()), { recursive: true });
  fs.writeFileSync(settingsPath(), JSON.stringify(json, null, 2) + "\n");
}

// ---------------------------------------------------------------------------
// 路径与 pattern 工具
// ---------------------------------------------------------------------------

function toPosix(p) {
  return String(p).replace(/\\/g, "/");
}

/** pattern = 相对 agentDir 的 posix 相对路径（与 pi config 一致） */
function relPattern(agentDir, filePath) {
  return toPosix(path.relative(agentDir, filePath));
}

/** 极简 glob：支持 * 与 **，对齐 pi 内部 minimatch 的常见用法 */
function globMatch(value, pattern) {
  const re = pattern
    .split("**")
    .map((seg) =>
      seg
        .split("*")
        .map((s) => s.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\?/g, "."))
        .join("[^/]*")
    )
    .join(".*");
  return new RegExp(`^${re}$`).test(value);
}

/** 与 pi package-manager 的 matchesAnyPattern / matchesAnyExactPattern 对齐 */
function matchesAny(filePath, baseDir, patterns, exact) {
  const rel = toPosix(path.relative(baseDir, filePath));
  const name = path.basename(filePath);
  const filePosix = toPosix(filePath);
  const isSkill = name === "SKILL.md";
  const parentDir = isSkill ? path.dirname(filePath) : null;
  const parentRel = isSkill ? toPosix(path.relative(baseDir, parentDir)) : null;
  const parentPosix = isSkill ? toPosix(parentDir) : null;
  return patterns.some((raw) => {
    const pattern = toPosix(raw);
    if (exact) {
      return (
        pattern === rel ||
        pattern === filePosix ||
        (isSkill && (pattern === parentRel || pattern === parentPosix))
      );
    }
    return globMatch(rel, pattern) || globMatch(name, pattern) || globMatch(filePosix, pattern);
  });
}

/** 与 pi 的 isEnabledByOverrides 对齐：! 排除 → + 强制包含 → - 强制排除 */
function isEnabledByOverrides(filePath, baseDir, entries) {
  const overrides = entries.filter(
    (e) => typeof e === "string" && (e.startsWith("!") || e.startsWith("+") || e.startsWith("-"))
  );
  const excludes = overrides.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  const forceIncludes = overrides.filter((p) => p.startsWith("+")).map((p) => p.slice(1));
  const forceExcludes = overrides.filter((p) => p.startsWith("-")).map((p) => p.slice(1));
  let enabled = true;
  if (excludes.length && matchesAny(filePath, baseDir, excludes, false)) enabled = false;
  if (forceIncludes.length && matchesAny(filePath, baseDir, forceIncludes, true)) enabled = true;
  if (forceExcludes.length && matchesAny(filePath, baseDir, forceExcludes, true)) enabled = false;
  return enabled;
}

// ---------------------------------------------------------------------------
// 资源描述解析（轻量，仅读文件头）
// ---------------------------------------------------------------------------

function readHead(file, bytes = 4096) {
  try {
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(bytes);
    const n = fs.readSync(fd, buf, 0, bytes, 0);
    fs.closeSync(fd);
    return buf.toString("utf8", 0, n);
  } catch {
    return "";
  }
}

function parseFrontmatter(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!m) return {};
  const out = {};
  for (const line of m[1].split(/\r?\n/)) {
    const kv = /^([A-Za-z_][\w-]*)\s*:\s*(.*)$/.exec(line);
    if (kv) out[kv[1].toLowerCase()] = kv[2].trim().replace(/^["']|["']$/g, "");
  }
  return out;
}

function describeExtension(file) {
  const head = readHead(file, 2048);
  // 取文件顶部注释块的第一行有意义文本作为描述
  const block = /^\s*\/\*\*?([\s\S]*?)\*\//.exec(head);
  if (block) {
    const line = block[1]
      .split("\n")
      .map((l) => l.replace(/^\s*\*\s?/, "").trim())
      .find((l) => l && !l.startsWith("@"));
    if (line) return line.slice(0, 120);
  }
  const lineComment = /^\s*\/\/\s*(.+)$/m.exec(head);
  if (lineComment && !/eslint|@ts-|use strict/i.test(lineComment[1])) {
    return lineComment[1].trim().slice(0, 120);
  }
  return "";
}

function describeMarkdown(file) {
  const head = readHead(file, 4096);
  const fm = parseFrontmatter(head);
  if (fm.description) return fm.description.slice(0, 120);
  if (fm.name) return fm.name;
  const body = head.replace(/^---[\s\S]*?---/, "");
  const line = body.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("#"));
  return line ? line.slice(0, 80) : "";
}

function describeTheme(file) {
  try {
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    return json.name || "";
  } catch {
    return "";
  }
}

// ---------------------------------------------------------------------------
// 资源扫描
// ---------------------------------------------------------------------------

function statSafe(p) {
  try {
    return fs.statSync(p);
  } catch {
    return null;
  }
}

/** 解析扩展子目录的入口文件（对齐 pi 的 resolveExtensionEntries 常见情形） */
function resolveExtensionEntry(dir) {
  const pkgFile = path.join(dir, "package.json");
  const pkgStat = statSafe(pkgFile);
  if (pkgStat) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgFile, "utf8"));
      const ext = pkg.pi && Array.isArray(pkg.pi.extensions) ? pkg.pi.extensions[0] : null;
      if (ext) {
        const p = path.join(dir, ext);
        if (statSafe(p)) return p;
      }
      if (pkg.main) {
        const p = path.join(dir, pkg.main);
        if (statSafe(p)) return p;
      }
    } catch {
      // fallthrough
    }
  }
  for (const name of ["index.ts", "index.js"]) {
    const p = path.join(dir, name);
    if (statSafe(p)) return p;
  }
  return null;
}

/** 扫描一类资源目录，返回条目数组 */
function scanTypeDir(type, dir, agentDir, overrides) {
  const out = [];
  if (!statSafe(dir)) return out;
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }

  const push = (filePath, deletePath, extra = {}) => {
    const st = statSafe(filePath);
    if (!st) return;
    out.push({
      id: toPosix(filePath),
      type,
      name: extra.name || path.basename(deletePath).replace(/\.(ts|js|md|json)$/i, ""),
      desc: extra.desc || "",
      path: filePath, // 入口文件（toggle 的 pattern 依据）
      deletePath, // 删除/打开时的目标（目录型资源为整个目录）
      isDir: deletePath !== filePath,
      origin: extra.origin || "auto", // auto=约定目录自动发现, settings=settings.json 显式路径
      enabled: isEnabledByOverrides(filePath, agentDir, overrides),
      mtime: st.mtimeMs,
      size: st.size,
    });
  };

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
    const full = path.join(dir, entry.name);
    const isDir = entry.isDirectory();

    if (type === "extensions") {
      if (!isDir && /\.(ts|js)$/i.test(entry.name)) {
        push(full, full, { desc: describeExtension(full) });
      } else if (isDir) {
        const entryFile = resolveExtensionEntry(full);
        if (entryFile) {
          push(entryFile, full, {
            name: entry.name,
            desc: describeExtension(entryFile),
          });
        }
      }
    } else if (type === "skills") {
      if (!isDir && /\.md$/i.test(entry.name)) {
        push(full, full, { desc: describeMarkdown(full) });
      } else if (isDir) {
        const skillFile = path.join(full, "SKILL.md");
        if (statSafe(skillFile)) {
          push(skillFile, full, { name: entry.name, desc: describeMarkdown(skillFile) });
        }
      }
    } else if (type === "prompts") {
      if (!isDir && /\.md$/i.test(entry.name)) push(full, full, { desc: describeMarkdown(full) });
    } else if (type === "themes") {
      if (!isDir && /\.json$/i.test(entry.name)) {
        push(full, full, { name: describeTheme(full) || entry.name.replace(/\.json$/i, "") });
      }
    }
  }
  return out;
}

/** 收集 settings.json 数组中显式配置的 plain 路径（非 pattern 条目） */
function scanSettingsEntries(type, list, agentDir) {
  const out = [];
  const plain = (list || []).filter((e) => typeof e === "string" && !/^[+\-!]/.test(e));
  for (const entry of plain) {
    const resolved = path.isAbsolute(entry) ? entry : path.join(agentDir, entry);
    const st = statSafe(resolved);
    if (!st) {
      out.push({
        id: `missing:${type}:${entry}`,
        type,
        name: path.basename(entry),
        desc: "",
        path: resolved,
        deletePath: null,
        isDir: false,
        origin: "settings",
        enabled: true,
        missing: true,
        mtime: 0,
        size: 0,
      });
      continue;
    }
    if (st.isFile()) {
      out.push({
        id: toPosix(resolved),
        type,
        name: path.basename(resolved).replace(/\.(ts|js|md|json)$/i, ""),
        desc:
          type === "extensions"
            ? describeExtension(resolved)
            : type === "themes"
              ? describeTheme(resolved)
              : describeMarkdown(resolved),
        path: resolved,
        deletePath: resolved,
        isDir: false,
        origin: "settings",
        enabled: true, // plain 条目本身即包含语义；±pattern 仍可覆盖
        mtime: st.mtimeMs,
        size: st.size,
      });
    } else {
      // 目录条目：标注为一个整体（其下文件由 pi 收集）
      out.push({
        id: `dir:${type}:${toPosix(resolved)}`,
        type,
        name: path.basename(resolved),
        desc: "目录（加载其中全部资源）",
        path: resolved,
        deletePath: null,
        isDir: true,
        origin: "settings",
        enabled: true,
        mtime: st.mtimeMs,
        size: 0,
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// 包（packages）扫描与来源解析
// ---------------------------------------------------------------------------

/** 解析包来源（对齐 pi parseSource 的常见形式） */
function parsePackageSource(source) {
  if (typeof source !== "string") return { type: "unknown" };
  if (source.startsWith("npm:")) {
    const rest = source.slice(4);
    // @scope/name@ver 或 name@ver（@ver 需在最后一段）
    const m = /^(@?[^@]+(?:\/[^@]+)?)(?:@(.+))?$/.exec(rest);
    return { type: "npm", name: m ? m[1] : rest, version: m && m[2] ? m[2] : null };
  }
  let s = source;
  if (s.startsWith("git:")) s = s.slice(4);
  if (/^(https?|ssh|git):\/\//.test(s) || /^[\w.-]+@?[\w.-]*[/:][\w./-]+/.test(s)) {
    let ref = null;
    const atIdx = s.lastIndexOf("@");
    if (atIdx > 0 && !s.slice(atIdx + 1).includes("/")) {
      ref = s.slice(atIdx + 1);
      s = s.slice(0, atIdx);
    }
    let host = "";
    let p = "";
    const proto = /^(?:https?|ssh|git):\/\/([^/]+)\/(.+)$/.exec(s);
    const scp = /^([^@/:]+)@([^:]+):(.+)$/.exec(s);
    if (proto) {
      host = proto[1];
      p = proto[2];
    } else if (scp) {
      host = scp[2];
      p = scp[3];
    } else {
      const ix = s.indexOf("/");
      host = ix > 0 ? s.slice(0, ix) : s;
      p = ix > 0 ? s.slice(ix + 1) : "";
    }
    p = p.replace(/\.git$/, "").replace(/\/+$/, "");
    return { type: "git", host, path: p, ref };
  }
  return { type: "local", path: source };
}

/** 包安装目录（user scope，对齐 pi 的 getInstalledPath 主路径） */
function packageInstallPath(source, agentDir) {
  const parsed = parsePackageSource(source);
  // pi 的 getManagedNpmInstallPath: <agentDir>/npm/node_modules/<name>
  if (parsed.type === "npm") return path.join(agentDir, "npm", "node_modules", ...parsed.name.split("/"));
  if (parsed.type === "git") return path.join(agentDir, "git", parsed.host, ...parsed.path.split("/"));
  if (parsed.type === "local") {
    return path.isAbsolute(parsed.path) ? parsed.path : path.join(agentDir, parsed.path);
  }
  return null;
}

function scanPackages(settings, agentDir) {
  const out = [];
  for (const pkg of settings.packages || []) {
    const source = typeof pkg === "string" ? pkg : pkg && pkg.source;
    if (!source) continue;
    const parsed = parsePackageSource(source);
    const installPath = packageInstallPath(source, agentDir);
    const filters =
      typeof pkg === "object" && pkg
        ? RESOURCE_TYPES.filter((t) => Array.isArray(pkg[t])).map((t) => t)
        : [];
    out.push({
      id: source,
      source,
      kind: parsed.type,
      ref: parsed.ref || parsed.version || null,
      filtered: filters.length > 0,
      filters,
      installPath,
      installed: !!(installPath && statSafe(installPath)),
    });
  }
  return out;
}

// ---------------------------------------------------------------------------
// 总扫描
// ---------------------------------------------------------------------------

function scanAll() {
  const agentDir = getAgentDir();
  const settings = readSettings();
  const resources = {};
  for (const type of RESOURCE_TYPES) {
    const overrides = Array.isArray(settings[type]) ? settings[type] : [];
    const dir = path.join(agentDir, type);
    const auto = scanTypeDir(type, dir, agentDir, overrides);
    const autoIds = new Set(auto.map((r) => r.id));
    const extra = scanSettingsEntries(type, settings[type], agentDir).filter(
      (r) => !autoIds.has(r.id)
    );
    // settings 显式条目同样应用 ±pattern 覆盖
    for (const r of extra) {
      if (!r.missing) r.enabled = isEnabledByOverrides(r.path, agentDir, overrides);
    }
    resources[type] = [...auto, ...extra].sort((a, b) => a.name.localeCompare(b.name, "zh-CN"));
  }
  return {
    agentDir,
    settingsPath: settingsPath(),
    resources,
    packages: scanPackages(settings, agentDir),
    context: scanContextFiles(agentDir),
  };
}

// ---------------------------------------------------------------------------
// 上下文文件（AGENTS.md / CLAUDE.md，全局 = agentDir 直下）
// ---------------------------------------------------------------------------

function readFileSafe(p) {
  try {
    return fs.readFileSync(p, "utf8");
  } catch {
    return "";
  }
}

/** 扫描全局上下文文件；files 按 pi 候选优先级排序，首个为生效文件 */
function scanContextFiles(agentDir) {
  const found = [];
  // macOS/Windows 大小写不敏感：AGENTS.md 与 AGENTS.MD 是同一文件，stat 会互相命中。
  // 用 dev+ino 判物理同一文件（realpath 在 macOS 不做大小写归一化，不可靠）；
  // ino 不可用（个别 FS 返回 0）时回退 realpath 去重。
  const seenReal = new Set();
  for (const name of CONTEXT_CANDIDATES) {
    const p = path.join(agentDir, name);
    const st = statSafe(p);
    if (!st || !st.isFile()) continue;
    let key = st.ino ? `${st.dev}:${st.ino}` : null;
    if (!key) {
      try {
        key = fs.realpathSync(p);
      } catch {
        key = p;
      }
    }
    if (seenReal.has(key)) continue;
    seenReal.add(key);
    found.push({ name, path: p, mtime: st.mtimeMs, size: st.size });
  }
  const activeName = found.length ? found[0].name : null;
  return {
    activeName,
    files: found.map((f, i) => ({
      id: toPosix(f.path),
      name: f.name,
      path: f.path,
      desc: describeMarkdown(f.path),
      active: i === 0,
      overriddenBy: i === 0 ? null : activeName,
      mtime: f.mtime,
      size: f.size,
      content: readFileSafe(f.path),
    })),
    // 尚可创建的规范文件名（精确名未占用即可创建）
    creatable: CONTEXT_CREATABLE.filter((n) => !found.some((f) => f.name === n)),
  };
}

/**
 * 新建 / 保存全局上下文文件（~/.pi/agent/<name>）
 * @param {string} name 仅限 CONTEXT_CANDIDATES 白名单（防渲染进程路径穿越）
 * @param {string} content 全文内容
 */
function saveContextFile(name, content) {
  if (!CONTEXT_CANDIDATES.includes(name)) throw new Error("非法上下文文件名：" + name);
  const text = String(content == null ? "" : content).replace(/\r\n/g, "\n");
  if (!text.trim()) throw new Error("内容不能为空（如需清空请删除该文件）");
  const file = path.join(getAgentDir(), name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text.endsWith("\n") ? text : text + "\n");
  return file;
}

// ---------------------------------------------------------------------------
// 启用 / 禁用 / 删除 / 新建
// ---------------------------------------------------------------------------

/** 切换资源启用状态：改写 settings.json 的对应数组（与 pi config 等价） */
function setResourceEnabled(type, filePath, enabled) {
  if (!RESOURCE_TYPES.includes(type)) throw new Error("未知资源类型");
  const agentDir = getAgentDir();
  const settings = readSettings();
  const list = Array.isArray(settings[type]) ? [...settings[type]] : [];

  const rel = relPattern(agentDir, filePath);
  const targets = new Set([rel, toPosix(filePath)]);
  if (path.basename(filePath) === "SKILL.md") {
    const parent = path.dirname(filePath);
    targets.add(toPosix(path.relative(agentDir, parent)));
    targets.add(toPosix(parent));
  }

  // 移除该资源的所有既有 ±pattern（同 pi config 的 filter）
  const kept = list.filter((e) => {
    if (typeof e !== "string" || !/^[+\-]/.test(e)) return true; // 保留 plain 与 ! glob
    return !targets.has(toPosix(e.slice(1)));
  });

  if (!enabled) {
    kept.push(`-${rel}`);
  } else {
    // 若被 ! glob 排除，需要 + 强制包含恢复
    const globs = list
      .filter((e) => typeof e === "string" && e.startsWith("!"))
      .map((e) => e.slice(1));
    if (globs.length && matchesAny(filePath, agentDir, globs, false)) kept.push(`+${rel}`);
  }

  settings[type] = kept;
  writeSettings(settings);
}

async function deleteResource(deletePath) {
  if (!deletePath) throw new Error("该条目不可删除（settings 中配置的路径，请编辑 settings.json 移除）");
  const agentDir = getAgentDir();
  // 防误删：仅允许回收 agentDir 之内的路径
  const resolved = path.resolve(deletePath);
  if (!resolved.startsWith(path.resolve(agentDir) + path.sep)) {
    throw new Error("只允许删除 " + agentDir + " 之内的文件");
  }
  await shell.trashItem(resolved);
}

const EXTENSION_TEMPLATE = `// pi 扩展模板 —— 保存后自动被 pi 加载（热重载 /reload 或重启会话生效）
// 文档：https://github.com/earendil-works/pi （docs/extensions.md）
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  // 会话启动时提示
  pi.on("session_start", async (_event, ctx) => {
    ctx.ui.notify("%NAME% 已加载", "info");
  });

  // 注册自定义命令 /%CMD%
  pi.registerCommand("%CMD%", {
    description: "%NAME% 的示例命令",
    handler: async (args, ctx) => {
      ctx.ui.notify("Hello from %NAME%! " + (args || ""), "info");
    },
  });
}
`;

/** YAML 单行标量：含特殊字符时包成双引号字符串（JSON 转义与 YAML 双引号兼容） */
function yamlScalar(s) {
  return /[:#\[\]{},&*!|>'"%@`]/.test(s) ? JSON.stringify(s) : s;
}

/**
 * 新建提示词：在 ~/.pi/agent/prompts/ 下生成 .md 模板，会话中输入 /名称 展开
 * @param {string} name 模板名（即 /命令 与文件名，可带 .md 后缀，会被剥掉）
 * @param {{description?: string, content?: string}} payload
 */
function createPrompt(name, payload = {}) {
  const clean = String(name || "").trim().replace(/\.md$/i, "");
  if (!clean) throw new Error("请输入提示词名称");
  if (clean.startsWith(".") || /[\s\\/:*?"<>|]/.test(clean)) {
    throw new Error('名称不能包含空白与 \\ / : * ? " < > | 字符，且不能以 . 开头');
  }
  const body = String((payload && payload.content) || "").replace(/\r\n/g, "\n");
  if (!body.trim()) throw new Error("请输入提示词内容");
  const dir = path.join(getAgentDir(), "prompts");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${clean}.md`);
  if (statSafe(file)) throw new Error(`已存在同名提示词：${clean}.md`);
  const desc = String((payload && payload.description) || "").trim();
  // 内容自带 frontmatter 时原样写入（用户可自行配置 argument-hint 等高级字段）；
  // 否则按需补 description frontmatter
  let text;
  if (/^---\r?\n/.test(body)) {
    text = body;
  } else if (desc) {
    text = `---\ndescription: ${yamlScalar(desc)}\n---\n\n${body.replace(/^\n+/, "")}`;
  } else {
    text = body;
  }
  if (!text.endsWith("\n")) text += "\n";
  fs.writeFileSync(file, text);
  return file;
}

/** 新建扩展：在 ~/.pi/agent/extensions/ 下生成模板文件 */
function createExtension(name) {
  const clean = String(name || "").trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]*$/.test(clean)) {
    throw new Error("名称需以小写字母开头，只能包含小写字母、数字与连字符");
  }
  const dir = path.join(getAgentDir(), "extensions");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${clean}.ts`);
  if (statSafe(file)) throw new Error(`已存在同名扩展：${clean}.ts`);
  const content = EXTENSION_TEMPLATE.replace(/%NAME%/g, clean).replace(/%CMD%/g, clean.replace(/-/g, "_"));
  fs.writeFileSync(file, content);
  return file;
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
    proc.on("error", (err) => finish({ errors: [], diagError: String(err && err.message ? err.message : err) }));
    proc.on("exit", () => {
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
    proc.on("exit", (code) => {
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

module.exports = {
  RESOURCE_TYPES,
  TYPE_LABEL,
  CONTEXT_CANDIDATES,
  scanAll,
  scanContextFiles,
  saveContextFile,
  setResourceEnabled,
  deleteResource,
  createPrompt,
  createExtension,
  runPackageCommand,
  diagnoseExtensions,
};
