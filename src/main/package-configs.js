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
