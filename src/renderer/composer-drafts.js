"use strict";

// 输入区的归属独立于 activeFile：导航先改会话状态，旧输入仍须写回旧会话。
const DRAFTS_KEY = "piDesktop.inputDrafts";
const RICH_DRAFTS_KEY = "piDesktop.inputRichDrafts";
const DRAFTS_LIMIT = 30;
const DRAFT_SAVE_DELAY_MS = 300;
const composerContexts = new Map();
let composerOwner = null;
let composerDraftTimer = null;
let composerDrafts = null;
let composerRichDrafts = null;

function composerDraftKey() {
  return state.activeFile || `new@${state.cwd || ""}`;
}

function readDraftStorage(key) {
  try {
    const raw = localStorage.getItem(key);
    const value = raw ? JSON.parse(raw) : {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return {};
    return value;
  } catch {
    try { localStorage.removeItem(key); } catch { /* ignore */ }
    return {};
  }
}

function loadComposerDrafts() {
  return composerDrafts ||= readDraftStorage(DRAFTS_KEY);
}

function loadComposerRichDrafts() {
  return composerRichDrafts ||= readDraftStorage(RICH_DRAFTS_KEY);
}

function composerContext(key) {
  if (!composerContexts.has(key)) {
    composerContexts.set(key, {
      key, text: loadComposerDrafts()[key] || "", html: loadComposerRichDrafts()[key] || "",
      attachments: [], pending: 0,
    });
  }
  const context = composerContexts.get(key);
  if (context !== composerOwner) {
    context.text = loadComposerDrafts()[key] || "";
    context.html = loadComposerRichDrafts()[key] || "";
  }
  return context;
}

function captureComposerOwner() {
  composerOwner ||= composerContext(composerDraftKey());
  composerOwner.attachments = state.pendingAttachments;
  composerOwner.model = state.session?.model;
  return composerOwner;
}

async function loadComposerAttachment(owner, load) {
  const current = resolvedComposerOwner(owner);
  current.pending += 1;
  try { return await load(); }
  finally { resolvedComposerOwner(current).pending -= 1; }
}

function resolvedComposerOwner(owner) {
  while (owner.adoptedBy) owner = owner.adoptedBy;
  return owner;
}

function persistComposerOwner(owner) {
  const drafts = loadComposerDrafts();
  const richDrafts = loadComposerRichDrafts();
  if (owner.text) {
    // delete 后重插保证按最近活跃（LRU）顺序淘汰
    delete drafts[owner.key];
    delete richDrafts[owner.key];
    drafts[owner.key] = owner.text;
    richDrafts[owner.key] = owner.html;
  } else {
    delete drafts[owner.key];
    delete richDrafts[owner.key];
  }
  for (const key of Object.keys(drafts).slice(0, -DRAFTS_LIMIT)) {
    delete drafts[key];
    delete richDrafts[key];
    const context = composerContexts.get(key);
    if (context !== composerOwner && !context?.attachments.length && !context?.pending) composerContexts.delete(key);
  }
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(drafts));
    localStorage.setItem(RICH_DRAFTS_KEY, JSON.stringify(richDrafts));
  } catch (error) {
    console.error("[composer draft]", error);
    toast("草稿保存失败，当前内容仍保留在内存中", "error");
  }
}

function saveComposerDraft() {
  clearTimeout(composerDraftTimer);
  composerDraftTimer = null;
  const owner = captureComposerOwner();
  owner.text = els.input.value;
  owner.html = owner.text && typeof els.input.getRichHtml === "function" ? els.input.getRichHtml() : "";
  persistComposerOwner(owner);
}

function scheduleComposerDraftSave() {
  captureComposerOwner();
  clearTimeout(composerDraftTimer);
  composerDraftTimer = setTimeout(saveComposerDraft, DRAFT_SAVE_DELAY_MS);
}

function displayComposerOwner() {
  if (composerOwner.text && composerOwner.html) els.input.setRichHtml(composerOwner.html);
  else els.input.value = composerOwner.text;
  state.pendingAttachments = composerOwner.attachments;
  historyNav = null;
  autogrow();
  renderAttachTray();
}

function adoptComposerOwner(key) {
  const target = composerContext(key);
  let mergedTarget = false;
  // 项目准备期间的新输入与目标会话的旧草稿都保留，不能用临时草稿覆盖旧草稿。
  if (target !== composerOwner && target.text) {
    const hadOwn = !!composerOwner.text;
    const separator = hadOwn ? "\n\n" : "";
    composerOwner.text = target.text + separator + composerOwner.text;
    composerOwner.html = hadOwn ? "" : (target.html || "");
    mergedTarget = true;
  }
  if (target !== composerOwner && target.attachments.length) {
    composerOwner.attachments = [...target.attachments, ...composerOwner.attachments];
    mergedTarget = true;
  }
  if (target !== composerOwner) {
    composerOwner.pending += target.pending;
    target.adoptedBy = composerOwner;
  }
  delete loadComposerDrafts()[composerOwner.key];
  delete loadComposerRichDrafts()[composerOwner.key];
  composerContexts.delete(composerOwner.key);
  composerOwner.key = key;
  composerContexts.set(key, composerOwner);
  persistComposerOwner(composerOwner);
  return mergedTarget;
}

function restoreComposerDraft({ adoptPending = false } = {}) {
  const key = composerDraftKey();
  if (composerOwner?.key === key) return;
  let shouldDisplay = true;
  if (composerOwner) {
    saveComposerDraft();
    if (adoptPending) {
      shouldDisplay = adoptComposerOwner(key);
    } else {
      if (!composerOwner.text && !composerOwner.attachments.length && !composerOwner.pending) composerContexts.delete(composerOwner.key);
      composerOwner = composerContext(key);
    }
  } else composerOwner = composerContext(key);
  // 后台新会话落盘时目标会话没有旧草稿：保留输入区原样，避免打断正在输入的内容、光标与输入法组合。
  if (shouldDisplay) displayComposerOwner();
}

function appendComposerAttachment(owner, attachment) {
  owner = resolvedComposerOwner(owner);
  if (owner === composerOwner) owner.attachments = state.pendingAttachments;
  if (attachment.kind === "file" && owner.attachments.some((item) => item.kind === "file" && item.path === attachment.path)) return;
  owner.attachments.push(attachment);
  if (owner === composerOwner) renderAttachTray();
}

function restoreComposerSubmission(owner, { text, html, attachments }) {
  owner = resolvedComposerOwner(owner);
  if (owner === composerOwner) saveComposerDraft();
  if (!owner.text) { owner.text = text; owner.html = html; }
  const ids = new Set(owner.attachments.map((item) => item.id));
  owner.attachments = [...attachments.filter((item) => !ids.has(item.id)), ...owner.attachments];
  composerContexts.set(owner.key, owner);
  persistComposerOwner(owner);
  if (owner === composerOwner) displayComposerOwner();
}

function composerHasPendingContent() {
  return !!(els.input.value || state.pendingAttachments.length || composerOwner?.pending);
}

window.addEventListener("beforeunload", saveComposerDraft);
window.addEventListener("storage", (event) => {
  if (event.storageArea === localStorage && (event.key === null || [DRAFTS_KEY, RICH_DRAFTS_KEY].includes(event.key))) {
    composerDrafts = null;
    composerRichDrafts = null;
  }
});
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden" && composerDraftTimer) saveComposerDraft();
});
