"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const SHARED_IDS = new Set(["agent-default-model", "llm-deepseek", "llm-deepseek-account", "llm-pi-ai"]);
const SOURCE_PROFILES = ["web", "desktop"];

// Preserve DSH expressions as data; importing configuration must never evaluate !!js.
class DshExpression {
  constructor(value) { this.value = value; }
}
// js-yaml 只在读写 DSH 配置时用到，推迟到首次使用再加载，不占主进程启动时间。
let yamlRuntime = null;
function yamlWithSchema() {
  if (yamlRuntime) return yamlRuntime;
  const yaml = require("js-yaml");
  const schema = yaml.DEFAULT_SCHEMA.extend(new yaml.Type("tag:yaml.org,2002:js", {
    kind: "scalar",
    construct: (value) => new DshExpression(value),
    instanceOf: DshExpression,
    represent: (value) => value.value,
  }));
  yamlRuntime = { yaml, schema };
  return yamlRuntime;
}

function readPatch(file, fsImpl) {
  let text;
  try { text = fsImpl.readFileSync(file, "utf8"); }
  catch (error) { if (error.code === "ENOENT") return []; throw error; }
  const { yaml, schema } = yamlWithSchema();
  const entries = yaml.load(text, { schema, filename: file });
  if (!Array.isArray(entries)) throw new Error(`DSH 配置必须是 patch 数组：${file}`);
  return entries;
}

function dshHome({ runtime, env = process.env } = {}) {
  if (runtime?.isWsl) {
    return runtime.toHostPath(runtime.run(["sh", "-lc", 'printf "%s" "${DSH_HOME:-$HOME/.dsh}"']));
  }
  return env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

function mergeConfig(previous = {}, next = {}) {
  return {
    ...previous,
    ...next,
    ...(previous.providers || next.providers
      ? { providers: { ...previous.providers, ...next.providers } }
      : {}),
  };
}

function readDshProfileConfig({ fsImpl = fs, home, ...options } = {}) {
  const root = home || dshHome(options);
  const entries = new Map();
  const profiles = [];
  for (const profile of [...SOURCE_PROFILES, "acp"]) {
    const patch = readPatch(path.join(root, "profiles", profile, "cordis.patch.yml"), fsImpl);
    const shared = patch.filter((entry) => entry && SHARED_IDS.has(entry.id) && entry.config);
    if (shared.length && profile !== "acp") profiles.push(profile);
    for (const entry of shared) {
      entries.set(entry.id, { id: entry.id, config: mergeConfig(entries.get(entry.id)?.config, entry.config) });
    }
    if (profile === "acp") {
      const acp = patch.find((entry) => entry?.id === "acp");
      if (acp?.config?.provider && acp.config.model) entries.set("acp-selection", { config: acp.config });
    }
  }
  const defaultModel = entries.get("agent-default-model")?.config;
  const selected = entries.get("acp-selection")?.config || defaultModel;
  entries.delete("acp-selection");
  const selection = selected ? modelSelection(selected) : null;
  return { home: root, profiles, entries: [...entries.values()], selection };
}

function modelSelection(config) {
  if (typeof config.provider !== "string" || !config.provider.trim()
    || typeof config.model !== "string" || !config.model.trim()) {
    throw new Error("DSH 默认模型需要有效的 provider 和 model");
  }
  return {
    model: { provider: config.provider, id: config.model },
    ...(typeof config.reasoningEffort === "string" ? { thinkingLevel: config.reasoningEffort } : {}),
  };
}

function prepareDshConfig(options = {}) {
  const config = readDshProfileConfig(options);
  if (!config.profiles.length) return { ...config, launchArgs: ["--profile", "acp"], dispose() {} };
  const fsImpl = options.fsImpl || fs;
  const dir = fsImpl.mkdtempSync(path.join(os.tmpdir(), "pi-dsh-config-"));
  const file = path.join(dir, "shared.yml");
  // ACP 在 initialize 时检查部署默认路由的图片能力，不能等 session/new 后才切模型。
  const entries = config.selection ? [...config.entries, { id: "acp", config: {
    provider: config.selection.model.provider, model: config.selection.model.id,
  } }] : config.entries;
  const { yaml, schema } = yamlWithSchema();
  try {
    fsImpl.writeFileSync(file, yaml.dump(entries, { schema }), { mode: 0o600 });
  } catch (error) {
    fsImpl.rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const agentFile = options.runtime?.isWsl ? options.runtime.toAgentPath(file) : file;
  return {
    ...config,
    launchArgs: ["--profile", "acp", "--patch", agentFile],
    dispose: () => fsImpl.rmSync(dir, { recursive: true, force: true }),
  };
}

module.exports = { readDshProfileConfig, prepareDshConfig };
