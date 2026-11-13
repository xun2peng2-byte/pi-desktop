"use strict";

// 会话 ↔ 模块联动：模型在回复（Markdown 或智能界面）里写 pi:// 链接，点击后跳到对应模块。
//   pi://db/table?source=<id|名称>&scope=<库|schema>&table=<表>[&where=<过滤条件>]
//   pi://db/console?source=…&scope=…&sql=<SQL>      打开控制台并填入 SQL（不执行）
//   pi://db/source?source=…                         定位数据源
//   pi://git/commit?hash=<sha>[&repo=<仓库路径>]
//   pi://git/diff?file=<路径>[&commit=<sha>][&repo=…]  工作区或某次提交的文件差异
//   pi://git/changes[?repo=…]
//   pi://ssh/connection?connection=<id|名称>[&path=<远端目录>]
//   pi://terminal[?command=<命令>]                   打开终端并填入命令（按回车才执行）
// 链接只做导航与预填，从不直接执行 SQL 或命令：模型写出的链接文字可能与实际参数不符。

(function initModuleLinks(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.PiModuleLinks = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const MAX_URL = 8192;
  const ROUTES = {
    "db/table": { module: "db", required: ["source", "table"] },
    "db/console": { module: "db", required: ["source"] },
    "db/source": { module: "db", required: ["source"] },
    "git/commit": { module: "git", required: ["hash"] },
    "git/diff": { module: "git", required: ["file"] },
    "git/changes": { module: "git", required: [] },
    "ssh/connection": { module: "ssh", required: ["connection"] },
    terminal: { module: "terminal", required: [] },
  };

  function decode(value) {
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }

  /** 解析 pi:// 链接；不认识或缺参数返回 null。'+' 不当作空格，避免 SQL 里的加号被吞。 */
  function parse(url) {
    const raw = String(url || "").trim();
    if (raw.length > MAX_URL || !/^pi:\/\//i.test(raw)) return null;
    const rest = raw.slice(5);
    const queryAt = rest.indexOf("?");
    const route = (queryAt < 0 ? rest : rest.slice(0, queryAt)).replace(/^\/+|\/+$/g, "").toLowerCase();
    const spec = ROUTES[route];
    if (!spec) return null;
    const params = {};
    const query = queryAt < 0 ? "" : rest.slice(queryAt + 1).replace(/#.*$/, "");
    for (const pair of query.split("&")) {
      if (!pair) continue;
      const eq = pair.indexOf("=");
      const key = decode(eq < 0 ? pair : pair.slice(0, eq)).trim();
      if (key && !(key in params)) params[key] = decode(eq < 0 ? "" : pair.slice(eq + 1)).trim();
    }
    if (spec.required.some((key) => !params[key])) return null;
    if (route === "git/commit" && !/^[0-9a-f]{4,64}$/i.test(params.hash)) return null;
    if (params.commit && !/^[0-9a-f]{4,64}$/i.test(params.commit)) return null;
    const [, action = ""] = route.split("/");
    return { module: spec.module, action, params, url: raw };
  }

  function clip(text, max) {
    const value = String(text || "").replace(/\s+/g, " ").trim();
    return value.length > max ? `${value.slice(0, max - 1)}…` : value;
  }

  function baseName(value) {
    const parts = String(value || "").replace(/[\\/]+$/, "").split(/[\\/]/);
    return parts[parts.length - 1] || String(value || "");
  }

  /** 悬停提示：写清真实目标，用户点之前就能看出链接文字和参数是否一致。 */
  function describe(link) {
    const p = link.params;
    if (link.module === "db") {
      const where = [p.source, p.scope].filter(Boolean).join(" · ");
      if (link.action === "table") return `数据库 · ${where} · ${p.table}${p.where ? `\n过滤：${clip(p.where, 160)}` : ""}\n点击在数据库面板打开这张表`;
      if (link.action === "console") return `数据库控制台 · ${where}${p.sql ? `\n${clip(p.sql, 200)}` : ""}\n点击打开控制台并填入 SQL（不会自动执行）`;
      return `数据库 · ${p.source}\n点击在数据库面板定位数据源`;
    }
    if (link.module === "git") {
      const repo = p.repo ? ` · ${baseName(p.repo)}` : "";
      if (link.action === "commit") return `Git 提交 ${p.hash.slice(0, 10)}${repo}\n点击在 Git 面板查看`;
      if (link.action === "diff") return `Git 差异 · ${p.file}${p.commit ? ` @ ${p.commit.slice(0, 10)}` : "（工作区）"}${repo}\n点击在 Git 面板查看`;
      return `Git 变更${repo}\n点击打开 Git 面板`;
    }
    if (link.module === "ssh") return `SSH · ${p.connection}${p.path ? `:${p.path}` : ""}\n点击打开 SSH 工作区${p.path ? "并定位到该目录" : ""}`;
    return p.command ? `终端\n${clip(p.command, 200)}\n点击打开终端并填入命令（按回车才执行）` : "点击打开终端";
  }

  function currentState() {
    return typeof state !== "undefined" ? state : null; // app.js 的全局会话状态
  }

  async function openDb(link) {
    window.WorkspaceTabs.showPanel("db");
    const p = link.params;
    return window.DbPanel.reveal({ kind: link.action, source: p.source, scope: p.scope, table: p.table, where: p.where, sql: p.sql });
  }

  async function openGit(link) {
    const p = link.params;
    const st = currentState();
    window.WorkspaceTabs.openGitTab(p.repo || (st && st.cwd) || null);
    return window.GitPanel.reveal({ commit: p.hash || p.commit || "", file: p.file || "" });
  }

  async function openSsh(link) {
    window.WorkspaceTabs.openSsh(link.params.connection, { path: link.params.path || "" });
    return true;
  }

  async function openTerminal(link) {
    const panel = await window.prepareTerminalPanel();
    return link.params.command ? panel.prefillCommand(link.params.command) : panel.show();
  }

  const OPENERS = { db: openDb, git: openGit, ssh: openSsh, terminal: openTerminal };

  async function open(url) {
    const link = parse(url);
    const notify = typeof toast === "function" ? toast : () => {};
    if (!link) {
      notify("无法识别的模块链接", "error");
      return false;
    }
    try {
      return await OPENERS[link.module](link);
    } catch (error) {
      notify(`打开失败：${(error && error.message) || error}`, "error");
      return false;
    }
  }

  // 聊天、子代理、计划卡片、SSH 助手和智能界面都用同一个委托入口。
  if (typeof document !== "undefined") {
    document.addEventListener("click", (event) => {
      const target = event.target && event.target.closest && event.target.closest("[data-module-link]");
      if (!target) return;
      event.preventDefault();
      open(target.getAttribute("data-module-link"));
    });
  }

  return { parse, describe, open };
});
