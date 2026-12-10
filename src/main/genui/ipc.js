"use strict";

// 渲染层 ⇄ 主进程：编译 ```dil 源码、读写界面状态、记录界面问题。编译在主进程做（需要 node:vm 只解析不执行地校验片段），
// 流式输出时同一段源码的前缀会反复到来，结果按源码缓存。

let compilerModule = null;
function compileGenui(source) {
  if (!compilerModule) compilerModule = require("./compiler");
  return compilerModule.compile(source);
}
const { errorText } = require("../error-text");

const CACHE_LIMIT = 64;

function createCompileCache(limit = CACHE_LIMIT) {
  const cache = new Map();
  return (source) => {
    const text = typeof source === "string" ? source : "";
    const hit = cache.get(text);
    if (hit) {
      cache.delete(text);
      cache.set(text, hit);
      return hit;
    }
    const result = compileGenui(text);
    cache.set(text, result);
    if (cache.size > limit) cache.delete(cache.keys().next().value);
    return result;
  };
}

function registerGenuiIpc({ ipcMain, store, sandboxRequester = null }) {
  const compileCached = createCompileCache();
  const handle = (channel, run) => ipcMain.handle(channel, async (_event, payload) => {
    try {
      return { ok: true, ...run(payload || {}) };
    } catch (error) {
      return { ok: false, error: errorText(error) };
    }
  });
  handle("genui:compile", ({ source }) => {
    const result = compileCached(source);
    return {
      code: result.code,
      constants: result.constants,
      stateKeys: result.stateKeys,
      fallbackMarkdown: result.fallbackMarkdown,
      diagnostics: result.diagnostics.slice(0, 50),
      diagnosticSummary: result.diagnosticSummary,
      sites: result.sites,
    };
  });
  handle("genui:state:list", ({ sessionFile }) => ({ views: store.list(sessionFile) }));
  handle("genui:state:save", ({ sessionFile, ...view }) => store.save(sessionFile, view));
  handle("genui:problems:report", ({ sessionFile, ...report }) => store.reportProblems(sessionFile, report));
  // 渲染层交回一次「试跑」的结果（同轮自动修正的校验，见 genui/autofix.js）
  handle("genui:validate:result", ({ id, result }) => ({ settled: !!sandboxRequester && sandboxRequester.settle(String(id || ""), result) }));
}

module.exports = { registerGenuiIpc, createCompileCache };
