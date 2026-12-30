"use strict";

// 模型（聊天里的 database 工具）对数据库的写权限：全局默认 + 按数据源覆盖。
//   readonly 只读（默认）：只能 list / schema / query，execute 一律拒绝
//   ask      修改需确认：每条写语句都要用户在弹窗里批准
//   full     允许修改：普通写语句直接执行；高危语句（DDL、授权、无 WHERE 的 UPDATE/DELETE）仍需确认
// 数据源的「只读保护」优先于一切模式。权限只在主进程判定：桥接令牌会被模型的 shell 继承，
// 不能信任调用方自报的「已批准」。

const MODES = Object.freeze(["readonly", "ask", "full"]);
const DEFAULT_MODE = "readonly";
const INHERIT = "inherit";

const MODE_LABELS = Object.freeze({
  readonly: "只读",
  ask: "修改需确认",
  full: "允许修改",
});

const MODE_HINTS = Object.freeze({
  readonly: "AI 只能查询，不能修改数据",
  ask: "AI 每条修改语句都要你确认后才执行",
  full: "AI 可直接执行修改语句；DROP / TRUNCATE / 无 WHERE 的 UPDATE、DELETE 等高危语句仍需确认",
});

function normalizeMode(mode, fallback = DEFAULT_MODE) {
  return MODES.includes(mode) ? mode : fallback;
}

function normalizeSettings(raw) {
  const value = raw && typeof raw === "object" ? raw : {};
  const sources = {};
  const stored = value.sources && typeof value.sources === "object" ? value.sources : {};
  for (const [id, mode] of Object.entries(stored)) {
    if (id && MODES.includes(mode)) sources[String(id).slice(0, 100)] = mode;
  }
  return { defaultMode: normalizeMode(value.defaultMode), sources };
}

/** 完全权限覆盖 AI 模式，不覆盖数据源本身的只读保护，也不改写原配置。 */
function effectiveMode(settings, source, fullAccess = false) {
  if (source && source.readOnly) return { mode: "readonly", origin: "protected" };
  if (fullAccess === true) return { mode: "full", origin: "fullAccess" };
  const normalized = normalizeSettings(settings);
  const own = source && normalized.sources[String(source.id)];
  return own ? { mode: own, origin: "source" } : { mode: normalized.defaultMode, origin: "default" };
}

/** 设置全局默认（target = "default"）或某个数据源（mode = "inherit" 表示跟随全局）。返回新设置。 */
function applySetting(settings, target, mode) {
  const next = normalizeSettings(settings);
  const key = String(target || "");
  if (!key) throw new Error("缺少权限设置目标");
  if (key === "default") {
    if (!MODES.includes(mode)) throw new Error("未知的数据库 AI 权限模式");
    next.defaultMode = mode;
    return next;
  }
  if (mode === INHERIT) delete next.sources[key];
  else if (MODES.includes(mode)) next.sources[key] = mode;
  else throw new Error("未知的数据库 AI 权限模式");
  return next;
}

function removeSource(settings, sourceId) {
  const next = normalizeSettings(settings);
  delete next.sources[String(sourceId || "")];
  return next;
}

/**
 * 判定一条已分级的写语句：返回 { action: "allow" | "ask" | "deny", reason }。
 * level 来自 classifyWriteSql：write（普通修改）| danger（高危）。
 */
function decide(effective, level) {
  const { mode, origin } = effective;
  if (mode === "readonly") {
    return {
      action: "deny",
      reason: origin === "protected"
        ? "该数据源已开启只读保护，AI 不能修改它"
        : "该数据源的 AI 权限为只读",
    };
  }
  if (mode === "ask") return { action: "ask", reason: "当前权限为「修改需确认」" };
  if (origin === "fullAccess") return { action: "allow", reason: "已开启完全权限" };
  if (level === "danger") return { action: "ask", reason: "高危语句即使在「允许修改」下也需要确认" };
  return { action: "allow", reason: "当前权限为「允许修改」" };
}

module.exports = {
  DEFAULT_MODE,
  INHERIT,
  MODES,
  MODE_HINTS,
  MODE_LABELS,
  applySetting,
  decide,
  effectiveMode,
  normalizeMode,
  normalizeSettings,
  removeSource,
};
