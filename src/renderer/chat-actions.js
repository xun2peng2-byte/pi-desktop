"use strict";

// ---------------------------------------------------------------------------
// 聊天区点击委托（复制按钮、外链、文件 chip）
// ---------------------------------------------------------------------------

let userMessageActionPending = false;
let activeUserMessageEditor = null;
let fileContextMenuEl = null;
const FILE_MANAGER_NAME = PiPlatform.isMac ? "访达" : PiPlatform.isWindows ? "资源管理器" : "文件管理器";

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
  if (action === "attach") {
    if (els.input.readOnly) return toast("请稍后再添加附件", "warning");
    return attachReplyFile(resolved);
  }
  if (action === "preview") {
    await previewFileChip(chip);
    return;
  }
  if (action === "open") {
    openFileChipExternally(chip);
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
    ...(chip.classList.contains("file-chip--dir") ? [] : [{ act: "preview", label: "在侧栏预览" }]),
    { act: "attach", label: "引用到下一条消息" },
    { act: "open", label: chip.classList.contains("file-chip--dir") ? "打开文件夹" : "用默认应用打开" },
    { act: "open-with", label: "选择打开方式…", disabled: chip.classList.contains("file-chip--dir") },
    { act: "reveal", label: `在${FILE_MANAGER_NAME}中显示` },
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
  if (typeof api.getDefaultOpener === "function") {
    const isDir = chip.classList.contains("file-chip--dir");
    Promise.resolve(api.getDefaultOpener(resolved, "", ""))
      .then((res) => {
        if (fileContextMenuEl !== menu || !menu.isConnected || !res || !res.ok) return;
        const openBtn = menu.querySelector('[data-act="open"]');
        if (!openBtn) return;
        const appName = typeof res.appName === "string" ? res.appName.trim() : "";
        if (!appName) return;
        openBtn.textContent = isDir
          ? `打开文件夹（${appName}）`
          : res.source === "settings" ? `用 ${appName} 打开` : `用默认应用打开（${appName}）`;
        openBtn.title = res.source === "settings"
          ? `用常规设置默认应用打开：${appName}（可在设置中修改）`
          : `用系统默认应用打开：${appName}`;
        menu.style.left = Math.max(4, Math.min(x, window.innerWidth - menu.offsetWidth - 4)) + "px";
      })
      .catch(() => { /* ignore */ });
  }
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
    description: reference.kind === "session" ? projectName(reference.cwd || "")
      : ["file", "directory"].includes(reference.kind) ? reference.target : "",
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

function userMessageSelector(block, sessionFile = state.activeFile) {
  return { entryId: block && block.entryId || "", rawText: block && block.rawText || "", sessionFile };
}

async function chooseWorkspaceRollback(block, sessionFile) {
  let preview;
  try {
    preview = await api.previewWorkspaceRollback(userMessageSelector(block, sessionFile));
  } catch {
    return { proceed: true, restore: false };
  }
  if (!preview || !preview.ok) {
    toast(`工作区检查点读取失败：${(preview && preview.error) || "未知错误"}`, "warning", 5000);
    return { proceed: true, restore: false };
  }
  if (!preview.available) return { proceed: true, restore: false };
  const mod = await import("./workbench/checkpoints.mjs");
  return mod.choose({ api, sessionFile, preview });
}

/** fork 后原会话已入回收站：清掉它在本地状态里的残留。 */
function cleanupForkedSourceSession(response) {
  if (!response.sourceDiscarded || !response.sourceFile) return;
  state.sendQueues.delete(response.sourceFile);
  state.runningSessions.delete(response.sourceFile);
  state.runDetails.delete(response.sourceFile);
  state.runStarts.delete(response.sourceFile);
  state.lastEventSeqByFile?.delete(response.sourceFile);
  if (typeof pruneSessionRunMetrics === "function") pruneSessionRunMetrics(response.sourceFile);
  if (window.WorkspaceTabs) WorkspaceTabs.closeSessionTab(response.sourceFile);
}

function countFollowingTurns(block) {
  const list = state.blocks || [];
  const idx = list.indexOf(block);
  if (idx < 0) return 0;
  let count = 0;
  for (let i = idx + 1; i < list.length; i++) {
    if (list[i] && list[i].kind === "user") count += 1;
  }
  return count;
}

async function confirmHistoryTruncation(block, verb) {
  const following = countFollowingTurns(block);
  if (!following) return true;
  return confirmDialog({
    title: `${verb}历史消息？`,
    message: `此操作将从该轮重新开始，之后的 ${following} 轮对话会从当前会话移除（原会话保留在回收站可恢复）。确定继续？`,
    okText: `继续${verb}`,
    danger: true,
  });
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
  const isSameTarget = () => state.cwd === target.cwd && state.activeFile === target.file;
  userMessageActionPending = true;
  line.classList.add("is-edit-pending");
  current.textarea.readOnly = true;
  current.editor.querySelectorAll("button").forEach((button) => { button.disabled = true; });
  try {
    if (!await confirmHistoryTruncation(current.block, "编辑重发")) return;
    if (!isSameTarget()) {
      if (line.isConnected) toast("会话已切换，修改尚未提交", "warning", 3000);
      return;
    }
    const item = await prepareEditedMessageItem(text, current.block, target);
    if (!item) {
      if (line.isConnected) toast("会话已切换，修改尚未提交", "warning", 3000);
      return;
    }
    const rollback = await chooseWorkspaceRollback(current.block, target.file);
    if (!rollback.proceed) return;
    if (!isSameTarget()) {
      if (line.isConnected) toast("会话已切换，修改尚未提交", "warning", 3000);
      return;
    }
    const response = await requestUserMessageFork({
      entryId: current.block.entryId || "",
      rawText: current.block.rawText || "",
      sessionFile: target.file,
      discardSource: true,
      restoreWorkspace: rollback.restore, restoreFiles: rollback.files,
    });
    if (!response || !response.ok) {
      if (!response || (!response.cancelled && !response.stale)) toast((response && response.error) || "修改消息失败", "error");
      return;
    }
    if (!isSameTarget()) {
      cleanupForkedSourceSession(response);
      await refreshSessions();
      toast("会话已切换，修改未覆盖当前会话", "warning", 3000);
      return;
    }

    applyConnectData(response.bundle);
    activeUserMessageEditor = null;
    const sent = await sendQueueItem(item);
    cleanupForkedSourceSession(response);
    if (sent) toast(response.workspaceRestored ? "消息与文件已回滚并重新发送" : "消息已更新并重新发送", "info", 2600);
    else toast("修改已保留在发送队列", "warning", 3600);
    if (response.warning) toast(response.warning, "warning", 8000);
    await refreshSessions();
  } catch (error) {
    toast(`修改消息失败：${errorText(error)}`, "error", 8000);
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
  const sourceFile = state.activeFile;
  const sourceCwd = state.cwd;
  const isSameSource = () => state.activeFile === sourceFile && state.cwd === sourceCwd;
  userMessageActionPending = true;
  let loadingShown = false;
  try {
    const confirmed = await confirmDialog({
      title: "撤回这条消息？",
      message: "这条消息及其后的回复将从当前会话移除，原会话会移入系统回收站。",
      okText: "撤回",
      danger: true,
    });
    if (!confirmed || !isSameSource()) return;

    const rollback = await chooseWorkspaceRollback(block, sourceFile);
    if (!rollback.proceed || !isSameSource()) return;

    showChatLoading("正在撤回消息…");
    loadingShown = true;
    const response = await requestUserMessageFork({
      entryId: block.entryId || "",
      rawText: block.rawText || "",
      sessionFile: sourceFile,
      discardSource: true,
      restoreWorkspace: rollback.restore, restoreFiles: rollback.files,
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
      state.lastEventSeqByFile?.delete(response.sourceFile);
      if (typeof pruneSessionRunMetrics === "function") pruneSessionRunMetrics(response.sourceFile);
    }
    if (!isSameSource()) {
      if (response.sourceDiscarded && window.WorkspaceTabs && response.sourceFile) WorkspaceTabs.closeSessionTab(response.sourceFile);
      await refreshSessions();
      return;
    }
    applyConnectData(response.bundle);
    if (response.sourceDiscarded && window.WorkspaceTabs && response.sourceFile) WorkspaceTabs.closeSessionTab(response.sourceFile);
    toast(response.workspaceRestored ? "消息与文件改动已撤回" : "消息已撤回", "info", 2400);
    if (response.warning) toast(response.warning, "warning", 8000);
    await refreshSessions();
  } catch (error) {
    toast(`撤回消息失败：${errorText(error)}`, "error", 8000);
  } finally {
    if (loadingShown) hideChatLoading();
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
  const target = { cwd: state.cwd, file: state.activeFile, session: state.session };
  const isSameTarget = () => state.cwd === target.cwd && state.activeFile === target.file;
  userMessageActionPending = true;
  try {
    if (!await confirmHistoryTruncation(block, "重新生成")) return;
    if (!isSameTarget()) return;
    const item = await prepareEditedMessageItem(block.text || "", block, target);
    if (!item || !isSameTarget()) return;
    const rollback = await chooseWorkspaceRollback(block, target.file);
    if (!rollback.proceed || !isSameTarget()) return;
    const response = await requestUserMessageFork({
      entryId: block.entryId || "",
      rawText: block.rawText || "",
      sessionFile: target.file,
      discardSource: true,
      restoreWorkspace: rollback.restore, restoreFiles: rollback.files,
    });
    if (!response || !response.ok) {
      if (!response || (!response.cancelled && !response.stale)) toast((response && response.error) || "重新生成失败", "error");
      return;
    }
    if (!isSameTarget()) {
      cleanupForkedSourceSession(response);
      await refreshSessions();
      return;
    }
    applyConnectData(response.bundle);
    const sent = await sendQueueItem(item);
    cleanupForkedSourceSession(response);
    if (sent) toast(response.workspaceRestored ? "文件已恢复，正在重新生成回答" : "正在重新生成回答", "info", 2400);
    else toast("重发已保留在发送队列", "warning", 3600);
    if (response.warning) toast(response.warning, "warning", 8000);
    await refreshSessions();
  } catch (error) {
    toast(`重新生成失败：${errorText(error)}`, "error", 8000);
  } finally {
    userMessageActionPending = false;
  }
}

async function copyUserMessage(block) {
  if (!block?.images?.length) return copyText(block && block.text, "消息已复制");
  try {
    const images = block.images.map((image) => image.source
      ? `data:${image.source.mediaType};base64,${image.source.data}`
      : `data:${image.mimeType};base64,${image.data}`);
    const message = { text: block.text || "", images };
    if (images.length === 1) {
      const source = await loadImageEl(images[0]);
      const canvas = document.createElement("canvas");
      canvas.width = source.naturalWidth;
      canvas.height = source.naturalHeight;
      canvas.getContext("2d").drawImage(source, 0, 0);
      message.image = canvas.toDataURL("image/png");
    }
    const result = await api.writeClipboardMessage(message);
    if (!result?.ok) throw new Error(result?.error || "剪贴板写入失败");
    toast("消息和图片已复制", "info", 1200);
  } catch (error) {
    showErrorToast("复制失败", errorText(error));
  }
}

function runUserMessageAction(block, action, line) {
  if (action === "copy") copyUserMessage(block);
  else if (action === "edit") beginUserMessageEdit(line, block);
  else if (action === "retry") regenerateUserMessage(block);
  else if (action === "recall") recallUserMessage(block);
}

async function copyAssistantAnswer(button) {
  const actions = button && button.closest(".assistant-actions");
  const block = actions && actions.__chatBlock;
  const answer = (block?.answers || []).map((item) => PiThinkingFilter.visibleMessageText(item.message))
    .filter((text) => text.trim()).join("\n\n");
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
    toast(`复制回答失败：${errorText(error)}`, "error");
  } finally {
    if (button.isConnected) {
      button.disabled = false;
      button.removeAttribute("aria-busy");
    }
  }
}

// Shell 代码块的「运行」：在内置终端里执行，终端面板按需加载。
function runCodeBlock(button) {
  if (button.disabled) return;
  const code = button.closest("pre")?.querySelector("code");
  const command = code ? Markdown.commandText(code.textContent) : "";
  if (!command) return;
  button.disabled = true;
  button.setAttribute("aria-busy", "true");
  prepareTerminalPanel()
    .then((panel) => panel.runCommand(command))
    .catch((error) => toast(`在终端中运行失败：${errorText(error)}`, "error"))
    .finally(() => {
      if (!button.isConnected) return;
      button.disabled = false;
      button.removeAttribute("aria-busy");
    });
}

els.chat.addEventListener("click", handleChatClick);
document.querySelector(".side-log")?.addEventListener("click", handleChatClick);

function handleChatClick(e) {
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
    const act = assistantAction.dataset.assistantAction;
    if (act === "copy") copyAssistantAnswer(assistantAction);
    else if (act === "regenerate") {
      const host = assistantAction.closest(".assistant-actions");
      const block = host && host.__chatBlock;
      const list = state.blocks || [];
      const idx = block ? list.indexOf(block) : -1;
      for (let i = (idx >= 0 ? idx - 1 : list.length - 1); i >= 0; i--) {
        if (list[i] && list[i].kind === "user") {
          regenerateUserMessage(list[i]);
          break;
        }
      }
    }
    return;
  }
  const artifactCard = e.target.closest("[data-artifact-open]");
  if (artifactCard) {
    // 聊天里的卡片在侧栏打开（与对话并排），侧栏里可以再展开成标签页
    const options = { title: artifactCard.dataset.artifactTitle || "", version: Number(artifactCard.dataset.artifactVersion) || null };
    if (window.ArtifactDock) ArtifactDock.open(artifactCard.dataset.artifactOpen, options);
    else if (window.WorkspaceTabs) WorkspaceTabs.openArtifactTab(artifactCard.dataset.artifactOpen, options);
    return;
  }
  const sourceTrigger = e.target.closest(".citation-pill[data-source-id], .source-chip[data-source-id]");
  if (sourceTrigger && window.PiChatSources) {
    e.preventDefault();
    PiChatSources.showPopover(sourceTrigger, sourceTrigger.dataset.sourceId, {
      index: sourceTrigger.dataset.sourceIndex || null,
    });
    return;
  }
  const wrapBtn = e.target.closest("[data-wrap-code]");
  if (wrapBtn) {
    const pre = wrapBtn.closest("pre");
    const wrapped = pre.classList.toggle("code-wrapped");
    wrapBtn.setAttribute("aria-pressed", String(wrapped));
    PiTooltip.setText(wrapBtn, wrapped ? "取消自动换行" : "自动换行");
    if (e.currentTarget === els.chat && stickToBottom) scrollToBottom();
    return;
  }
  const collapseBtn = e.target.closest("[data-collapse-code]");
  if (collapseBtn) {
    const pre = collapseBtn.closest("pre.code-block");
    if (!pre) return;
    preserveChatScroll(pre, () => {
      const collapsed = pre.classList.toggle("is-collapsed");
      const lines = Number(collapseBtn.dataset.lineCount) || 0;
      collapseBtn.setAttribute("aria-expanded", String(!collapsed));
      const labelEl = collapseBtn.querySelector("span");
      if (labelEl) labelEl.textContent = collapsed ? `展开全部 ${lines} 行` : "收起代码";
    });
    return;
  }
  const toolCopyBtn = e.target.closest("[data-tool-copy-output]");
  if (toolCopyBtn) {
    const body = toolCopyBtn.closest(".tool-inline-body, .session-inspector-tool-body");
    const out = body?.querySelector(".tool-output");
    const text = out ? out.textContent : "";
    if (!text) return;
    copyText(text, "").then((ok) => {
      if (!toolCopyBtn.isConnected) return;
      clearTimeout(toolCopyBtn.__copyTimer);
      toolCopyBtn.__idleText ||= toolCopyBtn.textContent;
      toolCopyBtn.classList.toggle("copied", !!ok);
      toolCopyBtn.textContent = ok ? "已复制" : "复制失败";
      toolCopyBtn.__copyTimer = setTimeout(() => {
        if (!toolCopyBtn.isConnected) return;
        toolCopyBtn.classList.remove("copied");
        toolCopyBtn.textContent = toolCopyBtn.__idleText;
      }, 1400);
    });
    return;
  }
  const toolTailBtn = e.target.closest("[data-tool-tail]");
  if (toolTailBtn) {
    const body = toolTailBtn.closest(".tool-inline-body, .session-inspector-tool-body");
    const out = body?.querySelector(".tool-output");
    if (out) out.scrollTop = out.scrollHeight;
    return;
  }
  const toolFileAnchor = e.target.closest("[data-tool-fp-open]");
  if (toolFileAnchor && window.FilePreviewDock) {
    e.stopPropagation();
    const target = toolFileAnchor.dataset.toolFpOpen;
    const line = Number(toolFileAnchor.dataset.fpLine) || null;
    if (target) {
      FilePreviewDock.open({ path: target, cwd: state.cwd || "", line, source: toolFileAnchor.hasAttribute("data-fp-source") });
    }
    return;
  }
  const runBtn = e.target.closest("[data-run-code]");
  if (runBtn) {
    runCodeBlock(runBtn);
    return;
  }
  const copyBtn = e.target.closest("[data-copy], [data-quote-copy]");
  if (copyBtn) {
    if (copyBtn.disabled) return;
    const code = copyBtn.closest("pre")?.querySelector("code");
    const quote = copyBtn.closest("blockquote");
    const label = quote && !code ? "引用" : "内容";
    copyBtn.disabled = true;
    copyBtn.setAttribute("aria-busy", "true");
    copyText(code ? code.textContent : quote.innerText.trim(), "")
      .then((ok) => {
        if (!copyBtn.isConnected) return;
        clearTimeout(copyBtn.__copyResetTimer);
        copyBtn.__copyIdleHtml ||= copyBtn.innerHTML;
        if (!ok) {
          copyBtn.classList.add("copy-failed");
          const labelSpan = copyBtn.querySelector(".code-copy-label");
          if (labelSpan) labelSpan.textContent = "复制失败";
          PiTooltip.setText(copyBtn, `复制${label}失败`);
          copyBtn.setAttribute("aria-label", `复制${label}失败`);
          if (typeof announceChatStatus === "function") announceChatStatus(`复制${label}失败`);
          copyBtn.__copyResetTimer = setTimeout(() => {
            if (!copyBtn.isConnected) return;
            copyBtn.classList.remove("copy-failed");
            copyBtn.innerHTML = copyBtn.__copyIdleHtml;
            PiTooltip.setText(copyBtn, `复制${label}`);
            copyBtn.setAttribute("aria-label", `复制${label}`);
          }, 1800);
          return;
        }
        copyBtn.classList.remove("copy-failed");
        copyBtn.classList.add("copied");
        const hasTextLabel = !!copyBtn.querySelector(".code-copy-label");
        copyBtn.innerHTML = hasTextLabel
          ? `${ASSISTANT_COPY_DONE_ICON}<span class="code-copy-label" aria-hidden="true">已复制</span>`
          : ASSISTANT_COPY_DONE_ICON;
        PiTooltip.setText(copyBtn, `${label}已复制`);
        copyBtn.setAttribute("aria-label", `${label}已复制`);
        if (typeof announceChatStatus === "function") announceChatStatus(`${label}已复制`);
        copyBtn.__copyResetTimer = setTimeout(() => {
          if (!copyBtn.isConnected) return;
          copyBtn.classList.remove("copied");
          copyBtn.innerHTML = copyBtn.__copyIdleHtml;
          PiTooltip.setText(copyBtn, `复制${label}`);
          copyBtn.setAttribute("aria-label", `复制${label}`);
        }, 1400);
      })
      .finally(() => {
        if (!copyBtn.isConnected) return;
        copyBtn.disabled = false;
        copyBtn.removeAttribute("aria-busy");
      });
    return;
  }
  const outputAction = e.target.closest("[data-output-action]");
  if (outputAction) {
    const file = outputAction.closest(".turn-output-row, pi-chat-image")?.querySelector("[data-resolved]");
    if (file?.dataset.resolved) {
      runFileContextAction(outputAction.dataset.outputAction, file, file.dataset.resolved)
        .catch((error) => toast(error.message || "文件操作失败", "error"));
    }
    return;
  }
  const chip = e.target.closest("button.file-chip[data-file-path], a.file-chip[data-file-path]");
  if (chip) {
    e.preventDefault();
    if (chip.getAttribute("aria-busy") === "true") return;
    // 文件默认在右侧预览栏打开（DSH 式）；Ctrl/⌘+点击、文件夹仍交给系统
    if (!(e.ctrlKey || e.metaKey) && !chip.classList.contains("file-chip--dir") && window.FilePreviewDock) {
      previewFileChip(chip);
      return;
    }
    openFileChipExternally(chip);
    return;
  }
  const link = e.target.closest("a[href]");
  if (link) {
    e.preventDefault();
    api.openExternal(link.href);
  }
}

/** 在侧栏预览文件引用；路径里的 :行号 / #L行号 用来定位。目录或无法预览时退回系统打开。 */
async function previewFileChip(chip) {
  const raw = chip.getAttribute("data-file-path") || "";
  const resolved = chip.dataset.resolved || "";
  const opened = await FilePreviewDock.open({
    path: resolved || raw,
    cwd: resolved ? "" : state.cwd,
    context: resolved ? "" : chip.__fileContext || "",
    line: Number(chip.dataset.line) || null,
  });
  if (opened === false) openFileChipExternally(chip);
}

function openFileChipExternally(chip) {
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
          line: Number(chip.dataset.line) || null,
        };
        filePathCache.set(key, info);
        applyFileRefInfo(chip, info);
        if (res.revealed) toast(`没有可打开此类文件的应用，已在${FILE_MANAGER_NAME}中显示`);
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
}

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

let chatSelectionButton = null;
let chatSelectionText = "";

function hideChatSelectionButton() {
  if (chatSelectionButton) chatSelectionButton.hidden = true;
  chatSelectionText = "";
}

function showChatSelectionButton() {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed || !selection.rangeCount) return hideChatSelectionButton();
  const range = selection.getRangeAt(0);
  if (!els.chat.contains(range.startContainer) || !els.chat.contains(range.endContainer)) return hideChatSelectionButton();
  const parent = range.commonAncestorContainer.nodeType === Node.ELEMENT_NODE
    ? range.commonAncestorContainer
    : range.commonAncestorContainer.parentElement;
  if (parent && parent.closest("button, textarea, input, [contenteditable=true]")) return hideChatSelectionButton();
  const text = selection.toString().trim();
  const rects = range.getClientRects();
  const bounds = els.chat.getBoundingClientRect();
  const rect = Array.from(rects).find((r) => r.width && r.height && r.bottom > bounds.top && r.top < bounds.bottom);
  if (!text || !rect) return hideChatSelectionButton();

  if (!chatSelectionButton) {
    chatSelectionButton = document.createElement("div");
    chatSelectionButton.className = "chat-selection-menu";
    chatSelectionButton.setAttribute("role", "group");
    chatSelectionButton.setAttribute("aria-label", "选中文字操作");
    chatSelectionButton.innerHTML = '<button type="button" class="chat-selection-add">添加到对话</button>' +
      '<button type="button" class="chat-selection-side">在侧边聊天中提问</button>';
    chatSelectionButton.hidden = true;
    chatSelectionButton.addEventListener("mousedown", (event) => event.preventDefault());
    chatSelectionButton.addEventListener("click", (event) => {
      if (!chatSelectionText || !event.target.closest("button")) return;
      const clipped = chatSelectionText.slice(0, 12000);
      if (clipped.length < chatSelectionText.length) toast("选中内容较长，已截取前 12000 个字符", "warning");
      window.getSelection()?.removeAllRanges();
      hideChatSelectionButton();
      if (event.target.closest(".chat-selection-side")) SideChat.open(clipped);
      else ChatComposer.addQuote(clipped);
    });
    document.body.appendChild(chatSelectionButton);
  }
  chatSelectionText = text;
  chatSelectionButton.hidden = false;
  const buttonRect = chatSelectionButton.getBoundingClientRect();
  const left = rect.left - buttonRect.width * 0.28;
  const above = rect.top - buttonRect.height - 7;
  const top = above >= bounds.top ? above : Math.min(range.getBoundingClientRect().bottom + 7, bounds.bottom - buttonRect.height);
  chatSelectionButton.style.left = `${Math.max(bounds.left + 6, Math.min(left, bounds.right - buttonRect.width - 6))}px`;
  chatSelectionButton.style.top = `${Math.max(8, top)}px`;
}

els.chat.addEventListener("mouseup", () => setTimeout(showChatSelectionButton));
els.chat.addEventListener("keyup", (event) => {
  if (event.key !== "Escape") setTimeout(showChatSelectionButton);
});
els.chat.addEventListener("scroll", hideChatSelectionButton, { passive: true });
window.addEventListener("resize", hideChatSelectionButton);
window.addEventListener("blur", hideChatSelectionButton);
document.addEventListener("keydown", (event) => {
  if (event.key === "Escape") hideChatSelectionButton();
});
document.addEventListener("selectionchange", () => {
  if (window.getSelection()?.isCollapsed) hideChatSelectionButton();
});
document.addEventListener("mousedown", (event) => {
  if (!event.target.closest(".chat-selection-menu")) hideChatSelectionButton();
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
