"use strict";

// ---------------------------------------------------------------------------
// 聊天区点击委托（复制按钮、外链、文件 chip）
// ---------------------------------------------------------------------------

let userMessageActionPending = false;
let activeUserMessageEditor = null;
let fileContextMenuEl = null;

function closeFileContextMenu() {
  if (!fileContextMenuEl) return;
  fileContextMenuEl.remove();
  fileContextMenuEl = null;
}

function updateMissingFileChip(chip, result) {
  const raw = chip.getAttribute("data-file-path");
  const context = chip.__fileContext || "";
  const contextKey = chip.__fileContextKey || PiMemoryCache.textFingerprint(context);
  const info = { t: Date.now(), exists: false, resolved: result.resolved, isDir: false };
  filePathCache.set(fileRefCacheKey(state.cwd || "", raw, contextKey), info);
  applyFileRefInfo(chip, info);
}

async function runFileContextAction(action, chip, resolved) {
  if (action === "open") {
    chip.click();
    return;
  }
  if (action === "copy-path") {
    const result = await api.copyPath(resolved);
    if (!result || !result.ok) {
      if (result && result.exists === false) return updateMissingFileChip(chip, result);
      throw new Error((result && result.error) || "剪贴板写入失败");
    }
    toast("已复制绝对路径");
    return;
  }
  if (action === "copy-file") {
    const result = await api.copyFile(resolved);
    if (result && result.ok) {
      toast("已复制文件");
      return;
    }
    if (result && result.exists === false) return updateMissingFileChip(chip, result);
    throw new Error((result && result.error) || "复制文件失败");
  }
  const result = action === "open-with" ? await api.openPathWith(resolved) : await api.revealPath(resolved);
  if (result && result.ok) return;
  if (result && result.cancelled) return;
  if (result && result.exists === false) {
    updateMissingFileChip(chip, result);
    return;
  }
  throw new Error((result && result.error) || "文件操作失败");
}

function openFileContextMenu(chip, x, y) {
  closeFileContextMenu();
  const resolved = chip.dataset.resolved;
  if (!resolved) return;
  const items = [
    { act: "open", label: chip.classList.contains("file-chip--dir") ? "打开文件夹" : "打开" },
    { act: "open-with", label: "选择打开方式…", disabled: chip.classList.contains("file-chip--dir") },
    { act: "reveal", label: "在资源管理器中显示" },
    { sep: true },
    { act: "copy-file", label: "复制" },
    { act: "copy-path", label: "复制绝对路径" },
  ];
  const menu = document.createElement("div");
  menu.className = "wtab-menu file-chip-ctx-menu";
  menu.innerHTML = TabsView.ctxMenuHtml(items);
  document.body.appendChild(menu);
  menu.style.left = Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4)) + "px";
  menu.style.top = Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 4)) + "px";
  fileContextMenuEl = menu;
  menu.addEventListener("click", (event) => {
    const button = event.target.closest("[data-act]");
    if (!button || button.disabled) return;
    const action = button.dataset.act;
    closeFileContextMenu();
    runFileContextAction(action, chip, resolved).catch((error) => toast(error.message || "文件操作失败", "error"));
  });
}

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

function restoredUserMessageAttachments(block) {
  return [
    ...(block.images || []).map(restoredImageAttachment).filter(Boolean),
    ...(block.databaseRefs || []).map(restoredDatabaseAttachment).filter(Boolean),
    ...(block.contextRefs || []).map(restoredContextAttachment).filter(Boolean),
  ];
}

function resizeUserMessageEditor(textarea) {
  textarea.style.height = "auto";
  textarea.style.height = `${Math.min(Math.max(textarea.scrollHeight, 30), 220)}px`;
}

function cancelUserMessageEdit(line) {
  const current = activeUserMessageEditor;
  if (!current || (line && current.line !== line)) return;
  const copy = current.line.querySelector(".user-copy");
  if (copy) copy.hidden = false;
  current.editor.remove();
  current.line.classList.remove("is-editing", "is-edit-pending");
  activeUserMessageEditor = null;
}

function beginUserMessageEdit(line, block) {
  if (!line || !block || userMessageActionPending) return;
  if (state.isStreaming) {
    toast("当前会话仍在运行，请先停止后再编辑消息", "warning");
    return;
  }
  if (activeUserMessageEditor && activeUserMessageEditor.line === line) {
    activeUserMessageEditor.textarea.focus();
    return;
  }
  cancelUserMessageEdit();

  const editor = document.createElement("div");
  editor.className = "user-inline-editor";
  editor.innerHTML =
    '<textarea class="user-inline-editor-input" rows="1" aria-label="编辑消息"></textarea>' +
    '<div class="user-inline-editor-actions">' +
    '<button type="button" data-user-edit-action="cancel" data-tip="取消编辑" aria-label="取消编辑">' +
    '<svg viewBox="0 0 24 24"><path d="M18 6L6 18M6 6l12 12"/></svg></button>' +
    '<button type="button" data-user-edit-action="submit" data-tip="发送修改" aria-label="发送修改">' +
    '<svg viewBox="0 0 24 24"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4z"/></svg></button>' +
    '</div>';
  const textarea = editor.querySelector("textarea");
  textarea.value = block.text || "";
  const copy = line.querySelector(".user-copy");
  if (copy) copy.hidden = true;
  line.querySelector(".user-text").prepend(editor);
  line.classList.add("is-editing");
  activeUserMessageEditor = { line, block, editor, textarea };
  resizeUserMessageEditor(textarea);
  textarea.focus();
  textarea.setSelectionRange(textarea.value.length, textarea.value.length);
}

async function prepareEditedMessageItem(text, block, target) {
  const atts = restoredUserMessageAttachments(block);
  const databases = atts.filter((attachment) => attachment.kind === "database");
  const chatReferences = atts.filter((attachment) => attachment.kind === "context-reference");
  const [dbContext, chatReferenceContext] = await Promise.all([
    databases.length ? resolveDatabaseContext(databases) : null,
    chatReferences.length ? resolveChatReferenceContext(chatReferences) : null,
  ]);
  if (state.cwd !== target.cwd || state.activeFile !== target.file || state.session !== target.session) return null;

  const validChatReferences = chatReferenceContext && Array.isArray(chatReferenceContext.references)
    ? chatReferenceContext.references
    : [];
  const otherAttachments = atts.filter((attachment) => attachment.kind !== "context-reference");
  if (chatReferences.length && !validChatReferences.length && !text && !otherAttachments.length) {
    toast("引用目标已不存在，修改尚未提交", "warning", 3000);
    return null;
  }

  const images = atts
    .filter((attachment) => attachment.kind === "image")
    .map((attachment) => ({ type: "image", data: attachment.data, mimeType: attachment.mimeType }));
  let message = text;
  if (dbContext) message = DatabaseReference.append(message, dbContext.references, dbContext.context);
  if (validChatReferences.length) message = ChatReference.append(message, validChatReferences, chatReferenceContext.context);
  message = ChatReference.invokeSkill(message, validChatReferences);
  if (!message && images.length) message = "[图片]";
  return { id: ++queueSeq, rawText: text, atts, message, images };
}

function requestUserMessageFork(selector) {
  return api.forkUserMessage(selector);
}

/** fork 后原会话已入回收站：清掉它在本地状态里的残留。 */
function cleanupForkedSourceSession(response) {
  if (!response.sourceDiscarded || !response.sourceFile) return;
  state.sendQueues.delete(response.sourceFile);
  state.runningSessions.delete(response.sourceFile);
  state.runDetails.delete(response.sourceFile);
  state.runStarts.delete(response.sourceFile);
  if (window.WorkspaceTabs) WorkspaceTabs.closeSessionTab(response.sourceFile);
}

async function submitUserMessageEdit(line) {
  const current = activeUserMessageEditor;
  if (!current || current.line !== line || userMessageActionPending) return;
  if (state.isStreaming) {
    toast("当前会话仍在运行，请先停止后再发送修改", "warning");
    return;
  }
  const text = current.textarea.value.trim();
  const hasAttachments = !!((current.block.images || []).length || (current.block.databaseRefs || []).length || (current.block.contextRefs || []).length);
  if (!text && !hasAttachments) {
    toast("消息内容不能为空；如需删除请使用撤回", "warning");
    current.textarea.focus();
    return;
  }

  const target = { cwd: state.cwd, file: state.activeFile, session: state.session };
  userMessageActionPending = true;
  line.classList.add("is-edit-pending");
  current.textarea.readOnly = true;
  current.editor.querySelectorAll("button").forEach((button) => { button.disabled = true; });
  try {
    const item = await prepareEditedMessageItem(text, current.block, target);
    if (!item) {
      if (line.isConnected) toast("会话已切换，修改尚未提交", "warning", 3000);
      return;
    }
    const response = await requestUserMessageFork({
      entryId: current.block.entryId || "",
      rawText: current.block.rawText || "",
      discardSource: true,
    });
    if (!response || !response.ok) {
      if (!response || (!response.cancelled && !response.stale)) toast((response && response.error) || "修改消息失败", "error");
      return;
    }

    applyConnectData(response.bundle);
    activeUserMessageEditor = null;
    const sent = await sendQueueItem(item);
    cleanupForkedSourceSession(response);
    if (sent) toast("消息已更新并重新发送", "info", 2600);
    else toast("修改已保留在发送队列", "warning", 3600);
    if (response.warning) toast(response.warning, "warning", 8000);
    await refreshSessions();
  } catch (error) {
    toast(`修改消息失败：${String(error && error.message ? error.message : error)}`, "error", 8000);
  } finally {
    if (line.isConnected) {
      line.classList.remove("is-edit-pending");
      current.textarea.readOnly = false;
      current.editor.querySelectorAll("button").forEach((button) => { button.disabled = false; });
      current.textarea.focus();
    } else if (activeUserMessageEditor === current) {
      activeUserMessageEditor = null;
    }
    userMessageActionPending = false;
  }
}

async function recallUserMessage(block) {
  if (!block || userMessageActionPending) return;
  if (state.isStreaming) {
    toast("当前会话仍在运行，请先停止后再撤回消息", "warning");
    return;
  }
  const confirmed = await confirmDialog({
    title: "撤回这条消息？",
    message: "这条消息及其后的回复将从当前会话移除，原会话会移入系统回收站。",
    okText: "撤回",
    danger: true,
  });
  if (!confirmed) return;

  userMessageActionPending = true;
  showChatLoading("正在撤回消息…");
  try {
    const response = await requestUserMessageFork({
      entryId: block.entryId || "",
      rawText: block.rawText || "",
      discardSource: true,
    });
    if (!response || !response.ok) {
      if (!response || (!response.cancelled && !response.stale)) toast((response && response.error) || "撤回消息失败", "error");
      return;
    }

    if (response.sourceDiscarded && response.sourceFile) {
      state.sendQueues.delete(response.sourceFile);
      state.runningSessions.delete(response.sourceFile);
      state.runDetails.delete(response.sourceFile);
      state.runStarts.delete(response.sourceFile);
    }
    applyConnectData(response.bundle);
    if (response.sourceDiscarded && window.WorkspaceTabs && response.sourceFile) WorkspaceTabs.closeSessionTab(response.sourceFile);
    toast("消息已撤回", "info", 2400);
    if (response.warning) toast(response.warning, "warning", 8000);
    await refreshSessions();
  } catch (error) {
    toast(`撤回消息失败：${String(error && error.message ? error.message : error)}`, "error", 8000);
  } finally {
    hideChatLoading();
    userMessageActionPending = false;
  }
}

/** 重新生成：fork 到该消息并原样重发（原会话移入回收站，可恢复）。 */
async function regenerateUserMessage(block) {
  if (!block || userMessageActionPending) return;
  if (state.isStreaming) {
    toast("当前会话仍在运行，请先停止后再重新生成", "warning");
    return;
  }
  userMessageActionPending = true;
  try {
    const target = { cwd: state.cwd, file: state.activeFile, session: state.session };
    const item = await prepareEditedMessageItem(block.text || "", block, target);
    if (!item) return;
    const response = await requestUserMessageFork({
      entryId: block.entryId || "",
      rawText: block.rawText || "",
      discardSource: true,
    });
    if (!response || !response.ok) {
      if (!response || (!response.cancelled && !response.stale)) toast((response && response.error) || "重新生成失败", "error");
      return;
    }
    applyConnectData(response.bundle);
    const sent = await sendQueueItem(item);
    cleanupForkedSourceSession(response);
    if (sent) toast("正在重新生成回答", "info", 2400);
    else toast("重发已保留在发送队列", "warning", 3600);
    if (response.warning) toast(response.warning, "warning", 8000);
    await refreshSessions();
  } catch (error) {
    toast(`重新生成失败：${String(error && error.message ? error.message : error)}`, "error", 8000);
  } finally {
    userMessageActionPending = false;
  }
}

function runUserMessageAction(block, action, line) {
  if (action === "copy") copyText(block && block.text, "消息已复制");
  else if (action === "edit") beginUserMessageEdit(line, block);
  else if (action === "retry") regenerateUserMessage(block);
  else if (action === "recall") recallUserMessage(block);
}

async function copyAssistantAnswer(button) {
  const actions = button && button.closest(".assistant-actions");
  const block = actions && actions.__chatBlock;
  const answer = PiThinkingFilter.visibleMessageText(block && block.answerBlock && block.answerBlock.message);
  if (!answer.trim() || button.disabled) return;
  const text = answer.replace(/^(?:\r?\n)+|(?:\r?\n)+$/g, "");

  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  try {
    const result = await api.writeClipboardText(text);
    if (!result || !result.ok) throw new Error("剪贴板写入失败");
    clearTimeout(button.__copyResetTimer);
    button.classList.add("copied");
    button.innerHTML = ASSISTANT_COPY_DONE_ICON;
    PiTooltip.setText(button, "回答已复制");
    button.setAttribute("aria-label", "回答已复制");
    button.__copyResetTimer = setTimeout(() => {
      if (!button.isConnected) return;
      button.classList.remove("copied");
      button.innerHTML = ASSISTANT_COPY_ICON;
      PiTooltip.setText(button, "复制回答");
      button.setAttribute("aria-label", "复制回答");
    }, 1400);
  } catch (error) {
    toast(`复制回答失败：${String(error && error.message ? error.message : error)}`, "error");
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }
}

els.chat.addEventListener("click", (e) => {
  const inlineAction = e.target.closest("[data-user-edit-action]");
  if (inlineAction) {
    const line = inlineAction.closest(".msg-user-line");
    if (inlineAction.dataset.userEditAction === "cancel") cancelUserMessageEdit(line);
    else if (inlineAction.dataset.userEditAction === "submit") submitUserMessageEdit(line);
    return;
  }
  const messageAction = e.target.closest("[data-user-message-action]");
  if (messageAction) {
    const line = messageAction.closest(".msg-user-line");
    runUserMessageAction(line && line.__chatBlock, messageAction.dataset.userMessageAction, line);
    return;
  }
  const assistantAction = e.target.closest("[data-assistant-action]");
  if (assistantAction) {
    if (assistantAction.dataset.assistantAction === "copy") copyAssistantAnswer(assistantAction);
    return;
  }
  const copyBtn = e.target.closest("[data-copy]");
  if (copyBtn) {
    const code = copyBtn.closest("pre").querySelector("code");
    copyText(code ? code.textContent : "", "").then((ok) => {
      if (!ok || !copyBtn.isConnected) return;
      copyBtn.textContent = "已复制";
      setTimeout(() => (copyBtn.textContent = "复制"), 1200);
    });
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
        if (res && res.exists === false) return updateMissingFileChip(chip, res);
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

els.chat.addEventListener("contextmenu", (event) => {
  const chip = event.target.closest("button.file-chip[data-file-path][data-resolved]");
  if (!chip) {
    closeFileContextMenu();
    return;
  }
  event.preventDefault();
  openFileContextMenu(chip, event.clientX, event.clientY);
});

document.addEventListener("click", (event) => {
  if (fileContextMenuEl && !event.target.closest(".file-chip-ctx-menu")) closeFileContextMenu();
});
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") closeFileContextMenu();
});
window.addEventListener("blur", closeFileContextMenu);

els.chat.addEventListener("dblclick", (event) => {
  if (event.target.closest("button, a, textarea")) return;
  const line = event.target.closest(".msg-user-line");
  if (line) beginUserMessageEdit(line, line.__chatBlock);
});

els.chat.addEventListener("input", (event) => {
  if (event.target.matches(".user-inline-editor-input")) resizeUserMessageEditor(event.target);
});

els.chat.addEventListener("keydown", (event) => {
  if (!event.target.matches(".user-inline-editor-input")) return;
  const line = event.target.closest(".msg-user-line");
  if (event.key === "Escape") {
    event.preventDefault();
    cancelUserMessageEdit(line);
    return;
  }
  if (event.key === "Enter" && !event.shiftKey && !isImeKey(event)) {
    event.preventDefault();
    submitUserMessageEdit(line);
  }
});
