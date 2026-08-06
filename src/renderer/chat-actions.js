"use strict";

// ---------------------------------------------------------------------------
// 聊天区点击委托（复制按钮、外链、文件 chip）
// ---------------------------------------------------------------------------

let userMessageActionPending = false;

function restoredImageAttachment(image, index) {
  const source = image && image.source && typeof image.source === "object" ? image.source : null;
  const data = String((source && source.data) || (image && image.data) || "");
  const mimeType = String((source && source.mediaType) || (image && image.mimeType) || "image/png");
  if (!data) return null;
  const extension = mimeType === "image/jpeg" ? "jpg" : (mimeType.split("/")[1] || "png").replace(/[^a-z0-9]/gi, "");
  return {
    id: ++attachSeq,
    kind: "image",
    name: `原消息图片-${index + 1}.${extension || "png"}`,
    size: Math.round((data.length * 3) / 4),
    data,
    mimeType,
    previewUrl: `data:${mimeType};base64,${data}`,
  };
}

function restoredDatabaseAttachment(reference) {
  if (!reference || !reference.sourceId) return null;
  const refKind = ["source", "db", "schema", "table"].includes(reference.kind) ? reference.kind : "source";
  return {
    id: ++attachSeq,
    kind: "database",
    refKind,
    name: reference.label || "未命名数据源",
    type: reference.type || "",
    scopeLabel: reference.scopeLabel || "当前可见结构",
    sourceId: reference.sourceId,
    group: reference.group || "",
    groupKind: reference.groupKind === "schema" ? "schema" : "db",
    table: reference.table || "",
  };
}

function restoredContextAttachment(reference) {
  if (!reference || !reference.target) return null;
  return {
    id: ++attachSeq,
    kind: "context-reference",
    referenceKind: reference.kind || "session",
    target: reference.target,
    name: reference.label || "未命名引用",
    description: reference.kind === "session" ? projectName(reference.cwd || "") : "",
    cwd: reference.cwd || "",
  };
}

function restoreUserMessageToComposer(block) {
  const images = (block.images || []).map(restoredImageAttachment).filter(Boolean);
  const databases = (block.databaseRefs || []).map(restoredDatabaseAttachment).filter(Boolean);
  const references = (block.contextRefs || []).map(restoredContextAttachment).filter(Boolean);
  els.input.value = block.text || "";
  state.pendingAttachments = [...images, ...databases, ...references];
  renderAttachTray();
  autogrow();
  els.input.focus();
  els.input.setSelectionRange(els.input.value.length, els.input.value.length);
}

async function runUserMessageAction(block, action) {
  if (!block || userMessageActionPending) return;
  if (state.isStreaming) {
    toast("当前会话仍在运行，请先停止后再编辑或撤回消息", "warning");
    return;
  }

  const recalling = action === "recall";
  if (recalling) {
    const confirmed = await confirmDialog({
      title: "撤回这条消息？",
      message: "这条消息及其后的回复将从当前会话移除，原会话会移入系统回收站。",
      okText: "撤回",
      danger: true,
    });
    if (!confirmed) return;
  } else if (els.input.value.trim() || state.pendingAttachments.length) {
    const confirmed = await confirmDialog({
      title: "替换输入区内容？",
      message: "输入区已有未发送内容。继续编辑会用这条历史消息替换现有草稿和附件。",
      okText: "继续编辑",
    });
    if (!confirmed) return;
  }

  userMessageActionPending = true;
  showChatLoading(recalling ? "正在撤回消息…" : "正在创建可编辑分支…");
  try {
    const response = await api.forkUserMessage({
      entryId: block.entryId || "",
      rawText: block.rawText || "",
      discardSource: recalling,
    });
    if (!response || !response.ok) {
      if (!response || (!response.cancelled && !response.stale)) toast((response && response.error) || "消息操作失败", "error");
      return;
    }

    if (recalling && response.sourceFile) {
      state.sendQueues.delete(response.sourceFile);
      state.runningSessions.delete(response.sourceFile);
      state.runStarts.delete(response.sourceFile);
    }
    applyConnectData(response.bundle);
    if (recalling) {
      if (window.WorkspaceTabs && response.sourceFile) WorkspaceTabs.closeSessionTab(response.sourceFile);
      toast("消息已撤回", "info", 2400);
    } else {
      restoreUserMessageToComposer(block);
      toast("已恢复到输入区，修改后重新发送", "info", 2800);
    }
    if (response.warning) toast(response.warning, "warning", 8000);
    await refreshSessions();
  } catch (error) {
    toast(`消息操作失败：${String(error && error.message ? error.message : error)}`, "error", 8000);
  } finally {
    hideChatLoading();
    userMessageActionPending = false;
  }
}

els.chat.addEventListener("click", (e) => {
  const messageAction = e.target.closest("[data-user-message-action]");
  if (messageAction) {
    const line = messageAction.closest(".msg-user-line");
    runUserMessageAction(line && line.__chatBlock, messageAction.dataset.userMessageAction);
    return;
  }
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    const code = copyBtn.closest("pre").querySelector("code");
    navigator.clipboard.writeText(code ? code.textContent : "");
    copyBtn.textContent = "已复制";
    setTimeout(() => (copyBtn.textContent = "复制"), 1200);
    return;
  }
  const chip = e.target.closest("button.file-chip[data-file-path], a.file-chip[data-file-path]");
  if (chip) {
    e.preventDefault();
    if (chip.getAttribute("aria-busy") === "true") return;
    const raw = chip.getAttribute("data-file-path");
    const resolved = chip.dataset.resolved || "";
    const context = chip.__fileContext || "";
    const contextKey = chip.__fileContextKey || PiMemoryCache.textFingerprint(context);
    const key = fileRefCacheKey(state.cwd || "", raw, contextKey);
    chip.classList.add("file-chip--opening");
    chip.setAttribute("aria-busy", "true");
    if ("disabled" in chip) chip.disabled = true;
    api
      .openPath(resolved || raw, resolved ? "" : state.cwd, resolved ? "" : context)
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
      .catch(() => toast("打开文件失败", "error"))
      .finally(() => {
        if (!chip.isConnected) return;
        chip.classList.remove("file-chip--opening");
        chip.removeAttribute("aria-busy");
        if ("disabled" in chip) chip.disabled = false;
      });
    return;
  }
  const link = e.target.closest("a[href]");
  if (link) {
    e.preventDefault();
    api.openExternal(link.href);
  }
});

els.chat.addEventListener("dblclick", (event) => {
  if (event.target.closest("button, a")) return;
  const line = event.target.closest(".msg-user-line");
  if (line) runUserMessageAction(line.__chatBlock, "edit");
});
