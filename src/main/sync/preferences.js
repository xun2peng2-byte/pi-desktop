// 跨设备偏好白名单。只按显式字段读取和合并，路径、供应商密钥、执行权限留在本机。
"use strict";

const { BUILTIN_THEME_IDS } = require("../appearance-store");
const MODEL_LIMIT = 200;
const TEXT_CONTROL = /[\u0000-\u001f]/;
const modelText = value => typeof value === "string" && value.length <= MODEL_LIMIT && !TEXT_CONTROL.test(value);
const oneOf = (...values) => value => values.includes(value);

/** 将本机或远程模型值裁成纯标识对，丢弃供应商附加字段。 */
function model(value) {
  if (!value?.provider || !value.modelId || !modelText(value.provider) || !modelText(value.modelId)) {
    throw new Error("同步模型标识无效");
  }
  return { provider: value.provider, modelId: value.modelId };
}

const FIELDS = new Map([
  ["prefs-model", ["lastSelectedModel", model]],
  ["prefs-pi-model", ["lastPiSelectedModel", model]],
  ["prefs-kernel", ["chatKernelMode", oneOf("auto", "pi", "codex", "antigravity-acp")]],
  ["prefs-thinking", ["lastSelectedThinkingLevel", modelText]],
  ["prefs-pin", ["autoPin", value => typeof value === "boolean"]],
  ["prefs-theme", ["appearance.activeTheme", value => BUILTIN_THEME_IDS.has(value)]],
  ["prefs-terminal", ["generalSettings.terminalSuggest", oneOf("auto", "manual", "off")]],
  ["prefs-terminal-thinking", ["generalSettings.terminalAiThinking", oneOf("off", "low", "medium", "high")]],
  ["prefs-terminal-model", ["generalSettings.terminalAiModel", modelText]],
  ["prefs-title-model", ["generalSettings.terminalTitleModel", modelText]],
  ["prefs-review-model", ["generalSettings.reviewModel", modelText]],
  ["prefs-interface", ["generalSettings.intelligentUi", oneOf("rich", "simple", "off")]],
]);

/** 只接受版本支持的偏好键，键名从不直接作为配置路径。 */
function field(key) {
  const descriptor = FIELDS.get(key);
  if (!descriptor) throw new Error("不支持的偏好项，请更新 PI Desktop");
  return descriptor;
}

/** 对本机和服务端使用同一套校验，返回可传输的最小对象。 */
function preferenceData(key, value) {
  const [, check] = field(key);
  if (check === model) return { value: model(value) };
  if (!check(value)) throw new Error("偏好格式无效 " + key);
  return { value };
}

/** 提取配置中实际设置的公开偏好。自定义主题和图片属于本机，不作为内置主题发送。 */
function preferences(config) {
  const selected = new Map();
  for (const [key, [name]] of FIELDS) {
    const [group, nested] = name.split(".");
    const value = nested ? config[group]?.[nested] : config[group];
    if (value == null) continue;
    if (key === "prefs-theme" && !BUILTIN_THEME_IDS.has(value)) continue;
    selected.set(key, preferenceData(key, value));
  }
  return selected;
}

/** 合并单个远端偏好或墓碑，并保留未列入同步的本机字段及资源元数据。 */
function withPreference(config, key, data) {
  const [name] = field(key);
  const [group, nested] = name.split(".");
  const next = nested ? { ...config[group] } : { ...config };
  if (group === "appearance") next.version = 1;
  if (data === null) delete next[nested || group];
  else next[nested || group] = preferenceData(key, data.value).value;
  return nested ? { ...config, [group]: next } : next;
}

module.exports = { preferences, withPreference, preferenceData };
