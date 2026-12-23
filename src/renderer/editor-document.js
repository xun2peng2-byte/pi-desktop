"use strict";

// 主编辑器、侧栏和终端预览共用同一套 CodeMirror 文档状态。
window.PiEditorDocument = (() => {
  function edited(tab) {
    if (tab.syncingDoc) return false;
    tab.version += 1;
    tab.dirty = true;
    tab.confirmClose = false;
    tab.confirmDiscard = false;
    return true;
  }

  function sync(tab) {
    tab.dirty = false;
    tab.confirmClose = false;
    tab.confirmDiscard = false;
    if (!tab.view) return;
    const current = tab.view.state.doc.toString();
    const next = (tab.text || "").replace(/\r\n?/g, "\n");
    if (current === next) return;
    tab.syncingDoc = true;
    try {
      tab.view.dispatch({ changes: { from: 0, to: current.length, insert: next } });
    } finally {
      tab.syncingDoc = false;
    }
  }

  async function save(tab, api) {
    // 只排入用户明确保存的快照。前一次写入成功后，下一次才有正确的磁盘修改时间。
    tab.requestedSave = tab.view.state.doc;
    if (tab.saving) return;
    tab.saving = true;
    try {
      while (tab.requestedSave) {
        const doc = tab.requestedSave;
        tab.requestedSave = null;
        const text = doc.sliceString(0, doc.length, tab.eol);
        const result = await api.previewWrite(tab.token, text, tab.mtimeMs);
        if (!result.ok) return result;
        tab.text = text;
        tab.mtimeMs = result.mtimeMs;
        tab.size = result.size;
        tab.version += 1;
        tab.dirty = !!tab.view && !tab.view.state.doc.eq(doc);
        tab.stale = false;
        tab.confirmClose = false;
        tab.confirmDiscard = false;
        if (tab.requestedSave?.eq(doc)) break;
      }
      return { ok: true };
    } finally {
      tab.saving = false;
      tab.requestedSave = null;
    }
  }

  return { edited, sync, save };
})();
