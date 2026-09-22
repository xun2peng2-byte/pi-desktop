"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const { createRequire } = require("module");
const { getAgentDir } = require("./sessions");

const MAGIC_CONTEXT_PACKAGE = "@cortexkit/pi-magic-context";
const MAGIC_CONTEXT_CONFIG_ID = "magic-context";
const MAGIC_CONTEXT_CONFIG_KIND = "model-picker";
const MAGIC_CONTEXT_CONFIG_FILE = "magic-context.jsonc";
const ADVISOR_PACKAGE = "@juicesharp/rpiv-advisor";
const ADVISOR_CONFIG_ID = "rpiv-advisor";
const ADVISOR_CONFIG_KIND = "advisor-picker";
const ADVISOR_EFFORTS = new Set(["minimal", "low", "medium", "high", "xhigh", "max"]);

function magicContextPackageFile(agentDir) {
  return path.join(agentDir, "npm", "node_modules", "@cortexkit", "pi-magic-context", "package.json");
}

function magicContextConfigHome() {
  const xdgConfigHome = process.env.XDG_CONFIG_HOME;
  if (xdgConfigHome && path.isAbsolute(xdgConfigHome)) return xdgConfigHome;
  const home = process.platform === "win32"
    ? process.env.USERPROFILE || process.env.HOME || os.homedir()
    : process.env.HOME || os.homedir();
  return path.join(home, ".config");
}

function magicContextConfigPath() {
  return path.join(magicContextConfigHome(), "cortexkit", MAGIC_CONTEXT_CONFIG_FILE);
}

function magicContextIsInstalled(agentDir) {
  return fs.existsSync(magicContextPackageFile(agentDir));
}

function magicContextJsonc(agentDir) {
  const packageFile = magicContextPackageFile(agentDir);
  if (!fs.existsSync(packageFile)) throw new Error("Magic Context 尚未安装");
  return createRequire(packageFile)("comment-json");
}

function readMagicContextConfig(agentDir) {
  const file = magicContextConfigPath(agentDir);
  if (!fs.existsSync(file)) return { file, config: {} };
  try {
    const config = magicContextJsonc(agentDir).parse(fs.readFileSync(file, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("根节点必须是对象");
    return { file, config };
  } catch (error) {
    throw new Error(`无法解析 Magic Context 配置：${error.message}`);
  }
}

function magicContextHistorianModel(config) {
  return config.historian && typeof config.historian.model === "string" ? config.historian.model : "";
}

function validateMagicContextHistorianModel(value) {
  const model = typeof value === "string" ? value.trim() : "";
  if (!/^[^\s/]+\/\S+$/.test(model)) throw new Error("请选择有效的压缩模型（provider/model）");
  return model;
}

function getMagicContextConfig(agentDir) {
  const { file, config } = readMagicContextConfig(agentDir);
  return {
    id: MAGIC_CONTEXT_CONFIG_ID,
    kind: MAGIC_CONTEXT_CONFIG_KIND,
    path: file,
    historianModel: magicContextHistorianModel(config),
  };
}

function saveMagicContextConfig(agentDir, payload) {
  const { file, config } = readMagicContextConfig(agentDir);
  const historian = config.historian && typeof config.historian === "object" && !Array.isArray(config.historian)
    ? config.historian
    : {};
  const historianModel = validateMagicContextHistorianModel(payload && payload.historianModel);
  historian.model = historianModel;
  config.historian = historian;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, magicContextJsonc(agentDir).stringify(config, null, 2) + "\n");
  return { id: MAGIC_CONTEXT_CONFIG_ID, kind: MAGIC_CONTEXT_CONFIG_KIND, path: file, historianModel };
}

function advisorPackageFile(agentDir) {
  return path.join(agentDir, "npm", "node_modules", "@juicesharp", "rpiv-advisor", "package.json");
}

function advisorConfigHome() {
  const xdg = String(process.env.XDG_CONFIG_HOME || "").trim();
  if (xdg) {
    const expanded = xdg === "~"
      ? os.homedir()
      : xdg.startsWith("~/")
        ? path.join(os.homedir(), xdg.slice(2))
        : xdg;
    if (path.isAbsolute(expanded)) return expanded;
  }
  return path.join(os.homedir(), ".config");
}

function advisorConfigPath() {
  return path.join(advisorConfigHome(), "rpiv-advisor", "advisor.json");
}

function readAdvisorConfig() {
  const file = advisorConfigPath();
  const legacyFile = path.join(os.homedir(), ".config", "rpiv-advisor", "advisor.json");
  const source = fs.existsSync(file) ? file : legacyFile;
  if (!fs.existsSync(source)) return { file, config: {} };
  try {
    const config = JSON.parse(fs.readFileSync(source, "utf8"));
    if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error("根节点必须是对象");
    return { file, config };
  } catch (error) {
    throw new Error(`无法解析 RPIV Advisor 配置：${error.message}`);
  }
}

function normalizeAdvisorModelKey(value) {
  const key = typeof value === "string" ? value.trim() : "";
  if (key.includes("/")) return key;
  const separator = key.indexOf(":");
  return separator > 0 ? `${key.slice(0, separator)}/${key.slice(separator + 1)}` : key;
}

function getAdvisorConfig() {
  const { file, config } = readAdvisorConfig();
  const enabled = /^[^\s/]+\/\S+$/.test(normalizeAdvisorModelKey(config.modelKey));
  const selection = enabled ? config : config.desktopSelection || {};
  const storedModelKey = normalizeAdvisorModelKey(selection.modelKey);
  const modelKey = /^[^\s/]+\/\S+$/.test(storedModelKey) ? storedModelKey : "";
  const effort = modelKey && ADVISOR_EFFORTS.has(selection.effort) ? selection.effort : "";
  return {
    id: ADVISOR_CONFIG_ID,
    kind: ADVISOR_CONFIG_KIND,
    path: file,
    enabled,
    modelKey,
    effort,
  };
}

function saveAdvisorConfig(_agentDir, payload) {
  const { file, config } = readAdvisorConfig();
  const modelKey = normalizeAdvisorModelKey(payload && payload.modelKey);
  const effort = typeof (payload && payload.effort) === "string" ? payload.effort.trim() : "";
  if (payload?.enabled !== undefined && typeof payload.enabled !== "boolean") throw new Error("Advisor 开关必须是布尔值");
  const enabled = payload?.enabled ?? Boolean(modelKey);
  if (enabled && !modelKey) throw new Error("启用 Advisor 指导前请选择顾问模型");
  if (modelKey && !/^[^\s/]+\/\S+$/.test(modelKey)) throw new Error("请选择有效的顾问模型（provider/model）");
  if (effort && !ADVISOR_EFFORTS.has(effort)) throw new Error("请选择有效的推理等级");
  // 上游通过 modelKey 是否存在启停；桌面只在关闭时记住选择，不改写 guidance。
  if (!enabled && modelKey) config.desktopSelection = { modelKey, effort };
  else delete config.desktopSelection;
  if (enabled) config.modelKey = modelKey;
  else delete config.modelKey;
  if (enabled && effort) config.effort = effort;
  else delete config.effort;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(config, null, 2) + "\n", { encoding: "utf8", mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* Windows / 部分文件系统不支持权限位 */ }
  return { id: ADVISOR_CONFIG_ID, kind: ADVISOR_CONFIG_KIND, path: file, enabled, modelKey, effort: modelKey ? effort : "" };
}

const PACKAGE_CONFIGURATORS = Object.freeze([
  {
    id: MAGIC_CONTEXT_CONFIG_ID,
    kind: MAGIC_CONTEXT_CONFIG_KIND,
    label: "Magic Context",
    matches: (pkg) => pkg.type === "npm" && pkg.name === MAGIC_CONTEXT_PACKAGE,
    isInstalled: magicContextIsInstalled,
    path: magicContextConfigPath,
    get: getMagicContextConfig,
    save: saveMagicContextConfig,
  },
  {
    id: ADVISOR_CONFIG_ID,
    kind: ADVISOR_CONFIG_KIND,
    label: "RPIV Advisor",
    matches: (pkg) => pkg.type === "npm" && pkg.name === ADVISOR_PACKAGE,
    isInstalled: (agentDir) => fs.existsSync(advisorPackageFile(agentDir)),
    path: advisorConfigPath,
    get: getAdvisorConfig,
    save: saveAdvisorConfig,
  },
]);

function configuratorForPackage(pkg) {
  return PACKAGE_CONFIGURATORS.find((configurator) => configurator.matches(pkg)) || null;
}

function configuratorForId(id) {
  return PACKAGE_CONFIGURATORS.find((configurator) => configurator.id === id) || null;
}

function descriptorForPackage(pkg, agentDir) {
  const configurator = configuratorForPackage(pkg);
  if (!configurator || !configurator.isInstalled(agentDir)) return null;
  return { id: configurator.id, kind: configurator.kind, label: configurator.label, path: configurator.path(agentDir) };
}

function requireConfigurator(id) {
  const configurator = configuratorForId(id);
  const agentDir = getAgentDir();
  if (!configurator || !configurator.isInstalled(agentDir)) throw new Error("该包不支持图形化配置");
  return { configurator, agentDir };
}

function getPackageConfig(id) {
  const { configurator, agentDir } = requireConfigurator(id);
  return configurator.get(agentDir);
}

function savePackageConfig(id, payload) {
  const { configurator, agentDir } = requireConfigurator(id);
  return configurator.save(agentDir, payload);
}

module.exports = { descriptorForPackage, getPackageConfig, savePackageConfig };
