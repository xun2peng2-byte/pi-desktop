"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { spawn } = require("node:child_process");

const REPOSITORY = "https://github.com/angusdevgo/Seep-Reverse-Lab.git";
const SERVER = path.join("Tool", "mcp", "seep_mcp_server.py");
const KB = path.join("Tool", "mcp", "Tool", "reverselab", "kb");

function isSeepRoot(root) {
  return !!root && fs.existsSync(path.join(root, SERVER)) && fs.existsSync(path.join(root, KB));
}

function runGitClone(destination) {
  return new Promise((resolve, reject) => {
    const child = spawn("git", ["clone", "--depth", "1", REPOSITORY, destination], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    const timer = setTimeout(() => { child.kill(); reject(new Error("获取 Seep 超时，请检查网络后重试")); }, 5 * 60 * 1000);
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-5000); });
    child.on("error", (error) => { clearTimeout(timer); reject(new Error(`无法启动 Git：${error.message}`)); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code === 0) resolve();
      else reject(new Error(`获取 Seep 失败：${stderr.trim() || `Git 退出码 ${code}`}`));
    });
  });
}

/**
 * 交给 pi.registerMcpServer 的配置：与工具控制台同一个入口，开启"交给模型"后会话里的模型按用户
 * 需求自动调用。工具按需加载（deferred），不占常驻上下文。
 */
function seepServerConfig(root, python) {
  return {
    command: python,
    args: [path.join(root, SERVER)],
    cwd: root,
    env: { PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    exposure: "deferred",
    timeout: 600,
    description: "Seep-Reverse-Lab: reverse engineering toolkit (static/dynamic analysis of executables, APKs and games) with a reverse-engineering knowledge base",
  };
}

function mcpSession({ root, python, toolName, args = {} }) {
  return new Promise((resolve, reject) => {
    const child = spawn(python, [path.join(root, SERVER)], {
      cwd: root, windowsHide: true, stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1" },
    });
    let buffer = "";
    let stderr = "";
    let settled = false;
    let exited = false;
    let completed = false;
    let outcome;
    let nextId = 0;
    const pending = new Map();
    const finalize = () => {
      if (!settled || !exited || completed) return;
      completed = true;
      if (outcome.error) reject(outcome.error); else resolve(outcome.value);
    };
    const finish = (error, value) => {
      if (settled) return;
      settled = true;
      outcome = { error, value };
      clearTimeout(timer);
      for (const waiter of pending.values()) waiter.reject(error || new Error("连接已关闭"));
      pending.clear();
      if (!exited) child.kill();
      finalize();
    };
    const timer = setTimeout(() => finish(new Error(`Seep MCP 请求超时。${stderr.slice(-600)}`)), toolName ? 180000 : 45000);
    const request = (method, params) => new Promise((requestResolve, requestReject) => {
      const id = ++nextId;
      pending.set(id, { resolve: requestResolve, reject: requestReject });
      child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n", (error) => {
        if (error) { pending.delete(id); requestReject(error); }
      });
    });
    const notify = (method) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method }) + "\n");
    child.stdout.on("data", (chunk) => {
      buffer += chunk.toString("utf8");
      if (buffer.length > 8 * 1024 * 1024) return finish(new Error("Seep MCP 输出超过 8 MiB"));
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        if (!line) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === undefined) continue;
        const waiter = pending.get(message.id);
        if (!waiter) continue;
        pending.delete(message.id);
        if (message.error) waiter.reject(new Error(message.error.message || JSON.stringify(message.error)));
        else waiter.resolve(message.result);
      }
    });
    child.stderr.on("data", (chunk) => { stderr = (stderr + chunk.toString("utf8")).slice(-4000); });
    child.on("error", (error) => finish(new Error(`无法启动 Python：${error.message}`)));
    child.on("close", (code) => {
      exited = true;
      if (!settled) finish(new Error(`Seep MCP 已退出（${code}）：${stderr.trim() || "请安装 Python 3.11+ 和 mcp>=1.20,<1.29"}`));
      finalize();
    });
    (async () => {
      try {
        await request("initialize", { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "pi-desktop-workbench", version: "1.0.0" } });
        notify("notifications/initialized");
        const listed = await request("tools/list", {});
        const tools = Array.isArray(listed?.tools) ? listed.tools.filter((tool) => typeof tool.name === "string" && tool.name.startsWith("seep_")) : [];
        if (!toolName) return finish(null, tools);
        if (!tools.some((tool) => tool.name === toolName)) throw new Error("Seep MCP 未提供此工具");
        const result = await request("tools/call", { name: toolName, arguments: args });
        finish(null, result);
      } catch (error) { finish(new Error(`${error.message}${stderr ? `\n${stderr.slice(-1000)}` : ""}`)); }
    })();
  });
}

class SeepIntegration {
  constructor(dataDir) {
    this.dataDir = path.resolve(dataDir);
    this.defaultRoot = path.join(this.dataDir, "seep-reverse-lab");
    this.configFile = path.join(this.dataDir, "seep.json");
    try {
      const config = JSON.parse(fs.readFileSync(this.configFile, "utf8"));
      this.config = config && typeof config === "object" && !Array.isArray(config) ? config : {};
    }
    catch { this.config = {}; }
    this.cloning = false;
  }

  get root() { return typeof this.config.root === "string" && this.config.root ? this.config.root : this.defaultRoot; }
  get python() { return typeof this.config.python === "string" && this.config.python ? this.config.python : "python"; }
  save() {
    fs.mkdirSync(this.dataDir, { recursive: true });
    const temp = `${this.configFile}.${randomUUID()}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.config, null, 2) + "\n");
    fs.renameSync(temp, this.configFile);
  }
  requiredRoot() {
    if (!isSeepRoot(this.root)) throw new Error("请先获取 Seep 项目或选择已有仓库");
    return fs.realpathSync(this.root);
  }
  status() {
    const root = this.root;
    const installed = isSeepRoot(root);
    let revision = "";
    if (installed) {
      try {
        const head = fs.readFileSync(path.join(root, ".git", "HEAD"), "utf8").trim();
        revision = head.startsWith("ref: ") ? fs.readFileSync(path.join(root, ".git", head.slice(5)), "utf8").trim().slice(0, 12) : head.slice(0, 12);
      } catch { /* local copy may not have Git metadata */ }
    }
    return { installed, root, revision, python: this.python, cloning: this.cloning,
      kbAvailable: installed && fs.existsSync(path.join(root, KB)), mcpAvailable: installed && fs.existsSync(path.join(root, SERVER)), source: REPOSITORY };
  }
  connect(directory) {
    if (typeof directory !== "string" || !isSeepRoot(directory)) throw new Error("所选目录不是完整的 Seep-Reverse-Lab 仓库");
    this.config.root = fs.realpathSync(directory);
    this.save();
    return this.status();
  }
  setPython(executable) {
    if (typeof executable !== "string" || !fs.statSync(executable).isFile()) throw new Error("请选择 Python 可执行文件");
    this.config.python = fs.realpathSync(executable);
    this.save();
    return this.status();
  }
  async clone() {
    if (this.cloning) throw new Error("Seep 项目正在获取中");
    if (fs.existsSync(this.defaultRoot)) {
      if (isSeepRoot(this.defaultRoot)) return this.connect(this.defaultRoot);
      throw new Error(`目标目录已存在但不是完整的 Seep 仓库：${this.defaultRoot}`);
    }
    fs.mkdirSync(this.dataDir, { recursive: true });
    const temp = path.join(this.dataDir, `seep-download-${randomUUID()}`);
    this.cloning = true;
    try {
      await runGitClone(temp);
      if (!isSeepRoot(temp)) throw new Error("仓库缺少 Seep MCP 或知识库，未连接");
      fs.renameSync(temp, this.defaultRoot);
      return this.connect(this.defaultRoot);
    } finally {
      this.cloning = false;
      if (fs.existsSync(temp)) fs.rmSync(temp, { recursive: true, force: true });
    }
  }
  kbRoot() { return path.join(this.requiredRoot(), KB); }
  search(input) {
    const query = String(input || "").trim();
    if (query.length < 2 || query.length > 120) throw new Error("请输入 2–120 个字符的关键词");
    const base = this.kbRoot();
    const results = [];
    const visit = (directory) => {
      for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
        const file = path.join(directory, entry.name);
        if (entry.isDirectory()) visit(file);
        else if (entry.isFile() && entry.name.endsWith(".md") && fs.statSync(file).size <= 1024 * 1024) {
          const content = fs.readFileSync(file, "utf8");
          const lower = content.toLocaleLowerCase();
          const needle = query.toLocaleLowerCase();
          const index = lower.indexOf(needle);
          const nameMatch = entry.name.toLocaleLowerCase().includes(needle);
          if (index < 0 && !nameMatch) continue;
          const body = content.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n|$)/, "").trim() || content;
          const bodyIndex = body.toLocaleLowerCase().indexOf(needle);
          const start = Math.max(0, bodyIndex - 90);
          const excerpt = bodyIndex < 0 ? body.slice(0, 240) : body.slice(start, bodyIndex + query.length + 170);
          results.push({ path: path.relative(base, file).replace(/\\/g, "/"), title: content.match(/^#\s+(.+)/m)?.[1] || entry.name,
            excerpt: excerpt.replace(/\s+/g, " ").trim(), score: (nameMatch ? 4 : 0) + (index >= 0 ? 1 : 0) });
        }
      }
    };
    visit(base);
    return results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path)).slice(0, 30).map(({ score, ...result }) => result);
  }
  read(relative) {
    if (typeof relative !== "string" || !relative.endsWith(".md") || path.isAbsolute(relative) || relative.split(/[\\/]/).includes("..")) {
      throw new Error("知识库路径无效");
    }
    const base = fs.realpathSync(this.kbRoot());
    const file = fs.realpathSync(path.join(base, relative));
    if (!file.startsWith(base + path.sep) || !fs.statSync(file).isFile()) throw new Error("知识库路径越界");
    const content = fs.readFileSync(file, "utf8");
    return { path: relative, content: content.slice(0, 60000), truncated: content.length > 60000 };
  }
  tools() { return mcpSession({ root: this.requiredRoot(), python: this.python }); }
  call(input) {
    if (!input || typeof input.name !== "string" || !/^seep_[a-z0-9_]+$/.test(input.name)
      || !input.args || typeof input.args !== "object" || Array.isArray(input.args)
      || JSON.stringify(input.args).length > 32768) throw new Error("Seep 工具参数无效");
    return mcpSession({ root: this.requiredRoot(), python: this.python, toolName: input.name, args: input.args });
  }
}

module.exports = { SeepIntegration, isSeepRoot, seepServerConfig, mcpSession };
