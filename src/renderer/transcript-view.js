"use strict";

// 工作步骤展示：借鉴 DSH 的 Work details（dsh-client-ui-chat 的 presentation-policy）。
// 偏好只改变呈现，不改会话数据；任何一档都不会隐藏最终答复。
//   compact  简洁     只看结果：运行中的执行批次收起且不显示当前操作，思考行不留摘要
//   standard 标准     重要步骤与结果：运行中批次收起，标题实时显示正在执行的操作
//   detailed 详细     本轮运行期间直接平铺步骤，历史批次保留摘要入口
//   verbose  完全展开 不收起整轮过程，也不分批，所有步骤直接平铺
// 收起时机与档位独立：回答结束后立即收起，或保留到下一条消息发出时再收起。
(function initTranscriptView(root, factory) {
  const api = factory(root);
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiTranscriptView = api;
})(typeof window !== "undefined" ? window : globalThis, function createTranscriptViewApi(root) {
  const MODES = ["compact", "standard", "detailed", "verbose"];
  const COLLAPSE_TIMINGS = ["completion", "next-input"];
  const DEFAULT_MODE = "standard";
  const DEFAULT_COLLAPSE_TIMING = "next-input";
  const MODE_STORAGE_KEY = "piDesktop.transcriptView";
  const TIMING_STORAGE_KEY = "piDesktop.collapseTiming";

  const MODE_LABELS = { compact: "简洁", standard: "标准", detailed: "详细", verbose: "完全展开" };
  const MODE_DESCRIPTIONS = {
    compact: "每批步骤只显示操作类型摘要，点击查看工具记录",
    standard: "说明与操作摘要交替展示，运行中显示当前任务，点击展开一批步骤",
    detailed: "本轮运行时直接平铺步骤，历史步骤按批次收起；工具输出仍按需展开",
    verbose: "运行和历史步骤始终平铺，保留全部说明；工具输出仍按需展开",
  };
  const TIMING_LABELS = { completion: "回答结束后", "next-input": "下次有新消息时" };

  // stepGrouping：collapsed = 执行批次始终收成一行；history = 运行中展开、历史收起；none = 不分批平铺。
  const POLICIES = {
    compact: { mode: "compact", foldCompletedTurns: true, stepGrouping: "collapsed", liveProcessDetail: false, settledReasoningPreview: false },
    standard: { mode: "standard", foldCompletedTurns: true, stepGrouping: "collapsed", liveProcessDetail: true, settledReasoningPreview: true },
    detailed: { mode: "detailed", foldCompletedTurns: true, stepGrouping: "history", liveProcessDetail: true, settledReasoningPreview: true },
    verbose: { mode: "verbose", foldCompletedTurns: false, stepGrouping: "none", liveProcessDetail: false, settledReasoningPreview: true },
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
        try { listener(policy); } catch (error) { console.warn(`[pi-desktop] 工作步骤展示刷新失败: ${error && error.message ? error.message : error}`); }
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
