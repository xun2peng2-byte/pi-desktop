"use strict";

// 智能界面的问题清单：编译诊断、沙箱里被保护罩吞掉的错误、宿主没有的组件、渲染/事件报错汇成一份，
// 聊天里的界面状态条、「让模型修复」消息、下一轮的 genui_diagnostics 与同轮自动修正共用这一份逻辑。
// 渲染层以 window.GenuiProblems 使用，主进程直接 require。
(function initGenuiProblems(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.GenuiProblems = api;
})(typeof window !== "undefined" ? window : null, function createGenuiProblems() {
  const MAX_PROBLEMS = 20;

  // 保护罩吞掉错误时，各位置的后果（写进问题说明）。
  const FAULT_EFFECT = {
    element: "这个元素没有显示",
    text: "这段内容没有显示",
    each: "这个列表没有显示",
    if: "条件按 false 处理",
    prop: "这个属性按未设置处理",
    statement: "这个值按 undefined 处理",
  };

  /** FNV-1a：界面源码指纹（状态找回、同轮自动修正后折叠旧界面都按它认界面）。 */
  function sourceHash(text) {
    const value = String(text == null ? "" : text);
    let h = 0x811c9dc5;
    for (let i = 0; i < value.length; i++) h = Math.imul(h ^ value.charCodeAt(i), 16777619) >>> 0;
    return h.toString(16).padStart(8, "0");
  }

  const problemKey = (p) => `${p.line || 0}|${p.snippet || ""}|${p.message}`;

  /** 一条问题的单行写法。 */
  function formatProblem(p) {
    const where = [p.line ? `第 ${p.line} 行` : "", p.snippet ? `\`${p.snippet}\`` : ""].filter(Boolean).join(" ");
    return where ? `${where}：${p.message}` : p.message;
  }

  const errorText = (error) => {
    const name = error && error.name && error.name !== "Error" ? `${error.name}: ` : "";
    return `${name}${(error && error.message) || "未知错误"}`;
  };

  /**
   * 汇总问题清单（按严重程度大致排序、去重、限量）。
   *   errors       [{ message, origin }]   整体性错误：编译失败、沙箱故障、渲染抛错
   *   eventErrors  [message]               用户操作触发的处理函数报错
   *   diagnostics  编译结果的 diagnostics（含 severity / message / action）
   *   sites        编译结果的 sites（保护罩位置表）
   *   faults       沙箱快照里的 faults（保护罩吞掉的错误）
   *   unknown      宿主没有实现的标签名
   *   lint         宿主组件的属性检查（[{ tag, message }]）：数据画不出来，比如地图点没有经纬度
   * 每条问题：{ severity, line?, snippet?, message, origin, minor? }；minor = 编译器猜着修复了结构，
   * 界面多半照常可用，单独出现时不值得让模型重写一遍。
   */
  function collectProblems({ errors = [], eventErrors = [], diagnostics = [], sites = [], faults = [], unknown = [], lint = [] } = {}) {
    const out = [];
    const seen = new Set();
    const add = (p) => {
      const key = problemKey(p);
      if (seen.has(key) || out.length >= MAX_PROBLEMS) return;
      seen.add(key);
      const item = { severity: p.severity, message: p.message, origin: p.origin };
      if (p.line) item.line = p.line;
      if (p.snippet) item.snippet = p.snippet;
      if (p.minor) item.minor = true;
      out.push(item);
    };
    for (const e of errors) if (e && e.message) add({ severity: "error", message: e.message, origin: e.origin || "render" });
    for (const message of eventErrors) add({ severity: "error", message, origin: "event" });
    for (const d of diagnostics || []) {
      if (!d || (d.severity !== "error" && d.severity !== "warning")) continue;
      add({ severity: d.severity, line: d.line, snippet: d.snippet, message: d.message, origin: "compile", minor: d.action === "recovered_parse" });
    }
    const table = Array.isArray(sites) ? sites : [];
    for (const f of faults || []) {
      if (!f) continue;
      const site = table[f.site] || null;
      const error = f.name === "ChartError" ? f.message : errorText(f);
      const effect = site && FAULT_EFFECT[site.kind];
      add({ severity: "warning", line: site && site.line, snippet: site && site.snippet, message: effect ? `${error}（${effect}）` : error, origin: "render" });
    }
    for (const tag of unknown || []) add({ severity: "warning", snippet: `<${tag}>`, message: "桌面端没有这个组件，只显示了占位", origin: "render" });
    for (const item of lint || []) {
      if (item && item.message) add({ severity: "warning", snippet: item.tag ? `<${item.tag}>` : "", message: String(item.message), origin: "render" });
    }
    return out;
  }

  /** 只留可以写进上下文的字段。 */
  const plainProblem = ({ severity, line, snippet, message }) => {
    const out = { severity, message };
    if (line) out.line = line;
    if (snippet) out.snippet = snippet;
    return out;
  };

  return { collectProblems, formatProblem, problemKey, plainProblem, sourceHash, errorText, FAULT_EFFECT, MAX_PROBLEMS };
});
