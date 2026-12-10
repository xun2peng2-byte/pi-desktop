"use strict";

// 终端工作流仓库（参考 Warp Workflows）：支持内置模板、用户全局模板（JSON 持久化）
// 以及项目级 .pi/workflows/ 与 .warp/workflows/ 目录下的 YAML/JSON 参数化命令模板。

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
let yamlModule = null;
function loadYaml() {
  if (!yamlModule) yamlModule = require("js-yaml");
  return yamlModule;
}

const MAX_WORKFLOWS = 200;
const MAX_YAML_BYTES = 256 * 1024;
const PARAM_PATTERN = /\{\{\s*([A-Za-z0-9_.-]+)(?::([^}]*))?\s*\}\}/g;

const BUILTIN_WORKFLOWS = Object.freeze([
  {
    id: "builtin-git-branch",
    name: "新建并切换 Git 分支",
    command: "git checkout -b {{branch}}",
    description: "基于当前提交创建并切换到新分支",
    tags: ["git"],
    arguments: [{ name: "branch", description: "新分支名称", defaultValue: "feat/" }],
    source: "builtin",
  },
  {
    id: "builtin-git-log",
    name: "查看最近提交历史图谱",
    command: "git log --oneline --graph --decorate -n {{count:20}}",
    description: "以紧凑分支图谱查看最近 N 条提交",
    tags: ["git"],
    arguments: [{ name: "count", description: "显示条数", defaultValue: "20" }],
    source: "builtin",
  },
  {
    id: "builtin-git-stash",
    name: "暂存当前改动并备注",
    command: "git stash push -m \"{{message:wip}}\"",
    description: "将工作区修改压入 stash 栈并附带描述",
    tags: ["git"],
    arguments: [{ name: "message", description: "暂存说明", defaultValue: "wip" }],
    source: "builtin",
  },
  {
    id: "builtin-git-reset-soft",
    name: "撤回最近提交并保留改动",
    command: "git reset --soft HEAD~{{steps:1}}",
    description: "软回退 N 个提交，所有改动保留在暂存区",
    tags: ["git"],
    arguments: [{ name: "steps", description: "回退步数", defaultValue: "1" }],
    source: "builtin",
  },
  {
    id: "builtin-docker-logs",
    name: "实时跟踪 Docker 容器日志",
    command: "docker logs -f --tail {{lines:200}} {{container}}",
    description: "持续跟踪指定容器最近 N 行日志输出",
    tags: ["docker"],
    arguments: [
      { name: "lines", description: "末尾行数", defaultValue: "200" },
      { name: "container", description: "容器名称或 ID", defaultValue: "" },
    ],
    source: "builtin",
  },
  {
    id: "builtin-docker-exec",
    name: "进入 Docker 容器 Shell",
    command: "docker exec -it {{container}} {{shell:/bin/sh}}",
    description: "以交互终端方式进入运行中的容器",
    tags: ["docker"],
    arguments: [
      { name: "container", description: "容器名称或 ID", defaultValue: "" },
      { name: "shell", description: "Shell 路径", defaultValue: "/bin/sh" },
    ],
    source: "builtin",
  },
  {
    id: "builtin-port-check",
    name: "查看端口占用情况",
    command: process.platform === "win32"
      ? "netstat -ano | findstr :{{port:3000}}"
      : "lsof -i :{{port:3000}} -n -P",
    description: "检查本机指定端口被哪个进程监听",
    tags: ["network", "system"],
    arguments: [{ name: "port", description: "端口号", defaultValue: "3000" }],
    source: "builtin",
  },
  {
    id: "builtin-find-text",
    name: "在代码库中搜索关键字",
    command: "git grep -n \"{{pattern}}\"",
    description: "在 Git 跟踪文件中快速检索匹配行号",
    tags: ["search", "git"],
    arguments: [{ name: "pattern", description: "搜索关键词或正则", defaultValue: "" }],
    source: "builtin",
  },
  {
    id: "builtin-http-test",
    name: "发送 HTTP 接口探测请求",
    command: "curl -i -X {{method:GET}} \"{{url:http://127.0.0.1:3000/health}}\"",
    description: "查看接口响应头与响应体",
    tags: ["network", "api"],
    arguments: [
      { name: "method", description: "HTTP 方法", defaultValue: "GET" },
      { name: "url", description: "请求地址", defaultValue: "http://127.0.0.1:3000/health" },
    ],
    source: "builtin",
  },
]);

function extractTemplateArguments(command, existingArgs = []) {
  const metaByName = new Map();
  if (Array.isArray(existingArgs)) {
    for (const arg of existingArgs) {
      if (!arg || typeof arg !== "object") continue;
      const name = String(arg.name || "").trim();
      if (!name) continue;
      metaByName.set(name, {
        name,
        description: typeof arg.description === "string" ? arg.description.trim() : "",
        defaultValue: typeof arg.defaultValue === "string"
          ? arg.defaultValue
          : (typeof arg.default_value === "string" ? arg.default_value : ""),
      });
    }
  }
  const ordered = [];
  const seen = new Set();
  for (const match of String(command || "").matchAll(PARAM_PATTERN)) {
    const name = match[1].trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const inlineDefault = typeof match[2] === "string" ? match[2] : "";
    const meta = metaByName.get(name);
    ordered.push({
      name,
      description: meta?.description || "",
      defaultValue: meta?.defaultValue || inlineDefault,
    });
  }
  return ordered;
}

function normalizeWorkflow(raw, { source = "user", filePath = "" } = {}) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  const command = typeof raw.command === "string" ? raw.command.trim() : "";
  if (!name || !command) return null;
  const tags = Array.isArray(raw.tags)
    ? [...new Set(raw.tags.map((t) => String(t || "").trim().toLowerCase()).filter(Boolean))].slice(0, 12)
    : [];
  const id = typeof raw.id === "string" && raw.id.trim()
    ? raw.id.trim()
    : `wf_${crypto.createHash("sha1").update(`${source}:${filePath}:${name}:${command}`).digest("hex").slice(0, 10)}`;
  return {
    id,
    name: name.slice(0, 120),
    command: command.slice(0, 4000),
    description: typeof raw.description === "string" ? raw.description.trim().slice(0, 400) : "",
    tags,
    arguments: extractTemplateArguments(command, raw.arguments),
    source,
    ...(filePath ? { filePath } : {}),
  };
}

function parseWorkflowDocument(text, { source = "user", filePath = "" } = {}) {
  if (typeof text !== "string" || !text.trim()) return [];
  if (Buffer.byteLength(text, "utf8") > MAX_YAML_BYTES) {
    throw new Error("工作流文件内容过大（超过 256 KB）");
  }
  const docs = [];
  const yaml = loadYaml();
  yaml.loadAll(text, (doc) => {
    if (doc != null) docs.push(doc);
  }, { schema: yaml.JSON_SCHEMA });

  const out = [];
  for (const doc of docs) {
    if (Array.isArray(doc)) {
      for (const item of doc) {
        const wf = normalizeWorkflow(item, { source, filePath });
        if (wf) out.push(wf);
      }
    } else if (doc && typeof doc === "object" && Array.isArray(doc.workflows)) {
      for (const item of doc.workflows) {
        const wf = normalizeWorkflow(item, { source, filePath });
        if (wf) out.push(wf);
      }
    } else {
      const wf = normalizeWorkflow(doc, { source, filePath });
      if (wf) out.push(wf);
    }
  }
  return out;
}

class TerminalWorkflows {
  constructor({ file, fsModule = fs } = {}) {
    this.file = file;
    this.fs = fsModule;
  }

  _readUserWorkflows() {
    if (!this.file) return [];
    try {
      const raw = JSON.parse(this.fs.readFileSync(this.file, "utf8"));
      if (!Array.isArray(raw)) return [];
      return raw.map((item) => normalizeWorkflow(item, { source: "user" })).filter(Boolean);
    } catch {
      return [];
    }
  }

  _writeUserWorkflows(items) {
    if (!this.file) throw new Error("未配置工作流存储路径");
    const dir = path.dirname(this.file);
    this.fs.mkdirSync(dir, { recursive: true });
    const temp = `${this.file}.tmp-${process.pid}-${Date.now()}`;
    this.fs.writeFileSync(temp, `${JSON.stringify(items, null, 2)}\n`, "utf8");
    this.fs.renameSync(temp, this.file);
  }

  _scanProjectWorkflows(cwd) {
    if (typeof cwd !== "string" || !cwd.trim()) return [];
    const dirs = [
      path.join(cwd, ".pi", "workflows"),
      path.join(cwd, ".warp", "workflows"),
    ];
    const results = [];
    for (const dir of dirs) {
      let entries;
      try {
        entries = this.fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of entries) {
        if (!entry.isFile() || !/\.(?:ya?ml|json)$/i.test(entry.name)) continue;
        const fullPath = path.join(dir, entry.name);
        try {
          const content = this.fs.readFileSync(fullPath, "utf8");
          const parsed = parseWorkflowDocument(content, { source: "project", filePath: fullPath });
          results.push(...parsed);
        } catch {
          // 跳过格式损坏的单个项目工作流文件
        }
      }
    }
    return results;
  }

  list(cwd = "") {
    const project = this._scanProjectWorkflows(cwd);
    const user = this._readUserWorkflows();
    const builtins = BUILTIN_WORKFLOWS.map((item) => ({
      ...item,
      tags: [...item.tags],
      arguments: item.arguments.map((a) => ({ ...a })),
    }));
    return [...user, ...project, ...builtins];
  }

  save(input) {
    if (!input || typeof input !== "object" || Array.isArray(input)) {
      throw new Error("无效的工作流数据");
    }
    const existing = this._readUserWorkflows();
    const candidateId = typeof input.id === "string" && input.id.trim() && !input.id.startsWith("builtin-")
      ? input.id.trim()
      : `wf_${crypto.randomBytes(5).toString("hex")}`;
    const workflow = normalizeWorkflow({ ...input, id: candidateId }, { source: "user" });
    if (!workflow) throw new Error("请填写工作流名称和命令内容");

    const idx = existing.findIndex((item) => item.id === workflow.id);
    if (idx >= 0) existing[idx] = workflow;
    else {
      if (existing.length >= MAX_WORKFLOWS) throw new Error(`自定义工作流数量已达上限（${MAX_WORKFLOWS}）`);
      existing.unshift(workflow);
    }
    this._writeUserWorkflows(existing);
    return workflow;
  }

  remove(id) {
    const cleanId = typeof id === "string" ? id.trim() : "";
    if (!cleanId) throw new Error("缺少工作流 ID");
    const existing = this._readUserWorkflows();
    const next = existing.filter((item) => item.id !== cleanId);
    if (next.length === existing.length) return { deleted: false };
    this._writeUserWorkflows(next);
    return { deleted: true, id: cleanId };
  }

  importYaml(yamlText) {
    const parsed = parseWorkflowDocument(yamlText, { source: "user" });
    if (!parsed.length) throw new Error("未在 YAML 中解析到有效工作流（需包含 name 与 command 字段）");
    const existing = this._readUserWorkflows();
    const imported = [];
    for (const item of parsed) {
      if (existing.length >= MAX_WORKFLOWS) break;
      const wf = { ...item, id: `wf_${crypto.randomBytes(5).toString("hex")}`, source: "user" };
      existing.unshift(wf);
      imported.push(wf);
    }
    this._writeUserWorkflows(existing);
    return { imported, count: imported.length };
  }
}

module.exports = {
  BUILTIN_WORKFLOWS,
  TerminalWorkflows,
  extractTemplateArguments,
  normalizeWorkflow,
  parseWorkflowDocument,
};
