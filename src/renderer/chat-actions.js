"use strict";

// ---------------------------------------------------------------------------
// 聊天区点击委托（复制按钮、外链、文件 chip）
// ---------------------------------------------------------------------------

els.chat.addEventListener("click", (e) => {
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    const code = copyBtn.closest("pre").querySelector("code");
    navigator.clipboard.writeText(code ? code.textContent : "");
    copyBtn.textContent = "已复制";
    setTimeout(() => (copyBtn.textContent = "复制"), 1200);
    return;
  }
  const chip = e.target.closest("a.file-chip");
  if (chip) {
    e.preventDefault();
    const raw = chip.getAttribute("data-file-path");
    const context = chip.__fileContext || "";
    const contextKey = chip.__fileContextKey || PiMemoryCache.textFingerprint(context);
    const key = fileRefCacheKey(state.cwd || "", raw, contextKey);
    api
      .openPath(raw, state.cwd, context)
      .then((res) => {
        if (res && res.ok) {
          const info = {
            t: Date.now(),
            exists: true,
            resolved: res.resolved,
            isDir: !!res.isDir,
          };
          filePathCache.set(key, info);
          applyFileRefInfo(chip, info);
          return;
        }
        if (res && res.exists === false) {
          const info = { t: Date.now(), exists: false, resolved: res.resolved, isDir: false };
          filePathCache.set(key, info);
          applyFileRefInfo(chip, info);
          return;
        }
        toast((res && res.error) || "打开文件失败", "error");
      })
      .catch(() => toast("打开文件失败", "error"));
    return;
  }
  const link = e.target.closest("a[href]");
  if (link) {
    e.preventDefault();
    api.openExternal(link.href);
  }
});
