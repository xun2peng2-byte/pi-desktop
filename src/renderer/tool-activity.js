"use strict";

// Run statistics and grouped tool activity.
let runSummary = null; // 本轮运行状态 { startedAt, statsBlock, lastStopReason }（仅一个活跃运行，后台会话事件已被过滤）
let runUiTimer = null;

function ensureRunSummary() {
  if (!runSummary) runSummary = { startedAt: Date.now(), statsBlock: null, lastStopReason: null };
  return runSummary;
}

function hasActiveRunUi() {
  const block = runSummary && runSummary.statsBlock;
  return state.sendPreparing || state.isStreaming || !!(block && !block.finalized);
}

function runUiDelay() {
  if (document.hidden) return 1000;
  const now = Date.now();
  const block = runSummary && runSummary.statsBlock;
  const starts = [];
  if (state.isStreaming && state.runStartedAt) starts.push(state.runStartedAt);
  if (block && !block.finalized) starts.push(block.startedAt);
  return starts.some((startedAt) => now - startedAt < 10000) ? 100 : 1000;
}

function syncRunUiTimer(restart = false) {
  if (restart && runUiTimer) {
    clearTimeout(runUiTimer);
    runUiTimer = null;
  }
  if (!hasActiveRunUi()) {
    if (runUiTimer) clearTimeout(runUiTimer);
    runUiTimer = null;
    return;
  }
  if (!runUiTimer) runUiTimer = setTimeout(tickRunUi, runUiDelay());
}

function tickRunUi() {
  runUiTimer = null;
  tickRunStats();
  updateRunIndicator();
  syncRunUiTimer();
}

document.addEventListener("visibilitychange", () => syncRunUiTimer(true));

/** 把 runStats 块渲染成当前时刻的耗时/成本；重复调用只做最小 DOM 更新。 */
function renderRunStatsEl(el, block) {
  const end = block.endedAt || Date.now();
  const secs = (end - block.startedAt) / 1000;
  const parts = [`<span class="rs-time">${fmtDuration(secs)}</span>`];
  if (block.cost) parts.push(`<span class="rs-cost">$${block.cost.toFixed(4)}</span>`);
  if (block.finalized && block.aborted) parts.push('<span class="rs-stop">已中断</span>');
  else if (block.finalized && block.error) parts.push('<span class="rs-stop rs-error">出错</span>');
  const dot = block.finalized ? "" : '<span class="rs-dot"></span>';
  const html = dot + parts.join(' <span class="rs-sep">·</span> ');
  if (el.innerHTML !== html) el.innerHTML = html;
}

/** 更新本轮耗时；统一调度器在前 10 秒按 100ms、之后按 1s 触发。 */
function tickRunStats() {
  const block = runSummary && runSummary.statsBlock;
  if (block && block.el && !block.finalized) renderRunStatsEl(block.el, block);
}

/** 新建本轮的 runStats 块并插入到指定位置（用户消息之后）。 */
function newRunStatsBlock(afterBlock, { startedAt } = {}) {
  const rs = ensureRunSummary();
  const block = {
    id: nextBlockId(),
    kind: "runStats",
    startedAt: startedAt || rs.startedAt,
    cost: 0,
    endedAt: null,
    finalized: false,
    aborted: false,
    error: false,
  };
  insertBlockAfter(block, afterBlock);
  rs.statsBlock = block;
  tickRunStats();
  syncRunUiTimer(true);
  return block;
}

/** 每条助手消息落地：成本累计到本轮统计块（实时刷新），并记录停止原因供定格时判定。 */
function trackAssistantEnd(message) {
  if (!runSummary) return;
  runSummary.lastStopReason = message.stopReason || null;
  const total = message.usage && message.usage.cost && message.usage.cost.total;
  if (total && runSummary.statsBlock) {
    runSummary.statsBlock.cost += total;
    if (runSummary.statsBlock.el) renderRunStatsEl(runSummary.statsBlock.el, runSummary.statsBlock);
  }
}

function finalizeRunStats({ aborted = false, error = false } = {}) {
  if (!runSummary) return;
  const block = runSummary.statsBlock;
  if (block) {
    block.finalized = true;
    block.aborted = aborted;
    block.error = error;
    block.endedAt = Date.now();
    if (block.el) renderRunStatsEl(block.el, block);
  }
  runSummary = null;
  syncRunUiTimer();
}

/** 把块插入到 afterBlock 之后（DOM 与 state.blocks 同步插入）。 */
function insertBlockAfter(block, afterBlock) {
  block.id = block.id || nextBlockId();
  const idx = state.blocks.indexOf(afterBlock);
  if (idx < 0) {
    appendBlock(block);
    return;
  }
  state.blocks.splice(idx + 1, 0, block);
  block.el = buildBlockEl(block);
  let anchor = null; // 之后第一个已挂载的块；都没有则追加到末尾
  for (let i = idx + 2; i < state.blocks.length; i++) {
    if (state.blocks[i].el) {
      anchor = state.blocks[i].el;
      break;
    }
  }
  chatInner().insertBefore(block.el, anchor);
  scrollToBottom();
}

/**
 * 重连/切换到正在运行的会话后，接管历史回放出的最后一轮统计块继续实时跳动
 * （计时从该轮用户消息的真实时间戳继续，而不是从 0 重来）；若最后一轮还只有
 * 用户消息（assistant 尚未产出），则补挂一个新的实时统计块。
 */
function adoptLiveRunStats() {
  if (!state.isStreaming) return;
  for (let i = state.blocks.length - 1; i >= 0; i--) {
    const b = state.blocks[i];
    if (b.kind === "runStats") {
      b.finalized = false;
      b.aborted = false;
      b.error = false;
      b.endedAt = null;
      runSummary = { startedAt: b.startedAt, statsBlock: b, lastStopReason: null };
      tickRunStats();
      syncRunUiTimer(true);
      return;
    }
    if (b.kind === "user") {
      newRunStatsBlock(b, { startedAt: b.ts || Date.now() });
      return;
    }
  }
}

function newAssistantBlock(message, streaming) {
  return { kind: "assistant", message, streaming };
}

const COMMAND_TERMINAL_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m7 11 2-2-2-2"/><path d="M11 13h4"/><rect width="18" height="18" x="3" y="3" rx="2"/></svg>';
const TOOL_DISCLOSURE_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
const TURN_FILES_ICON = '<svg viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><path d="M14 2v6h6M9 13h6M9 17h6"/></svg>';
const TURN_GIT_ICON = '<svg viewBox="0 0 16 16" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2"/></svg>';

// 工具行图标：逐字取自 DSH 前端的原始 SVG 定义（16×16、fill=currentColor），
// 保证与 DSH 会话中每个操作左侧的图标一致；图标随行文字颜色变化。
const TOOL_ICON_PATHS = {
  read: '<path d="M11.2426 4.80473V6.10551H4.75819V4.80473H11.2426Z"/><path d="M9.40858 7.84478V9.14557H4.75819V7.84478H9.40858Z"/><path d="M9.23438 0.546389C10.1941 0.546389 10.9683 0.544914 11.5859 0.611819C12.2161 0.680096 12.7634 0.825745 13.2393 1.17139C13.5172 1.3733 13.7619 1.61812 13.9639 1.896C14.3096 2.37183 14.4551 2.91922 14.5234 3.54932C14.5903 4.16686 14.5889 4.94133 14.5889 5.90088V10.0981C14.5889 11.0576 14.5903 11.8321 14.5234 12.4497C14.4552 13.0798 14.3094 13.6272 13.9639 14.103C13.7619 14.381 13.5172 14.6257 13.2393 14.8276C12.7633 15.1734 12.2163 15.3189 11.5859 15.3872C10.9683 15.4541 10.1942 15.4536 9.23438 15.4536H6.76563C5.80591 15.4536 5.03168 15.4541 4.41407 15.3872C3.78385 15.3189 3.23665 15.1734 2.76074 14.8276C2.48291 14.6257 2.23802 14.3809 2.03614 14.103C1.69066 13.6272 1.54483 13.0798 1.47657 12.4497C1.40973 11.8321 1.41114 11.0576 1.41114 10.0981V5.90088C1.41113 4.94132 1.40966 4.16686 1.47657 3.54932C1.54488 2.91921 1.69042 2.37184 2.03614 1.896C2.2381 1.61807 2.4828 1.37333 2.76074 1.17139C3.23665 0.825682 3.78386 0.680109 4.41407 0.611819C5.03168 0.544905 5.80591 0.546389 6.76563 0.546389H9.23438ZM6.76563 1.896C5.77586 1.896 5.0876 1.89738 4.55957 1.95459C4.0443 2.01043 3.76214 2.11349 3.55469 2.26416C3.39135 2.38284 3.24761 2.52662 3.12891 2.68994C2.97821 2.89736 2.8752 3.17967 2.81934 3.69483C2.76214 4.22279 2.76075 4.91131 2.76074 5.90088V10.0981C2.76074 11.0876 2.76221 11.7762 2.81934 12.3042C2.87516 12.8194 2.97829 13.1026 3.12891 13.3101C3.24754 13.4733 3.39147 13.6172 3.55469 13.7358C3.76213 13.8865 4.04438 13.9896 4.55957 14.0454C5.0876 14.1026 5.77586 14.103 6.76563 14.103H9.23438C10.2242 14.103 10.9124 14.1026 11.4404 14.0454C11.9556 13.9896 12.2379 13.8865 12.4453 13.7358C12.6086 13.6172 12.7525 13.4733 12.8711 13.3101C13.0217 13.1026 13.1248 12.8195 13.1807 12.3042C13.2378 11.7762 13.2393 11.0876 13.2393 10.0981V5.90088C13.2393 4.91131 13.2379 4.22279 13.1807 3.69483C13.1248 3.17969 13.0218 2.89736 12.8711 2.68994C12.7524 2.52667 12.6086 2.38281 12.4453 2.26416C12.2379 2.11355 11.9556 2.01041 11.4404 1.95459C10.9124 1.8974 10.2241 1.896 9.23438 1.896H6.76563Z"/>', // 读取
  search: '<path d="M11.894845 6.647401C11.894845 3.725463 9.534486 1.356779 6.623219 1.35657C3.711786 1.35657 1.351635 3.725338 1.351635 6.647401C1.351843 9.569296 3.711911 11.938273 6.623219 11.938273C9.534361 11.938064 11.894637 9.569171 11.894845 6.647401ZM13.245462 6.647401C13.245254 10.317935 10.280401 13.293613 6.623219 13.293821C2.965871 13.293821 0.000204 10.31806 0 6.647401C0 2.976574 2.965746 0 6.623219 0C10.280526 0.000205 13.245462 2.9767 13.245462 6.647401Z"/><path d="M16.000417 15.041079L15.044449 16.000433L11.530434 12.473588L12.486298 11.514234L16.000417 15.041079Z"/>', // 搜索
  bash: '<path d="M11.4818 5.57813C11.4818 4.45301 11.4807 3.66237 11.4075 3.05908C11.3359 2.46953 11.2024 2.13852 10.9939 1.89441C10.9247 1.81341 10.8493 1.73801 10.7683 1.66882C10.5242 1.46033 10.1932 1.32686 9.60364 1.25525C9.00034 1.18198 8.20974 1.18091 7.0846 1.18091L5.57813 1.18091C4.45301 1.18091 3.66238 1.18198 3.05908 1.25525C2.46953 1.32686 2.13852 1.46033 1.89441 1.66882C1.81341 1.73801 1.73801 1.81341 1.66882 1.89441C1.46033 2.13852 1.32686 2.46953 1.25525 3.05908C1.18198 3.66238 1.18091 4.45301 1.18091 5.57813L1.18091 6.2771C1.18091 7.40218 1.18197 8.19288 1.25525 8.79614C1.32687 9.38553 1.46036 9.71674 1.66882 9.96082C1.73797 10.0417 1.81347 10.1173 1.89441 10.1864C2.13851 10.3948 2.46965 10.5275 3.05908 10.5991C3.66238 10.6724 4.45298 10.6735 5.57813 10.6735L7.0846 10.6735C8.20977 10.6735 9.00033 10.6724 9.60364 10.5991C10.1931 10.5275 10.5242 10.3948 10.7683 10.1864C10.8493 10.1173 10.9247 10.0417 10.9939 9.96082C11.2024 9.71674 11.3358 9.38553 11.4075 8.79614C11.4808 8.19288 11.4818 7.40218 11.4818 6.2771L11.4818 5.57813ZM12.6627 6.2771C12.6627 7.37222 12.6637 8.247 12.5798 8.93799C12.4942 9.64284 12.3133 10.2359 11.8928 10.7282C11.7834 10.8562 11.6637 10.9751 11.5356 11.0845C11.0434 11.5049 10.4511 11.6867 9.74634 11.7723C9.05525 11.8563 8.17999 11.8552 7.0846 11.8552L5.57813 11.8552C4.48273 11.8552 3.60747 11.8563 2.91638 11.7723C2.21157 11.6867 1.61933 11.5049 1.12708 11.0845C0.99901 10.9751 0.879281 10.8562 0.769898 10.7282C0.349454 10.2359 0.168506 9.64284 0.0828864 8.93799C-0.00101964 8.247 4.88512e-07 7.37222 6.47206e-07 6.2771L6.47206e-07 5.57813C6.47206e-07 4.48273 -0.00106163 3.60747 0.0828864 2.91638C0.168502 2.21168 0.349594 1.61928 0.769898 1.12708C0.879302 0.998981 0.998981 0.879302 1.12708 0.769898C1.61928 0.349594 2.21168 0.168502 2.91638 0.0828864C3.60747 -0.00106163 4.48273 6.47206e-07 5.57813 6.47206e-07L7.0846 6.47206e-07C8.17999 6.47206e-07 9.05525 -0.00106163 9.74634 0.0828864C10.451 0.168505 11.0434 0.349587 11.5356 0.769898C11.6637 0.879302 11.7834 0.998981 11.8928 1.12708C12.3131 1.61928 12.4942 2.21169 12.5798 2.91638C12.6638 3.60747 12.6627 4.48273 12.6627 5.57813L12.6627 6.2771Z"/><path d="M6.02607 5.50955L6.44306 5.9274L3.84284 8.52762L3.425 8.11063L3.00715 7.69278L4.77253 5.9274L3.00715 4.16202L3.84284 3.32633L6.02607 5.50955Z"/><path d="M9.23789 7.35397L9.23789 8.53488L6.96238 8.53488L6.96238 7.35397L9.23789 7.35397Z"/>', // Bash
  edit: '<path d="M9.94076 1.34942C10.7047 0.90231 11.6503 0.902415 12.4143 1.34942C12.7061 1.52015 12.9688 1.79118 13.3104 2.13284C13.6521 2.47448 13.9231 2.73721 14.0939 3.02894C14.5408 3.79294 14.5409 4.73856 14.0939 5.50251C13.9231 5.79415 13.652 6.05704 13.3104 6.39861L6.65932 13.0497C6.28068 13.4284 6.00695 13.7108 5.66543 13.9097C5.32391 14.1085 4.94315 14.2074 4.42705 14.3498L3.24394 14.6761C2.77527 14.8054 2.34538 14.9262 2.00131 14.9684C1.65196 15.0112 1.17964 15.0013 0.810764 14.6325C0.441921 14.2637 0.432107 13.7913 0.47486 13.442C0.517035 13.0979 0.6379 12.668 0.767181 12.1993L1.09352 11.0162C1.23588 10.5001 1.33481 10.1193 1.5336 9.77784C1.7325 9.43632 2.0149 9.1626 2.39355 8.78395L9.04466 2.13284C9.38625 1.79126 9.64911 1.52016 9.94076 1.34942ZM15.5427 14.8398H7.55223L8.96707 13.425H15.5427V14.8398ZM3.39382 9.78422C2.965 10.213 2.84244 10.3436 2.75709 10.49C2.67183 10.6366 2.61862 10.8079 2.45733 11.3925L2.13099 12.5756C2.00183 13.0439 1.92194 13.3419 1.88863 13.5536C2.10041 13.5204 2.39872 13.4416 2.86764 13.3123L4.05075 12.9859C4.63544 12.8246 4.80669 12.7715 4.95323 12.6862C5.09968 12.6008 5.23022 12.4783 5.65905 12.0494L10.721 6.98644L8.45577 4.72121L3.39382 9.78422ZM11.7 2.57079C11.3774 2.38198 10.9777 2.38198 10.6551 2.57079C10.5602 2.62647 10.4487 2.72931 10.0449 3.13311L9.45604 3.72094L11.7213 5.98617L12.3102 5.39833C12.7139 4.99457 12.8168 4.88307 12.8725 4.78818C13.0613 4.46561 13.0612 4.06585 12.8725 3.74326C12.8169 3.64827 12.7146 3.53752 12.3102 3.13311C11.9057 2.72863 11.795 2.6264 11.7 2.57079Z"/>', // 编辑 / 写入
  code: '<path d="M12.3368 1.53569L11.931 4.43172H14.8086V5.79673H11.7404L11.1962 9.67859H14.2839V11.0436H11.0056L10.4994 14.6529L9.14873 14.4643L9.62731 11.0436H5.75876L5.25252 14.6529L3.90186 14.4643L4.38043 11.0436H1.69141V9.67859H4.57104L5.11417 5.79673H2.21609V4.43172H5.30581L5.73724 1.34713L7.08995 1.53569L6.68414 4.43172H10.5527L10.9841 1.34713L12.3368 1.53569ZM5.94937 9.67859H9.81791L10.361 5.79673H6.49353L5.94937 9.67859Z"/>', // 代码
  todo: '<path d="M13.3277 9.69629V10.976H7.28086V9.69629H13.3277Z"/><path d="M13.3277 2.97256V4.25225H7.28086V2.97256H13.3277Z"/><path d="M4.64512 10.336C4.64505 9.62755 4.07081 9.05322 3.3623 9.05322C2.65386 9.05329 2.07956 9.62759 2.07949 10.336C2.07949 11.0445 2.65382 11.6188 3.3623 11.6188C4.07085 11.6188 4.64512 11.0446 4.64512 10.336ZM5.92559 10.336C5.92559 11.7515 4.77777 12.8993 3.3623 12.8993C1.94689 12.8993 0.799805 11.7515 0.799805 10.336C0.799871 8.92066 1.94693 7.7736 3.3623 7.77354C4.77773 7.77354 5.92552 8.92062 5.92559 10.336Z"/><path d="M4.64531 3.6123C4.6453 2.90382 4.07098 2.32949 3.3625 2.32949C2.65403 2.32951 2.0797 2.90383 2.07969 3.6123C2.07969 4.32079 2.65402 4.8951 3.3625 4.89512C4.07099 4.89512 4.64531 4.3208 4.64531 3.6123ZM5.925 3.6123C5.925 5.02772 4.77792 6.1748 3.3625 6.1748C1.9471 6.17479 0.8 5.02771 0.8 3.6123C0.800013 2.19691 1.9471 1.04982 3.3625 1.0498C4.77791 1.0498 5.92499 2.1969 5.925 3.6123Z"/>', // 任务清单
  web: '<path d="M7.00018 0.353516C10.6708 0.353535 13.6468 3.32958 13.6469 7.00018C13.6468 10.6708 10.6708 13.6468 7.00018 13.6469C3.32957 13.6468 0.353535 10.6708 0.353516 7.00018C0.353535 3.32957 3.32957 0.353531 7.00018 0.353516ZM5.44643 7.59661C5.49463 8.97506 5.70762 10.191 6.02136 11.0793C6.20141 11.5891 6.40328 11.9585 6.59898 12.1889C6.79501 12.4196 6.93213 12.454 7.00018 12.454C7.06822 12.454 7.20533 12.4197 7.40138 12.1889C7.59708 11.9585 7.79895 11.589 7.979 11.0793C8.29274 10.191 8.50574 8.97506 8.55394 7.59661H5.44643ZM1.57861 7.59661C1.80785 9.70467 3.2386 11.4509 5.1715 12.1388C5.07135 11.9317 4.97972 11.7098 4.89746 11.477C4.53084 10.4391 4.30224 9.0828 4.25357 7.59661H1.57861ZM9.74679 7.59661C9.69813 9.0828 9.46952 10.4391 9.1029 11.477C9.0206 11.7099 8.92818 11.9316 8.82797 12.1388C10.7613 11.4511 12.1925 9.70496 12.4218 7.59661H9.74679ZM5.1706 1.8616C3.23814 2.54963 1.80876 4.29604 1.5795 6.40376H4.25357C4.30224 4.91756 4.53083 3.56129 4.89746 2.5234C4.97968 2.29066 5.07051 2.0686 5.1706 1.8616ZM7.00018 1.54637C6.93213 1.54638 6.79503 1.5807 6.59898 1.81145C6.40332 2.04177 6.20139 2.41058 6.02136 2.92012C5.70754 3.80851 5.49461 5.02499 5.44643 6.40376H8.55394C8.50575 5.025 8.29282 3.80851 7.979 2.92012C7.79898 2.41059 7.59705 2.04177 7.40138 1.81145C7.20531 1.58067 7.06823 1.54637 7.00018 1.54637ZM8.82887 1.8616C8.92902 2.0687 9.02064 2.29053 9.1029 2.5234C9.46953 3.56129 9.69812 4.91756 9.74679 6.40376H12.4209C12.1916 4.29575 10.7618 2.54943 8.82887 1.8616Z"/>', // 网页获取
  think: '<path d="M8.00192 6.64454C8.75026 6.64454 9.35732 7.25169 9.35739 8.00001C9.35739 8.74838 8.7503 9.35548 8.00192 9.35548C7.25367 9.35533 6.64743 8.74829 6.64743 8.00001C6.6475 7.25178 7.25371 6.64468 8.00192 6.64454Z"/><path d="M9.97165 1.29981C11.5853 0.718916 13.271 0.642197 14.3144 1.68555C15.3577 2.72902 15.2811 4.41466 14.7002 6.02833C14.4707 6.66561 14.1504 7.32937 13.75 8.00001C14.1504 8.67062 14.4707 9.33444 14.7002 9.97169C15.2811 11.5854 15.3578 13.271 14.3144 14.3145C13.271 15.3579 11.5854 15.2811 9.97165 14.7002C9.3344 14.4708 8.67059 14.1505 7.99997 13.75C7.32933 14.1505 6.66558 14.4708 6.02829 14.7002C4.41461 15.2811 2.72899 15.3578 1.68552 14.3145C0.642155 13.271 0.71887 11.5854 1.29977 9.97169C1.52915 9.33454 1.84865 8.67049 2.24899 8.00001C1.84866 7.32953 1.52915 6.66544 1.29977 6.02833C0.718852 4.41459 0.64207 2.729 1.68552 1.68555C2.72897 0.642112 4.41456 0.718887 6.02829 1.29981C6.66541 1.52918 7.32949 1.8487 7.99997 2.24903C8.67045 1.84869 9.33451 1.52919 9.97165 1.29981ZM12.9404 9.2129C12.4391 9.893 11.8616 10.5681 11.2148 11.2149C10.568 11.8616 9.89296 12.4391 9.21286 12.9404C9.62532 13.1579 10.0271 13.338 10.4121 13.4766C11.9146 14.0174 12.9172 13.8738 13.3955 13.3955C13.8737 12.9173 14.0174 11.9146 13.4765 10.4121C13.3379 10.0271 13.1578 9.62535 12.9404 9.2129ZM3.05856 9.2129C2.84121 9.62523 2.66197 10.0272 2.52341 10.4121C1.98252 11.9146 2.12627 12.9172 2.60446 13.3955C3.08278 13.8737 4.08544 14.0174 5.58786 13.4766C5.97264 13.338 6.37389 13.1577 6.7861 12.9404C6.10624 12.4393 5.43168 11.8614 4.78513 11.2149C4.13823 10.5679 3.55992 9.89313 3.05856 9.2129ZM7.99899 3.792C7.23179 4.31419 6.45306 4.95512 5.70407 5.70411C4.95509 6.45309 4.31415 7.23184 3.79196 7.99903C4.3143 8.76666 4.95471 9.54653 5.70407 10.2959C6.45309 11.0449 7.23271 11.6848 7.99997 12.207C8.76725 11.6848 9.54683 11.0449 10.2959 10.2959C11.0449 9.54686 11.6848 8.76729 12.207 8.00001C11.6848 7.23275 11.0449 6.45312 10.2959 5.70411C9.5465 4.95475 8.76662 4.31434 7.99899 3.792ZM5.58786 2.52344C4.08533 1.98255 3.08272 2.12625 2.60446 2.6045C2.12621 3.08275 1.98252 4.08536 2.52341 5.5879C2.66189 5.97253 2.8414 6.37409 3.05856 6.78614C3.55983 6.10611 4.1384 5.43189 4.78513 4.78516C5.43186 4.13843 6.10606 3.55987 6.7861 3.0586C6.37405 2.84144 5.97249 2.66192 5.58786 2.52344ZM13.3955 2.6045C12.9172 2.12631 11.9146 1.98257 10.4121 2.52344C10.0272 2.66201 9.62519 2.84125 9.21286 3.0586C9.8931 3.55996 10.5679 4.13827 11.2148 4.78516C11.8614 5.43172 12.4392 6.10627 12.9404 6.78614C13.1577 6.37393 13.338 5.97267 13.4765 5.5879C14.0174 4.08549 13.8736 3.08281 13.3955 2.6045Z"/>', // 思考
  generic: '<path d="M6.1 3.1Q6.6 7.8 11.3 8.3Q6.6 8.8 6.1 13.5Q5.6 8.8 0.9 8.3Q5.6 7.8 6.1 3.1Z"/><path d="M11.9 1Q12.2 3.7 14.9 4Q12.2 4.3 11.9 7Q11.6 4.3 8.9 4Q11.6 3.7 11.9 1Z"/><path d="M12.5 9.4Q12.7 11.4 14.7 11.6Q12.7 11.8 12.5 13.8Q12.3 11.8 10.3 11.6Q12.3 11.4 12.5 9.4Z"/>', // 通用工具
  folder: '<path d="M5.19629 1.57104C5.81144 1.5711 6.38623 1.8786 6.72754 2.39038L7.19922 3.09839C7.28454 3.22635 7.42824 3.30344 7.58203 3.30347H12.1699C13.5039 3.30348 14.5859 4.38548 14.5859 5.71948V6.62671C15.2694 7.02689 15.6605 7.85012 15.4385 8.68726L14.3848 12.658C14.1037 13.7164 13.1449 14.4527 12.0498 14.4529H2.91699C1.51651 14.4529 0.451662 13.2814 0.501954 11.9519V3.98706C0.501954 2.65305 1.58396 1.57104 2.91797 1.57104H5.19629ZM3.7793 7.75562C3.30994 7.75562 2.89883 8.07153 2.77832 8.52515L1.91602 11.7722C1.74167 12.4291 2.23734 13.073 2.91699 13.073H12.0498C12.5191 13.0728 12.9304 12.757 13.0508 12.3035L14.1045 8.33374C14.1819 8.04202 13.9619 7.756 13.6602 7.75562H3.7793ZM2.91797 2.9519C2.34625 2.9519 1.88281 3.41534 1.88281 3.98706V7.2937C2.33068 6.7269 3.02249 6.37476 3.7793 6.37476H13.2051V5.71948C13.2051 5.14777 12.7416 4.68434 12.1699 4.68433H7.58203C6.96675 4.6843 6.39209 4.37595 6.05078 3.86401L5.5791 3.15601C5.49379 3.02821 5.34995 2.95196 5.19629 2.9519H2.91797Z"/><path d="M13.6602 7.75525C13.9618 7.7556 14.1815 8.04179 14.1045 8.33337L13.0508 12.3031C12.9304 12.7567 12.5191 13.0725 12.0498 13.0726H2.91701C2.23744 13.0725 1.7417 12.4287 1.91603 11.7719L2.77834 8.52478C2.89898 8.07146 3.31018 7.75532 3.77931 7.75525H13.6602ZM5.1963 2.95154C5.34985 2.95159 5.49377 3.02803 5.57912 3.15564L6.0508 3.86365C6.39205 4.37553 6.96685 4.68385 7.58205 4.68396H12.1699C12.7416 4.68396 13.2049 5.14754 13.2051 5.71912V6.37439H3.77931C3.02267 6.37444 2.33067 6.72671 1.88283 7.29333V3.98669C1.88299 3.4152 2.34649 2.95168 2.91798 2.95154H5.1963Z"/>', // 目录
};

/** 把图标名包成 16×16 的 inline SVG；未知名称回退到通用工具图标。 */
function toolIconSvg(name) {
  const paths = TOOL_ICON_PATHS[name] || TOOL_ICON_PATHS.generic;
  return `<svg viewBox="0 0 16 16" aria-hidden="true" focusable="false">${paths}</svg>`;
}

// 工具名 → 行图标。与 DSH 的映射保持一致（读/搜/命令/编辑/清单/网页/通用），
// 桌面端额外认识的工具归入语义最接近的一类。
const TOOL_ICON_NAMES = {
  read: "read",
  read_image: "read",
  search: "search",
  grep: "search",
  glob: "search",
  find: "search",
  web_search: "search",
  bash: "bash",
  shell: "bash",
  exec: "bash",
  pwsh: "bash",
  edit: "edit",
  write: "edit",
  apply_patch: "edit",
  code: "code",
  todo: "todo",
  todo_batch: "todo",
  checklist: "todo",
  web_fetch: "web",
  fetch: "web",
  browser: "web",
  think: "think",
  reasoning: "think",
};

/** 该工具在行首显示的 16×16 图标名。 */
function toolIconName(name) {
  if (typeof name !== "string" || !name) return "generic";
  if (TOOL_ICON_NAMES[name]) return TOOL_ICON_NAMES[name];
  // 扩展工具常带命名空间前缀（如 mcp__fs.read）：按末段再匹配一次。
  const tail = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  if (tail && TOOL_ICON_NAMES[tail]) return TOOL_ICON_NAMES[tail];
  return "generic";
}

const TOOL_EXTRA_LABELS = {
  search: "搜索",
  grep: "搜索",
  web_search: "搜索",
  glob: "查找",
  find: "查找",
  bash: "Bash",
  shell: "Bash",
  exec: "Bash",
  pwsh: "Pwsh",
  code: "代码",
  read_image: "读取图片",
  web_fetch: "网页获取",
  fetch: "网页获取",
  browser: "浏览器",
  think: "思考",
  reasoning: "思考",
  apply_patch: "应用补丁",
};

/** 工具行标题：优先沿用会话里已有的中文动作名（读取/编辑/写入…）。 */
function toolRowLabel(name) {
  if (typeof name !== "string" || !name) return "工具";
  if (TOOL_LABELS[name]) return TOOL_LABELS[name];
  if (TOOL_EXTRA_LABELS[name]) return TOOL_EXTRA_LABELS[name];
  const tail = name.includes(".") ? name.slice(name.lastIndexOf(".") + 1) : "";
  if (tail && (TOOL_LABELS[tail] || TOOL_EXTRA_LABELS[tail])) return TOOL_LABELS[tail] || TOOL_EXTRA_LABELS[tail];
  return name;
}

/** 搜索类工具：折叠摘要用匹配行数而不是输出行数。 */
const TOOL_SEARCH_NAMES = new Set(["search", "grep", "glob", "find", "web_search"]);

/** 折叠行的灰色补充说明：搜索类工具用匹配数，其余用输出首行的行数摘要。 */
function toolRowMeta(name, block) {
  const lineCount = block.outputLineCount || (block.output ? block.output.split("\n").length : 0);
  const parts = [];
  if (TOOL_SEARCH_NAMES.has(name)) {
    if (lineCount) parts.push(`${lineCount} 行`);
  } else if (typeof block.args?.pattern === "string") {
    parts.push("搜索");
  } else if (lineCount) {
    parts.push(`${lineCount} 行`);
  }
  if (block.duration != null) parts.push(fmtDuration(block.duration));
  return parts.join(" · ");
}

// 常见内建工具：动作名已经说清楚了，行里不再重复原始工具名（DSH 同样只给动作名）。
const TOOL_COMMON_NAMES = new Set(["read", "edit", "write", "apply_patch", "bash", "todo", "todo_batch", "grep", "glob", "web_search"]);

/** 展示用工具名：只有标签不足以区分的工具才补上原始名称，避免行内噪音。 */
function toolRowKey(name) {
  if (typeof name !== "string" || !name) return "";
  return TOOL_COMMON_NAMES.has(name) ? "" : name;
}

/**
 * 折叠行里紧随标题的灰色预览：只放「目标」（工具名与参数）。
 * 行数与耗时统一由 tool-meta 渲染，避免两边各说一遍。
 */
function toolRowPreview(name, keyArg) {
  return joinPreview([toolRowKey(name), keyArg]);
}

/** 折叠摘要里的目标文本压到一行，完整内容留给 tooltip。 */
function clipRowText(text, limit = 72) {
  const value = typeof text === "string" ? text.trim() : "";
  if (value.length <= limit) return value;
  const clipped = `${value.slice(0, limit)}…`;
  return clipped;
}

/** DSH 行内分隔符固定为「 · 」：`Bash · rg -n tool …`。 */
function joinPreview(parts) {
  return parts
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(" · ");
}

function turnProcessMetrics(block) {
  let notes = 0;
  let operations = 0;
  for (const item of block.items || []) {
    if (item.kind === "assistant") notes++;
    if (item.kind === "activity") {
      operations += (item.items || []).length;
    }
  }
  return { notes, operations };
}

function turnProcessLabel(block) {
  const metrics = turnProcessMetrics(block);
  const parts = [];
  if (metrics.notes) parts.push(`${metrics.notes} 条说明`);
  if (metrics.operations) parts.push(`${metrics.operations} 项操作`);
  return parts.length ? `分析与执行过程 · ${parts.join(" · ")}` : "分析与执行过程";
}

function syncTurnProcessItems(block) {
  for (const item of block.items || []) {
    if (!item.el) continue;
    item.el.classList.add("turn-process-item");
    item.el.hidden = !block.expanded;
  }
}

function refreshTurnProcess(block) {
  const el = block && block.el;
  if (!el) return;
  el.className = `turn-process${block.expanded ? " expanded" : ""}`;
  const header = el.querySelector(".turn-process-header");
  if (header) {
    header.setAttribute("aria-expanded", block.expanded ? "true" : "false");
    PiTooltip.setText(header, block.expanded ? "收起分析与执行过程" : "展开分析与执行过程");
  }
  const label = el.querySelector(".turn-process-label");
  if (label) label.textContent = turnProcessLabel(block);
  syncTurnProcessItems(block);
}

function renderTurnProcess(el, block) {
  block.el = el;
  el.innerHTML =
    `<button type="button" class="turn-process-header" aria-expanded="${block.expanded ? "true" : "false"}">` +
    `<span class="turn-process-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
    '<span class="turn-process-label"></span>' +
    '</button>';
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    el.addEventListener("click", (event) => {
      if (!event.target.closest(".turn-process-header")) return;
      preserveChatScroll(el, () => {
        block.expanded = !block.expanded;
        refreshTurnProcess(block);
      });
    });
  }
  refreshTurnProcess(block);
}

const TURN_FILE_STATUS = {
  added: { glyph: "A", label: "新增" },
  deleted: { glyph: "D", label: "删除" },
  renamed: { glyph: "R", label: "重命名" },
  untracked: { glyph: "?", label: "未跟踪" },
  modified: { glyph: "M", label: "修改" },
};
const TURN_FILES_PREVIEW_LIMIT = 3;

function turnFileDetailHtml(file) {
  const diffs = Array.isArray(file && file.diffs) ? file.diffs.filter(Boolean) : [];
  return diffs.length
    ? diffs.map((diff) => `<div class="diff turn-file-diff">${renderDiff(diff)}</div>`).join("")
    : '<div class="turn-file-detail-empty">本次工具未返回可展示的差异详情</div>';
}

function renderTurnFiles(el, block) {
  const files = Array.isArray(block.files) ? block.files : [];
  const gitProjects = PiTurnSummary.collectChangedProjects(files, block.cwd || state.cwd, state.projects);
  const showAllFiles = block.showAllFiles === true;
  const hiddenFileCount = Math.max(0, files.length - TURN_FILES_PREVIEW_LIMIT);
  const visibleFiles = showAllFiles ? files : files.slice(0, TURN_FILES_PREVIEW_LIMIT);
  el.className = `turn-files${files.length ? "" : " empty"}`;
  const totals = files.reduce((sum, file) => ({
    add: sum.add + (file.add || 0),
    del: sum.del + (file.del || 0),
  }), { add: 0, del: 0 });
  const rows = visibleFiles.map((file, index) => {
    const status = TURN_FILE_STATUS[file.status] || TURN_FILE_STATUS.modified;
    const move = file.fromPath
      ? `<span class="turn-file-from" data-tip="${escapeHtml(file.fromPath)}">${escapeHtml(file.fromPath)} →</span>`
      : "";
    const expanded = !!(block.expandedFiles && block.expandedFiles.has(index));
    return `<li class="turn-file${expanded ? " expanded" : ""}">` +
      '<div class="turn-file-row">' +
      `<button type="button" class="turn-file-header" data-turn-file-index="${index}" aria-expanded="${expanded ? "true" : "false"}" data-tip="${expanded ? "收起" : "展开"}${escapeHtml(file.path)} 的更改详情">` +
      `<span class="turn-file-status ${escapeHtml(file.status || "modified")}" data-tip="${status.label}">${status.glyph}</span>` +
      `<span class="turn-file-path">${move}<code data-tip="${escapeHtml(file.path)}">${escapeHtml(file.path)}</code></span>` +
      '<span class="turn-file-stats" aria-label="行数变更">' +
      `<span class="add">+${file.add || 0}</span><span class="del">-${file.del || 0}</span>` +
      '</span>' +
      `<span class="turn-file-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
      '</button>' +
      '</div>' +
      `<div class="turn-file-detail" data-turn-file-detail="${index}"${expanded ? "" : " hidden"}>${expanded ? turnFileDetailHtml(file) : ""}</div>` +
      '</li>';
  }).join("");
  const listToggle = hiddenFileCount
    ? '<button type="button" class="turn-files-toggle" ' +
      `aria-expanded="${showAllFiles ? "true" : "false"}" ` +
      `title="${showAllFiles ? "收起其他文件" : "显示其他文件"}">` +
      `<span>${showAllFiles ? "收起其他" : "再显示"} ${hiddenFileCount} 个文件</span>` +
      `<span class="turn-files-toggle-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
      '</button>'
    : "";
  const gitActions = gitProjects.length
    ? '<div class="turn-files-git-actions" role="group" aria-label="Git 审阅">' + gitProjects.map((cwd) => {
      const name = projectName(cwd);
      const title = `在 Git 中审阅 ${name}`;
      return `<button type="button" class="turn-files-git" data-turn-git-cwd="${escapeHtml(cwd)}" data-tip="${escapeHtml(title)}" aria-label="${escapeHtml(title)}">` +
        `${TURN_GIT_ICON}<span>${escapeHtml(title)}</span></button>`;
    }).join("") + '</div>'
    : "";
  el.innerHTML =
    '<div class="turn-files-heading">' +
    `<span class="turn-files-icon">${TURN_FILES_ICON}</span>` +
    '<span class="turn-files-title">文件变更</span>' +
    `<span class="turn-files-count">${files.length ? `${files.length} 个文件` : "未修改文件"}</span>` +
    (files.length
      ? '<span class="turn-files-stats" aria-label="总行数变更">' +
        `<span class="add">+${totals.add}</span><span class="del">-${totals.del}</span>` +
        '</span>'
      : "") +
    '</div>' +
    (rows ? `<ul class="turn-files-list">${rows}</ul>` : "") +
    listToggle +
    gitActions;
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    el.addEventListener("click", (event) => {
      const gitButton = event.target.closest("[data-turn-git-cwd]");
      if (gitButton && el.contains(gitButton)) {
        if (window.WorkspaceTabs) WorkspaceTabs.openGitTab(gitButton.dataset.turnGitCwd);
        return;
      }
      const listToggleButton = event.target.closest(".turn-files-toggle");
      if (listToggleButton && el.contains(listToggleButton)) {
        preserveChatScroll(el, () => {
          block.showAllFiles = block.showAllFiles !== true;
          renderTurnFiles(el, block);
        });
        return;
      }
      const button = event.target.closest(".turn-file-header");
      if (!button || !el.contains(button)) return;
      const index = Number(button.dataset.turnFileIndex);
      const currentFiles = Array.isArray(block.files) ? block.files : [];
      const file = currentFiles[index];
      const detail = el.querySelector(`[data-turn-file-detail="${index}"]`);
      if (!file || !detail) return;
      if (!block.expandedFiles) block.expandedFiles = new Set();
      const expanded = !block.expandedFiles.has(index);
      preserveChatScroll(el, () => {
        if (expanded) {
          block.expandedFiles.add(index);
          detail.innerHTML = turnFileDetailHtml(file);
        } else {
          block.expandedFiles.delete(index);
          detail.replaceChildren();
        }
        button.setAttribute("aria-expanded", expanded ? "true" : "false");
        PiTooltip.setText(button, `${expanded ? "收起" : "展开"}${file.path} 的更改详情`);
        detail.hidden = !expanded;
        button.closest(".turn-file").classList.toggle("expanded", expanded);
      });
    });
  }
}

/**
 * 与最终答复连续（中间未被工具调用打断）的 assistant 文本块。
 * 模型常把「分析」与「总结」拆成相邻两条无工具消息输出；若总结不在最后一条，
 * 它会被收进「分析与执行过程」折叠区，表现为总结被算进分析。
 */
function finalAnswerAssistantBlocks(turnBlocks) {
  const list = [];
  for (let i = turnBlocks.length - 1; i >= 0; i--) {
    const block = turnBlocks[i];
    if (block.kind === "assistant") {
      list.unshift(block);
      continue;
    }
    if (block.kind === "tool" || block.kind === "activity") break;
  }
  return list;
}

function decorateCompletedTurnBlocks(blocks, userBlock) {
  const userIndex = blocks.indexOf(userBlock);
  if (userIndex < 0) return null;
  const nextUserOffset = blocks.slice(userIndex + 1).findIndex((block) => block.kind === "user");
  const end = nextUserOffset < 0 ? blocks.length : userIndex + 1 + nextUserOffset;
  const turnBlocks = blocks.slice(userIndex + 1, end);
  if (turnBlocks.some((block) => ["turnProcess", "turnFiles", "turnActions"].includes(block.kind) || block.isTurnFinal)) return null;

  // 终态只保留最终答复和摘要入口；重新展开时由用户主动打开过程。
  // 运行期间批次是展开的（操作行直接可见），这里连同已挂载的行一起收回折叠态。
  for (const block of turnBlocks) {
    if (block.kind === "activity") {
      block.expanded = false;
      if (block.el) renderActivityGroup(block.el, block);
    }
    if (block.kind === "tool") block.expanded = false;
  }

  let finalBlock = null;
  for (let i = turnBlocks.length - 1; i >= 0; i--) {
    if (turnBlocks[i].kind === "assistant") {
      finalBlock = turnBlocks[i];
      break;
    }
  }
  if (!finalBlock) return null;
  finalBlock.isTurnFinal = true;

  // 连续答复文本（如「分析…」+「总结…」两条无工具消息）留在可见区，不折叠。
  const answerBlocks = new Set(finalAnswerAssistantBlocks(turnBlocks));
  const finalIndex = blocks.indexOf(finalBlock);
  const processItems = blocks
    .slice(userIndex + 1, finalIndex)
    .filter((block) => !answerBlocks.has(block) && !["runStats", "turnProcess", "turnFiles", "turnActions"].includes(block.kind));
  let processBlock = null;
  if (processItems.length) {
    processBlock = {
      id: nextBlockId(),
      kind: "turnProcess",
      items: processItems,
      expanded: false,
    };
    for (const item of processItems) item.processOwner = processBlock;
    blocks.splice(blocks.indexOf(processItems[0]), 0, processBlock);
  }

  const files = PiTurnSummary.collectChangedFiles(turnBlocks);
  const filesBlock = files.length
    ? { id: nextBlockId(), kind: "turnFiles", files, cwd: state.cwd, expandedFiles: new Set() }
    : null;
  if (filesBlock) blocks.splice(blocks.indexOf(finalBlock) + 1, 0, filesBlock);
  const actionsBlock = PiThinkingFilter.visibleMessageText(finalBlock.message).trim()
    ? { id: nextBlockId(), kind: "turnActions", answerBlock: finalBlock }
    : null;
  if (actionsBlock) blocks.splice(blocks.indexOf(filesBlock || finalBlock) + 1, 0, actionsBlock);
  return { processBlock, finalBlock, filesBlock, actionsBlock };
}

function mountTurnDecoration(block) {
  if (!block) return;
  block.el = buildBlockEl(block);
  const index = state.blocks.indexOf(block);
  let anchor = null;
  for (let i = index + 1; i < state.blocks.length; i++) {
    if (state.blocks[i].el) {
      anchor = state.blocks[i].el;
      break;
    }
  }
  chatInner().insertBefore(block.el, anchor);
}

function mountCompletedTurnDecoration(decoration) {
  if (!decoration) return;
  mountTurnDecoration(decoration.processBlock);
  mountTurnDecoration(decoration.filesBlock);
  mountTurnDecoration(decoration.actionsBlock);
  if (decoration.finalBlock.el) decoration.finalBlock.el.classList.add("turn-final");
}

function latestAssistantBlock() {
  for (let i = state.blocks.length - 1; i >= 0; i--) {
    if (state.blocks[i].kind === "assistant") return state.blocks[i];
  }
  return null;
}

function turnUserBefore(block) {
  const end = state.blocks.indexOf(block);
  for (let i = end - 1; i >= 0; i--) {
    if (state.blocks[i].kind === "user") return state.blocks[i];
  }
  return null;
}

function finalizeLatestTurnPresentation(finalBlock = latestAssistantBlock()) {
  const userBlock = finalBlock && turnUserBefore(finalBlock);
  if (!userBlock) return false;
  const decoration = decorateCompletedTurnBlocks(state.blocks, userBlock);
  if (!decoration) {
    if (typeof setSessionInspectorSummary === "function") setSessionInspectorSummary();
    return !!finalBlock.isTurnFinal;
  }
  mountCompletedTurnDecoration(decoration);
  if (typeof setSessionInspectorSummary === "function") setSessionInspectorSummary();
  else if (typeof scheduleSessionInspectorRender === "function") scheduleSessionInspectorRender();
  scrollToBottom();
  return true;
}

/** 超长运行轮次的首屏可能不含用户起点；终态时自动补页后再生成总结。 */
async function finalizeSettledTurnPresentation(revision = state.turnPresentationRevision) {
  const file = state.activeFile;
  const finalBlock = latestAssistantBlock();
  if (!file || !finalBlock) return;
  const current = () => file === state.activeFile
    && revision === state.turnPresentationRevision
    && !state.isStreaming;
  if (!current()) return;
  if (typeof setSessionInspectorSummary === "function") setSessionInspectorSummary();
  try {
    while (
      current() &&
      !turnUserBefore(finalBlock) &&
      state.history.hasMore &&
      state.history.partialStart
    ) {
      const cursor = state.history.cursor;
      await loadEarlierHistoryPage();
      if (state.history.cursor >= cursor) break;
    }
    if (current()) finalizeLatestTurnPresentation(finalBlock);
  } catch (error) {
    console.warn(`[pi-desktop] 自动生成会话总结失败: ${error && error.message ? error.message : error}`);
  }
}

function timestampMs(value) {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

function createActivityGroup(startedAt = null, expanded = false) {
  return {
    id: nextBlockId(),
    kind: "activity",
    items: [],
    expanded,
    startedAt: timestampMs(startedAt),
    endedAt: null,
  };
}

function activityGroupMetrics(group) {
  const items = Array.isArray(group.items) ? group.items : [];
  const active = items.some((item) => item.status === "running" || item.status === "waiting");
  const failed = items.filter((item) => item.status === "error").length;
  return {
    count: items.length,
    failed,
    status: active ? "running" : failed ? "error" : "done",
  };
}

function activityTodoProgress(group) {
  for (let i = group.items.length - 1; i >= 0; i--) {
    const item = group.items[i];
    if (!isTodoTool(item.name)) continue;
    const snapshot = normalizeTodoDetails(item.details);
    if (!snapshot) continue;
    const tasks = snapshot.tasks.filter((task) => task.status !== "deleted");
    return { done: tasks.filter((task) => task.status === "completed").length, total: tasks.length };
  }
  return null;
}

function activityGroupSummary(group, metrics) {
  if (metrics.status === "running") return `正在执行 ${metrics.count} 项操作`;
  return `已执行 ${metrics.count} 项操作`;
}

/** 正在执行的那一项操作；用于折叠态下的实时进度反馈（DSH 的 turn process 同款）。 */
function activityGroupRunningItem(group) {
  const items = Array.isArray(group.items) ? group.items : [];
  for (let i = items.length - 1; i >= 0; i--) {
    if (items[i].status === "running" || items[i].status === "waiting") return items[i];
  }
  return null;
}

function refreshActivityGroup(group) {
  if (typeof scheduleSessionInspectorRender === "function") scheduleSessionInspectorRender();
  const el = group && group.el;
  if (!el) return;
  const metrics = activityGroupMetrics(group);
  el.className = `activity-group st-${metrics.status}${group.expanded ? " expanded" : ""}`;
  const summary = el.querySelector(".activity-summary");
  if (summary) summary.textContent = activityGroupSummary(group, metrics);
  // 折叠态下仍然让用户看见"当前在做什么"，否则只有数字会显得像卡住了。
  const current = el.querySelector(".activity-current");
  if (current) {
    const item = metrics.status === "running" && !group.expanded ? activityGroupRunningItem(group) : null;
    current.hidden = !item;
    const icon = current.querySelector(".activity-current-icon");
    const label = current.querySelector(".activity-current-text");
    if (item) {
      const keyArg = isTodoTool(item.name) ? todoKeyArg(item.args) : toolKeyArg(item.args, item.name);
      if (icon) icon.innerHTML = toolIconSvg(toolIconName(item.name));
      if (label) label.textContent = joinPreview([toolRowLabel(item.name), keyArg]);
    } else if (icon && label) {
      // 完成后不留残余文本：折叠行只说明批次结果，不回放上一次操作。
      icon.replaceChildren();
      label.textContent = "";
    }
  }
  const todo = activityTodoProgress(group);
  const todoMeta = el.querySelector(".activity-todo-meta");
  if (todoMeta) {
    todoMeta.hidden = !todo;
    todoMeta.textContent = todo ? `任务 ${todo.done}/${todo.total}` : "";
  }
  const header = el.querySelector(".activity-header");
  if (header) {
    header.setAttribute("aria-expanded", group.expanded ? "true" : "false");
    PiTooltip.setText(header, group.expanded ? "收起执行记录" : "展开执行记录");
  }
}

/** 新操作落地时的入场动效：整行上浮淡入，可在批次内依次错开。 */
function playRowEntrance(block, index) {
  const el = block && block.el;
  if (!el) return;
  el.classList.add("tool-row-enter");
  el.style.setProperty("--row-enter-index", String(Math.min(index || 0, 7)));
  el.addEventListener("animationend", () => el.classList.remove("tool-row-enter"), { once: true });
}

function mountActivityItems(group) {
  const body = group.el && group.el.querySelector(".activity-body");
  if (!body) return;
  body.replaceChildren();
  // 首次展开时让各行依次淡入；再次展开不再重播，避免重复刷屏。
  const entrance = !group.entrancePlayed;
  group.entrancePlayed = true;
  group.items.forEach((item, index) => {
    item.el = buildBlockEl(item);
    if (entrance) playRowEntrance(item, index);
    body.appendChild(item.el);
    hydrateInlineToolBlock(item);
  });
}

function renderActivityGroup(el, group) {
  group.el = el;
  el.innerHTML =
    `<button type="button" class="activity-header" aria-expanded="${group.expanded ? "true" : "false"}">` +
    `<span class="activity-icon">${COMMAND_TERMINAL_ICON}</span>` +
    '<span class="activity-summary"></span>' +
    '<span class="activity-current" hidden><span class="activity-current-icon" aria-hidden="true"></span><span class="activity-current-text"></span></span>' +
    '<span class="activity-todo-meta" hidden></span>' +
    `<span class="activity-chevron" aria-hidden="true">${TOOL_DISCLOSURE_ICON}</span>` +
    '</button><div class="activity-body"></div>';
  if (!el.dataset.bound) {
    el.dataset.bound = "1";
    const toggle = () => {
      group.expanded = !group.expanded;
      if (group.expanded) mountActivityItems(group);
      else {
        el.querySelector(".activity-body").replaceChildren();
        for (const item of group.items) item.el = null;
      }
      refreshActivityGroup(group);
    };
    el.addEventListener("click", (event) => {
      if (event.target.closest(".activity-header")) toggle();
    });
    el.addEventListener("keydown", (event) => {
      if (!event.target.closest(".activity-header") || !["Enter", " "].includes(event.key)) return;
      event.preventDefault();
      toggle();
    });
  }
  if (group.expanded) mountActivityItems(group);
  else for (const item of group.items) item.el = null;
  refreshActivityGroup(group);
}

function attachToolToActivityGroup(group, toolBlock, timing = {}) {
  if (toolBlock.group === group && group.items.includes(toolBlock)) return;
  toolBlock.group = group;
  group.items.push(toolBlock);
  const startedAt = timestampMs(timing.startedAt ?? toolBlock.startedAt);
  const endedAt = timestampMs(timing.endedAt);
  if (startedAt != null && (group.startedAt == null || startedAt < group.startedAt)) group.startedAt = startedAt;
  if (endedAt != null && (group.endedAt == null || endedAt > group.endedAt)) group.endedAt = endedAt;
  if (group.el && group.expanded) {
    const body = group.el.querySelector(".activity-body");
    toolBlock.el = buildBlockEl(toolBlock);
    // 运行中批次展开时，每个操作落地即淡入一行（DSH 会话里新行动画的手感）。
    playRowEntrance(toolBlock);
    body.appendChild(toolBlock.el);
    hydrateInlineToolBlock(toolBlock);
  }
  refreshActivityGroup(group);
}

function ensureCurrentActivityGroup(startedAt = Date.now()) {
  const current = state.currentActivityGroup;
  if (current && state.blocks.includes(current)) return current;
  // 运行中的批次默认展开：每个操作以单行折叠态直接出现在对话里，
  // 整轮结束由过程折叠收回（DSH 的会话手感）。历史回放走 chat-history 的收起状态。
  const group = createActivityGroup(startedAt, true);
  state.currentActivityGroup = group;
  appendBlock(group);
  return group;
}

function appendToolBlock(toolBlock, timing) {
  attachToolToActivityGroup(ensureCurrentActivityGroup(timing && timing.startedAt), toolBlock, timing);
}

function commandDetailHtml(block) {
  const command = block.args && typeof block.args.command === "string" ? block.args.command : "";
  const displayCommand = command || "（命令内容不可用）";
  return `<span class="tool-command-detail"><span class="tool-command-prompt" aria-hidden="true">$</span><code data-tip="${escapeHtml(displayCommand)}">${escapeHtml(displayCommand)}</code></span>`;
}

function renderSubagentCard(el, block) {
  const args = block.args || {};
  const mode = Array.isArray(args.tasks) && args.tasks.length ? "parallel" : Array.isArray(args.chain) && args.chain.length ? "chain" : "single";
  const jobs = mode === "parallel" ? args.tasks : mode === "chain" ? args.chain : [{ agent: args.agent, task: args.task }];
  const agents = [...new Set(jobs.map((job) => job && job.agent).filter(Boolean))];
  const task = jobs.map((job) => job && job.task).find(Boolean) || "";
  const details = block.details && typeof block.details === "object" ? block.details : null;
  const results = details && Array.isArray(details.results) ? details.results : [];
  const failed = results.filter((result) => result && ((result.exitCode !== 0 && result.exitCode !== -1) || ["error", "aborted", "timeout"].includes(result.stopReason))).length;
  const done = results.filter((result) => result && result.exitCode !== -1).length;
  const status = block.status || "waiting";
  const stateHtml = status === "running"
    ? '<span class="tool-status running"><span class="spinner"></span></span>'
    : status === "error" || failed
      ? '<span class="tool-status error">✗</span>'
      : status === "done"
        ? '<span class="tool-status done">✓</span>'
        : '<span class="tool-status">…</span>';
  const modeText = mode === "parallel" ? `${jobs.length} 个并行代理` : mode === "chain" ? `${jobs.length} 步代理链` : (agents[0] || "子代理");
  let progress = status === "running" ? "运行中" : status === "error" ? "失败" : status === "done" ? "已完成" : "等待中";
  if (jobs.length > 1 && results.length) progress = `${done}/${jobs.length} 完成${failed ? ` · ${failed} 失败` : ""}`;
  if ((status === "done" || status === "error") && block.duration != null) progress += ` · ${fmtDuration(block.duration)}`;
  el.className = `tool-card subagent-launch st-${status}`;
  el.removeAttribute("role");
  el.removeAttribute("tabindex");
  el.removeAttribute("aria-label");
  el.innerHTML = `<button type="button" class="tool-header subagent-open" aria-label="打开子代理窗口：${escapeHtml(modeText)}">
    ${stateHtml}
    <span class="subagent-tool-icon"><svg viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.5"/><circle cx="12" cy="6.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><path d="M4 5v6M5.5 10.7c3.3 0 5-1.2 5-2.7" stroke-linecap="round"/></svg></span>
    <span class="tool-name">子代理</span>
    <span class="subagent-mode">${escapeHtml(modeText)}</span>
    <span class="tool-keyarg">${escapeHtml(task)}</span>
    <span class="tool-meta">${escapeHtml(progress)}</span>
    <span class="subagent-open-icon"><svg viewBox="0 0 16 16"><path d="M5 3.5h7.5V11M12.3 3.7L4 12" stroke-linecap="round" stroke-linejoin="round"/></svg></span>
  </button>`;
}

function openSubagentBlock(block) {
  if (!window.WorkspaceTabs || !window.SubagentPanel || !block || !block.toolCallId) return;
  window.WorkspaceTabs.openSubagentTab(block.parentFile || state.activeFile, block);
}

function bindInlineToolDisclosure(el, block) {
  if (el.dataset.disclosureBound) return;
  el.dataset.disclosureBound = "1";
  const toggle = () => {
    const header = el.querySelector(".tool-item-header");
    const restoreFocus = document.activeElement === header;
    preserveChatScroll(el, () => {
      block.expanded = !block.expanded;
      renderToolCard(el, block);
    });
    if (restoreFocus) el.querySelector(".tool-item-header").focus();
    if (block.expanded) hydrateInlineToolBlock(block);
  };
  el.addEventListener("click", (event) => {
    if (event.target.closest(".tool-item-header")) toggle();
  });
  el.addEventListener("keydown", (event) => {
    if (!event.target.closest(".tool-item-header") || !["Enter", " "].includes(event.key)) return;
    event.preventDefault();
    toggle();
  });
}

function renderToolCard(el, block) {
  if (block.toolCallId) el.dataset.toolCallId = block.toolCallId;
  else delete el.dataset.toolCallId;
  if (block.name === "subagent") {
    renderSubagentCard(el, block);
    return;
  }
  const isCommand = block.name === "bash";
  const isChangeDisclosure = block.name === "edit" || block.name === "write" || block.name === "apply_patch";
  const expanded = !!block.expanded;
  // 重渲染（运行中状态更新）不能打断正在播放的入场动效。
  const entering = el.classList.contains("tool-row-enter");
  el.className = `tool-card${isCommand ? " tool-card-command" : ""}${isChangeDisclosure ? " tool-card-edit" : ""} st-${block.status || "waiting"}${expanded ? " expanded" : ""}${entering ? " tool-row-enter" : ""}`;
  const keyArg = isTodoTool(block.name) ? todoKeyArg(block.args) : toolKeyArg(block.args, block.name);

  const patch = toolPatch(block);
  const failedPatch = block.name === "apply_patch" && block.status === "error";

  // diff 统计徽章（+增 −删）
  let stats = null;
  if (patch && !failedPatch) stats = diffStats(patch);
  else if (block.name === "write" && block.args && typeof block.args.content === "string" && block.args.content) {
    stats = { add: textLineCount(block.args.content), del: 0 };
  }
  const badgeHtml =
    stats && (stats.add || stats.del)
      ? `<span class="diff-badge">` +
        (stats.add ? `<span class="add">+${stats.add}</span>` : "") +
        (stats.del ? `<span class="del">−${stats.del}</span>` : "") +
        `</span>`
      : "";

  const statusHtml = block.status === "running"
    ? '<span class="tool-status running"><span class="spinner"></span></span>'
    : block.status === "done"
      ? '<span class="tool-status done">✓</span>'
      : block.status === "error"
        ? '<span class="tool-status error">✗</span>'
        : '<span class="tool-status">…</span>';

  const nameHtml = `<span class="tool-name">${escapeHtml(toolRowLabel(block.name))}</span>`;
  const rowMeta = block.status === "done" || block.status === "error" ? toolRowMeta(block.name, block) : "";
  const metaHtml = rowMeta ? `<span class="tool-meta">${escapeHtml(rowMeta)}</span>` : "";

  el.classList.add("tool-card-inline");
  if (isCommand) {
    el.classList.add("tool-card-inline-command");
    // 折叠行保留压成一行的完整命令；展开后正文再给出原始多行命令。
    const rawCommand = (block.args && typeof block.args.command === "string" && block.args.command) || "";
    // 行标题已经是「Bash」，预览直接给命令原文即可。
    const preview = clipRowText(rawCommand) || "（命令内容不可用）";
    el.innerHTML =
      `<button type="button" class="tool-command-header tool-detail-header tool-item-header" aria-expanded="${expanded ? "true" : "false"}"` +
      ` aria-label="${escapeHtml(`${expanded ? "收起" : "展开"}命令输出`)}" data-tip="${escapeHtml(rawCommand || preview)}">` +
      statusHtml +
      `<span class="tool-leading" aria-hidden="true">` +
      `<span class="tool-leading-icon">${toolIconSvg(toolIconName(block.name))}</span>` +
      `<span class="tool-leading-chevron">${TOOL_DISCLOSURE_ICON}</span>` +
      "</span>" +
      nameHtml +
      '<span class="tool-sep" aria-hidden="true"></span>' +
      `<span class="tool-preview tool-command-detail">${escapeHtml(preview)}</span>` +
      metaHtml +
      '</button><div class="tool-body" hidden></div>';
    bindInlineToolDisclosure(el, block);
    const body = el.querySelector(".tool-body");
    if (!expanded) return;
    renderToolBody(body, block, { includeCommand: false });
    body.hidden = !body.childElementCount;
    return;
  }

  el.classList.add("tool-card-inline-disclosure");
  if (isChangeDisclosure) el.classList.add("tool-card-inline-edit");
  const preview = toolRowPreview(block.name, keyArg);
  const tipText = [toolRowLabel(block.name), preview, rowMeta].filter(Boolean).join(" · ");
  el.innerHTML =
    '<button type="button" class="tool-detail-header tool-disclosure-header tool-inline-header tool-item-header"' +
    ` aria-expanded="${expanded ? "true" : "false"}" aria-label="${escapeHtml(`${expanded ? "收起" : "展开"}${toolRowLabel(block.name)}详情`)}"` +
    ` data-tip="${escapeHtml(tipText)}">` +
    statusHtml +
    `<span class="tool-leading" aria-hidden="true">` +
    `<span class="tool-leading-icon">${toolIconSvg(toolIconName(block.name))}</span>` +
    `<span class="tool-leading-chevron">${TOOL_DISCLOSURE_ICON}</span>` +
    "</span>" +
    nameHtml +
    (preview ? '<span class="tool-sep" aria-hidden="true"></span>' + `<span class="tool-preview">${escapeHtml(preview)}</span>` : "") +
    badgeHtml +
    metaHtml +
    '</button><div class="tool-body" hidden></div>';
  bindInlineToolDisclosure(el, block);
  const body = el.querySelector(".tool-body");
  if (!expanded) return;
  renderToolBody(body, block);
  body.hidden = !body.childElementCount;
}

/**
 * 按需构建工具正文；折叠历史卡片不持有大段输出 DOM。
 * @param {HTMLElement} body 工具正文容器。
 * @param {object} block 工具块数据。
 */
function renderToolBody(body, block, options = {}) {
  const includeCommand = options.includeCommand !== false;
  const hasTodoSnapshot = isTodoTool(block.name) && normalizeTodoDetails(block.details);
  if (block.lazyEntryId && !hasTodoSnapshot) {
    body.innerHTML =
      (block.name === "bash" && includeCommand ? commandDetailHtml(block) : "") +
      `<div class="tool-output">${block.lazyLoading ? "正在读取工具输出…" : "工具输出尚未读取"}</div>`;
    return;
  }
  const patch = toolPatch(block);
  const failedPatch = block.name === "apply_patch" && block.status === "error";
  // 正文规则：命令显示完整命令与输出；编辑/新文件显示 diff（增绿删红）；
  // write 无 patch 时预览文件内容；其余工具显示参数 JSON + 输出
  let argsHtml = block.name === "bash" && includeCommand ? commandDetailHtml(block) : "";
  let outputHtml = "";
  let exitHtml = "";
  if (failedPatch) {
    const errorText = block.details && typeof block.details.error === "string"
      ? block.details.error
      : block.output || "工具执行失败";
    outputHtml = `<div class="tool-output error">补丁未应用\n${escapeHtml(errorText)}</div>`;
  } else if (patch) {
    outputHtml = `<div class="diff">${renderDiff(patch)}</div>`;
  } else if (block.name === "write" && block.args && typeof block.args.content === "string" && block.args.content) {
    outputHtml = `<div class="tool-output">${escapeHtml(block.args.content)}</div>`;
  } else if (isTodoTool(block.name)) {
    // todo：正文直接渲染该次调用后的任务列表快照，不给原始 JSON
    const snapshot = normalizeTodoDetails(block.details);
    const errorText = block.details && typeof block.details.error === "string" ? block.details.error : null;
    if (errorText) {
      outputHtml = `<div class="tool-output error">${escapeHtml(errorText)}</div>`;
    } else if (snapshot) {
      const visible = snapshot.tasks.filter((t) => t.status !== "deleted");
      outputHtml = visible.length
        ? `<div class="tool-todo">${visible.map(todoRowHtml).join("")}</div>`
        : '<div class="tool-output">（列表已清空）</div>';
    } else if (block.output) {
      outputHtml = `<div class="tool-output ${block.status === "error" ? "error" : ""}">${escapeHtml(block.output)}</div>`;
    }
  } else {
    if (block.name !== "bash" && block.args && Object.keys(block.args).length) {
      argsHtml = escapeHtml(JSON.stringify(block.args, null, 2));
    }
    if (block.output) {
      outputHtml = `<div class="tool-output ${block.status === "error" || block.outputLoadError ? "error" : ""}">${escapeHtml(block.output)}</div>`;
    }
  }

  if (block.name === "bash") {
    const exitParts = [];
    if (block.cancelled) exitParts.push("已取消");
    else if (block.exitCode != null) exitParts.push(`退出码 ${block.exitCode}`);
    if (block.truncated) exitParts.push("输出被截断");
    if (exitParts.length) {
      const exitError = block.cancelled || (block.exitCode != null && block.exitCode !== 0);
      exitHtml = `<div class="tool-exit${exitError ? " error" : ""}">${escapeHtml(exitParts.join(" · "))}</div>`;
    }
  }

  body.innerHTML =
    (argsHtml ? (block.name === "bash" ? argsHtml : `<div class="tool-args">${argsHtml}</div>`) : "") +
    (outputHtml || (block.status === "running" ? '<div class="tool-output">执行中…</div>' : "")) +
    exitHtml;
}

function inlineToolNeedsHydration(block) {
  if (!block || !block.lazyEntryId || block.name === "subagent" || !block.expanded) return false;
  if (isTodoTool(block.name) && normalizeTodoDetails(block.details)) return false;
  return true;
}

async function hydrateToolBlock(block) {
  if (!block || !block.lazyEntryId) return;
  if (isTodoTool(block.name) && normalizeTodoDetails(block.details)) {
    block.lazyEntryId = null;
    return;
  }
  if (block.lazyPromise) return block.lazyPromise;

  const file = state.activeFile;
  const entryId = block.lazyEntryId;
  block.lazyLoading = true;
  block.lazyPromise = (async () => {
    let response;
    try {
      response = await api.loadHistoryMessage(file, entryId);
    } catch (error) {
      response = { ok: false, error: error && error.message ? error.message : "工具输出读取失败" };
    }
    if (file !== state.activeFile) return;
    if (!response || !response.ok) {
      block.output = (response && response.error) || "工具输出读取失败";
      block.lazyEntryId = null;
      block.outputLoadError = true;
      return;
    }
    block.output = resultText(response.message);
    block.details = response.message.details || null;
    block.lazyEntryId = null;
    block.outputLoadError = false;
  })();
  try {
    await block.lazyPromise;
  } finally {
    block.lazyLoading = false;
    block.lazyPromise = null;
  }
}

function hydrateInlineToolBlock(block) {
  if (!inlineToolNeedsHydration(block) || block.lazyLoading) return;
  const loading = hydrateToolBlock(block);
  const rerender = () => {
    if (block.el && block.el.isConnected && block.group && block.group.expanded) renderToolCard(block.el, block);
  };
  rerender();
  loading.then(rerender, rerender);
}

// --- 块列表操作 -------------------------------------------------------------
