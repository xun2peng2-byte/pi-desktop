"use strict";

// 内置 provider 目录里 MiniMax 只有 M2.7 / M3：M4（2026-12-03 发布）缺失，
// models.dev 远程目录能补到，但离线或首启时界面里没有 M4，故写进内置目录。
// 数据来源：platform.minimax.io（1M 上下文、$0.80/$3.10/$0.05、effort 五档且不可关闭、
// temperature 不支持）与 models.dev 的 minimax / minimax-cn 条目。
// 补丁是幂等的 JSON 合并；pi-runtime.js 每次安装/更新后重新应用。

const fs = require("fs");
const path = require("path");

const DATA_REL = path.join("node_modules", "@earendil-works", "pi-ai", "dist", "providers", "data");
const CATALOG_KEY = "chat:MiniMax-M4";

// MiniMax 思考默认开启且无法关闭（disabled 会 400），因此 off 显式置 null；
// xhigh/max 必须显式映射，否则 pi 会回退到 high。
const THINKING_LEVEL_MAP = Object.freeze({
  off: null,
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "xhigh",
  max: "max",
});

const IMAGE_LIMITS = Object.freeze({
  images: {
    resize: { maxWidth: 2000, maxHeight: 2000, maxBytes: 4718592, jpegQuality: 80 },
  },
});

const PROVIDERS = Object.freeze([
  {
    file: "minimax.json",
    id: "minimax",
    baseUrl: "https://api.minimax.io/anthropic",
    cost: { input: 0.8, output: 3.1, cacheRead: 0.05, cacheWrite: 0 },
  },
  {
    file: "minimax-cn.json",
    id: "minimax-cn",
    baseUrl: "https://api.minimaxi.com/anthropic",
    cost: { input: 0.7491, output: 2.9963, cacheRead: 0.0449, cacheWrite: 0 },
  },
]);

function modelEntry({ id, baseUrl, cost }) {
  return {
    id: "MiniMax-M4",
    name: "MiniMax-M4",
    api: "anthropic-messages",
    provider: id,
    baseUrl,
    reasoning: true,
    input: ["text", "image"],
    cost: { ...cost },
    contextWindow: 1000000,
    maxTokens: 262144,
    thinkingLevelMap: { ...THINKING_LEVEL_MAP },
    compat: { forceAdaptiveThinking: true, supportsTemperature: false },
    inputLimits: structuredClone(IMAGE_LIMITS),
    type: "chat",
  };
}

function patchCatalogFile(file, entry) {
  let data;
  try {
    data = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (error) {
    return { ok: false, reason: error && error.code === "ENOENT" ? "missing" : "read-failed" };
  }
  const group = data?.["anthropic-messages"];
  if (!group || typeof group !== "object") return { ok: false, reason: "unexpected-format" };
  if (group[CATALOG_KEY]) return { ok: true, applied: false };
  group[CATALOG_KEY] = entry;
  try {
    fs.writeFileSync(file, JSON.stringify(data));
  } catch {
    return { ok: false, reason: "write-failed" };
  }
  return { ok: true, applied: true };
}

/** 把 MiniMax-M4 补进内置 MiniMax 目录（minimax / minimax-cn）；幂等。 */
function applyMinimaxM4Patch(piDir) {
  if (typeof piDir !== "string" || !piDir) return { ok: false, reason: "bad dir" };
  let applied = false;
  for (const provider of PROVIDERS) {
    const result = patchCatalogFile(path.join(piDir, DATA_REL, provider.file), modelEntry(provider));
    if (!result.ok) return result;
    applied = applied || result.applied;
  }
  return { ok: true, applied };
}

module.exports = { applyMinimaxM4Patch };
