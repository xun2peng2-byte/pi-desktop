"use strict";

// 工作步骤展示。默认只在对话里展示有意义的操作，完整记录仍可在审阅栏查看。
// 偏好只改变呈现，不改会话数据；任何一档都不会隐藏最终答复。
//   compact  简洁     保留正文、当前重要操作和失败提示
//   standard 标准     展示说明和重要操作摘要，隐藏常规读取和内部推理
//   detailed 详细     本轮运行期间直接平铺步骤，历史批次保留摘要入口
//   verbose  完全展开 不收起整轮过程，也不分批，所有步骤直接平铺
// 标准和详细档可选择回答结束后收起，或保留到下一条消息发出时。
(function initTranscriptView(root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiTranscriptView = api;
})(typeof window !== "undefined" ? window : globalThis, function createTranscriptViewApi(root) {
  const MODES = ["compact", "standard", "detailed", "verbose"];
  const COLLAPSE_TIMINGS = ["completion", "next-input"];
  const DEFAULT_MODE = "standard";
  const DEFAULT_COLLAPSE_TIMING = "completion";
  const MODE_STORAGE_KEY = "piDesktop.transcriptView";
  const TIMING_STORAGE_KEY = "piDesktop.collapseTiming";

  const MODE_LABELS = { compact: "简洁", standard: "标准", detailed: "详细", verbose: "完全展开" };
  const MODE_DESCRIPTIONS = {
    compact: "仅显示关键改动、命令与失败提示，完成后自动折叠工作过程",
    standard: "自动聚合探索步骤，完成后收起为「已工作 Xs」，聚焦最终答复",
    detailed: "运行时逐项展开每步操作，完成后自动折叠为「已工作 Xs」",
    verbose: "始终逐项展开所有思考、探索与工具步骤，不自动收起",
  };
  const TIMING_LABELS = { completion: "回答结束后", "next-input": "下次有新消息时" };

  // stepGrouping：collapsed = 执行批次始终收成一行；history = 运行中展开、历史收起；none = 不分批平铺。
  const POLICIES = {
    compact: { mode: "compact", foldCompletedTurns: true, stepGrouping: "collapsed", showToolDetails: false },
    standard: { mode: "standard", foldCompletedTurns: true, stepGrouping: "collapsed", showToolDetails: false },
    detailed: { mode: "detailed", foldCompletedTurns: true, stepGrouping: "history", showToolDetails: true },
    verbose: { mode: "verbose", foldCompletedTurns: false, stepGrouping: "none", showToolDetails: true },
  };
  // 同一组选择返回同一个冻结对象，调用方可以直接比较引用。
  const TIMING_POLICIES = Object.fromEntries(COLLAPSE_TIMINGS.map((collapseTiming) => [
    collapseTiming,
    Object.fromEntries(MODES.map((mode) => [mode, Object.freeze({ ...POLICIES[mode], collapseTiming })])),
  ]));

  function normalizeMode(value) {
    return MODES.includes(value) ? value : DEFAULT_MODE;
  }

  function normalizeCollapseTiming(value) {
    return COLLAPSE_TIMINGS.includes(value) ? value : DEFAULT_COLLAPSE_TIMING;
  }

  function policyFor(mode, collapseTiming) {
    return TIMING_POLICIES[normalizeCollapseTiming(collapseTiming)][normalizeMode(mode)];
  }

  function readStored(storage, key) {
    try { return storage ? storage.getItem(key) : null; } catch { return null; }
  }

  function writeStored(storage, key, value) {
    try { if (storage) storage.setItem(key, value); } catch { /* 持久化失败只影响下次启动 */ }
  }

  /** 偏好存储：读写 localStorage，变化时通知订阅者并同步根节点的 data-transcript-view。 */
  function createStore(storage, doc) {
    let mode = normalizeMode(readStored(storage, MODE_STORAGE_KEY));
    let collapseTiming = normalizeCollapseTiming(readStored(storage, TIMING_STORAGE_KEY));
    const listeners = new Set();
    const applyRoot = () => {
      if (doc && doc.documentElement) doc.documentElement.dataset.transcriptView = mode;
    };
    const emit = () => {
      applyRoot();
      const policy = policyFor(mode, collapseTiming);
      for (const listener of [...listeners]) {
        try { listener(policy); } catch (error) { console.warn(`[pi-desktop] 工作步骤展示刷新失败: ${errorText(error)}`); }
      }
    };
    applyRoot();
    return {
      getMode: () => mode,
      getCollapseTiming: () => collapseTiming,
      policy: () => policyFor(mode, collapseTiming),
      setMode(value) {
        const next = normalizeMode(value);
        if (next === mode) return false;
        mode = next;
        writeStored(storage, MODE_STORAGE_KEY, mode);
        emit();
        return true;
      },
      setCollapseTiming(value) {
        const next = normalizeCollapseTiming(value);
        if (next === collapseTiming) return false;
        collapseTiming = next;
        writeStored(storage, TIMING_STORAGE_KEY, collapseTiming);
        emit();
        return true;
      },
      subscribe(listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
    };
  }

  let storage = null;
  try { storage = root && root.localStorage ? root.localStorage : null; } catch { storage = null; }
  const store = createStore(storage, root && root.document);

  return {
    MODES,
    COLLAPSE_TIMINGS,
    DEFAULT_MODE,
    DEFAULT_COLLAPSE_TIMING,
    MODE_LABELS,
    MODE_DESCRIPTIONS,
    TIMING_LABELS,
    normalizeMode,
    normalizeCollapseTiming,
    policyFor,
    createStore,
    ...store,
  };
});
