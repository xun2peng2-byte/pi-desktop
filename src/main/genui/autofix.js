"use strict";

// 智能界面的同轮自动修正：模型一次回答结束时（pi 扩展的 turn_end），把回答里写完的 ```dil 块
// 编译一遍，并请渲染层在隔离沙箱里试跑一遍（模型代码只在那里执行，主进程从不运行它），
// 汇成问题清单。有会让内容缺失或报错的问题时，交回一段隐藏上下文让模型在同一次回答里立刻重写，
// 并通知渲染层把出错的旧界面折叠起来。
//
//   pi 扩展 ──genui-validate──► ArtifactBridge ──► validateAnswer ──► compile（主进程，只解析）
//                                                                └─► runInSandbox（渲染层 pi-genui 沙箱）

const { split } = require("../../renderer/genui-segments");
const { collectProblems, formatProblem, sourceHash, errorText } = require("../../renderer/genui-problems");

const AUTOFIX_TYPE = "pi-desktop-genui-autofix";
// 一次回答最多自动重写几轮：修不好的问题留给用户（界面下方的「让模型修复」）。
const MAX_ROUNDS = 2;
const MAX_BLOCKS = 6;
const MAX_CONTEXT_CHARS = 8000;
// 这些沙箱故障是模型代码造成的（死循环、失控刷新）；启动失败之类的宿主故障不算模型的问题。
const MODEL_SANDBOX_STAGES = new Set(["timeout", "quarantine"]);

/** 回答文本里已经写完的 ```dil 块（未闭合的不算），按出现顺序。 */
function closedBlocks(texts) {
  const out = [];
  for (const text of Array.isArray(texts) ? texts : []) {
    if (typeof text !== "string" || !text.includes("```")) continue;
    for (const segment of split(text)) {
      if (segment.kind === "dil" && segment.closed && segment.source.trim()) out.push(segment.source);
    }
  }
  return out.slice(0, MAX_BLOCKS);
}

function titleOf(source) {
  const match = /<title\b[^>]*>([^<{]{1,60})<\/title>/.exec(source);
  return match ? match[1].trim() : "";
}

/**
 * 校验一组界面源码。runInSandbox({ code, constants }) 返回首轮渲染的素材
 * （{ error, stage, faults, unknown, lint, label } / { timeout } / { unavailable }），不可用时只做编译检查。
 */
async function validateBlocks(sources, { compile, runInSandbox = null }) {
  // 各界面各占一个 Worker，并行试跑：死循环的界面要等满看门狗，不该拖住其他界面
  return Promise.all(sources.map(async (source) => {
    const compiled = compile(source);
    let run = null;
    if (runInSandbox) {
      try {
        run = await runInSandbox({ code: compiled.code, constants: compiled.constants });
      } catch {
        run = null;
      }
    }
    const usable = !!run && !run.timeout && !run.unavailable && !(run.stage && !MODEL_SANDBOX_STAGES.has(run.stage));
    const errors = usable && run.error ? [{ message: `界面计算出错：${errorText(run.error)}`, origin: run.stage ? "sandbox" : "render" }] : [];
    const problems = collectProblems({
      errors,
      diagnostics: compiled.diagnostics,
      sites: compiled.sites,
      faults: usable ? run.faults : [],
      unknown: usable ? run.unknown : [],
      lint: usable && Array.isArray(run.lint) ? run.lint : [],
    });
    return { hash: sourceHash(source), label: (usable && run.label) || titleOf(source), problems, ran: usable };
  }));
}

/** 给模型的隐藏上下文：要它立刻重写出错的界面。 */
function autofixContext(broken) {
  const lines = [];
  let size = 0;
  for (const block of broken) {
    const part = [`- ${block.label ? `「${block.label}」` : "（未命名界面）"}`, ...block.problems.map((p) => `  - ${formatProblem(p)}`)];
    const length = part.join("\n").length;
    if (size + length > MAX_CONTEXT_CHARS) {
      lines.push("- ……其余问题过长，已省略");
      break;
    }
    lines.push(...part);
    size += length;
  }
  return [
    "genui_autofix：你刚才回答里的智能界面（```dil）在桌面端试运行时发现了问题，用户看到的界面会缺内容或报错。行号是该 ```dil 块内的行：",
    ...lines,
    `现在直接输出修正后的完整 \`\`\`dil 块${broken.length > 1 ? "（多个界面按原顺序各输出一块）" : ""}，整块重写，不要只给改动的片段。` +
      "块前后最多一句话：不要道歉，不要解释改了什么，也不要重复之前块外的说明。桌面端会把出错的旧界面折叠起来，用新块代替。",
  ].join("\n");
}

/** 问题的指纹：不含行号（重写后行号会变），用来识别「重写了一遍问题还是一样」。 */
function signatureOf(broken) {
  return JSON.stringify(broken.map((block) => block.problems.map((p) => `${p.snippet || ""}|${p.message}`)));
}

/**
 * 是否让模型立刻重写。只有「编译器猜着修好了结构」这类轻微问题时不打扰；
 * 超过轮数上限、或重写后问题一模一样（模型修不好）时停下，留给用户决定。
 */
function decide(blocks, { attempt = 0, previous = "" } = {}) {
  const broken = blocks.filter((block) => block.problems.some((p) => !p.minor));
  if (!broken.length) return { fix: false, reason: "clean" };
  const signature = signatureOf(broken);
  if (!Number.isInteger(attempt) || attempt < 0 || attempt >= MAX_ROUNDS) return { fix: false, reason: "limit", signature };
  if (signature === previous) return { fix: false, reason: "unchanged", signature };
  return { fix: true, signature, hashes: broken.map((block) => block.hash), context: autofixContext(broken) };
}

/** 校验一次回答并给出决定：{ fix, reason?, signature?, hashes?, context?, blocks }。 */
async function validateAnswer({ texts, attempt = 0, previous = "" } = {}, { compile, runInSandbox = null }) {
  const sources = closedBlocks(texts);
  if (!sources.length) return { fix: false, reason: "none", blocks: [] };
  const blocks = await validateBlocks(sources, { compile, runInSandbox });
  return { ...decide(blocks, { attempt, previous: typeof previous === "string" ? previous : "" }), blocks };
}

/**
 * 主进程 → 渲染层的「试跑」请求：发到主窗口，等它经 genui:validate:result 交回结果。
 * 没有窗口、窗口不应答时返回 null（只做编译检查）。
 */
function createSandboxRequester({ getWindow, timeoutMs = 7000 }) {
  const pending = new Map();
  let seq = 0;
  function request(payload) {
    const win = typeof getWindow === "function" ? getWindow() : null;
    if (!win || win.isDestroyed() || !win.webContents || win.webContents.isDestroyed()) return Promise.resolve(null);
    const id = `v${++seq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve(null);
      }, timeoutMs);
      pending.set(id, (result) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve(result && typeof result === "object" ? result : null);
      });
      win.webContents.send("genui:validate", { id, code: payload.code, constants: payload.constants });
    });
  }
  function settle(id, result) {
    const done = pending.get(id);
    if (!done) return false;
    done(result);
    return true;
  }
  return { request, settle, get pendingCount() { return pending.size; } };
}

module.exports = {
  AUTOFIX_TYPE,
  MAX_ROUNDS,
  closedBlocks,
  validateBlocks,
  validateAnswer,
  decide,
  autofixContext,
  createSandboxRequester,
};
