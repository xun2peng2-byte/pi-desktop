"use strict";

// 复用 Artifact 的版本存储和沙箱，把可操作回答放进对话流；文档仍走编辑面板。
window.IntelligentUI = (() => {
  let ctx = null;
  const mounted = new Set();
  const isInteractive = (type) => type === "html" || type === "svg" || type === "diagram";
  const validId = (id) => /^[a-f0-9]{12}$/.test(id || "");

  function init(context) {
    ctx = context;
    ctx.api.onArtifactsChanged?.((change) => {
      for (const entry of mounted) {
        if (entry.viewer.id !== change.id) continue;
        if (change.deleted) entry.viewer.markDeleted(change.id);
        else entry.viewer.refresh();
      }
    });
  }

  function savedInfo(id) {
    for (let i = ctx.state.blocks.length - 1; i >= 0; i--) {
      const block = ctx.state.blocks[i];
      if (block.kind === "interactive" && block.info?.id === id) return block.info;
      const info = block.artifacts?.find((item) => item.id === id);
      if (info) return info;
    }
    return null;
  }

  function typeOf(id) {
    return savedInfo(id)?.type || "";
  }

  function currentEntry(blocks, toolCallId, id) {
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i];
      if (block.kind === "user") break;
      if (block.kind === "interactive" &&
        (block.toolCalls.includes(toolCallId) || (validId(id) && block.info?.id === id))) return block;
    }
    return null;
  }

  function newEntry(toolCallId) {
    return { id: nextBlockId(), kind: "interactive", toolCalls: [toolCallId], info: null, args: {}, pending: false, error: "", viewer: null };
  }

  function sync(entry) {
    const viewer = entry.viewer;
    if (!viewer) return;
    viewer.notice = entry.error;
    const toolCallId = entry.toolCalls.at(-1);
    if (entry.info) {
      if (viewer.id !== entry.info.id || viewer.currentVersion() !== entry.info.version) {
        viewer.open(entry.info.id, { version: entry.info.version });
      }
      if (entry.pending) viewer.applyStream(toolCallId, entry.args, false);
      else viewer.endStream(toolCallId, !!entry.error);
    } else {
      viewer.showDraft(toolCallId, entry.args, false);
      if (!entry.pending) viewer.endStream(toolCallId, true);
    }
    viewer.renderHeader();
  }

  function render(host, entry) {
    if (entry.viewer) entry.viewer.destroy();
    host.className = "chat-interactive";
    host.setAttribute("aria-label", "智能交互回答");
    if (!window.ArtifactViewer && window.ensureArtifactViewer) {
      host.innerHTML = '<div class="genui-placeholder"><span class="spinner"></span><span>正在加载交互界面…</span></div>';
      window.ensureArtifactViewer().then((mod) => {
        if (!mod || !host.isConnected || entry.viewer) return;
        host.replaceChildren();
        entry.viewer = new mod.Viewer(host, { mode: "inline", ctx });
        mounted.add(entry);
        sync(entry);
      }).catch(() => {
        if (!host.isConnected || entry.viewer) return;
        host.innerHTML = '<div class="genui-placeholder"><span>交互界面加载失败，请重试</span></div>';
      });
      return;
    }
    entry.viewer = new ArtifactViewer.Viewer(host, { mode: "inline", ctx });
    mounted.add(entry);
    sync(entry);
  }

  /** 返回 true 表示已在对话里处理，不要自动打开右侧面板。 */
  function route(toolCallId, args) {
    if (!ctx || args.action === "read" || !["create", "update", "rewrite"].includes(args.action)) return false;
    const type = args.type || typeOf(args.id);
    if (!isInteractive(type)) return false;
    let entry = currentEntry(ctx.state.blocks, toolCallId, args.id);
    if (!entry) {
      entry = newEntry(toolCallId);
      if (validId(args.id)) entry.info = savedInfo(args.id);
      entry.args = args;
      entry.pending = true;
      appendBlock(entry);
    }
    if (!entry.toolCalls.includes(toolCallId)) entry.toolCalls.push(toolCallId);
    entry.args = args;
    entry.pending = true;
    entry.error = "";
    sync(entry);
    return true;
  }

  function complete(tool) {
    if (!ctx || !isArtifactTool(tool.name)) return false;
    const info = artifactToolInfo(tool);
    if (info.action === "read" || !isInteractive(info.type || typeOf(info.id))) return false;
    let entry = currentEntry(ctx.state.blocks, tool.toolCallId, info.id);
    if (!entry) {
      entry = newEntry(tool.toolCallId);
      entry.args = tool.args || {};
      if (validId(tool.args?.id)) entry.info = savedInfo(tool.args.id);
      appendBlock(entry);
    }
    if (!entry.toolCalls.includes(tool.toolCallId)) entry.toolCalls.push(tool.toolCallId);
    entry.pending = false;
    entry.error = tool.status === "error" || !validId(info.id) ? (entry.info ? "更新失败，显示上一版本" : "交互界面生成失败") : "";
    if (!entry.error) entry.info = info;
    sync(entry);
    return true;
  }

  /** 历史回放也生成相同的块，工具结果不必展开即可操作；同轮更新不重复挂载。 */
  function replay(blocks, tool) {
    const info = artifactToolInfo(tool);
    if (!isArtifactTool(tool.name) || tool.status !== "done" || info.action === "read" || !isInteractive(info.type) || !validId(info.id)) return;
    let entry = currentEntry(blocks, tool.toolCallId, info.id);
    if (!entry) {
      entry = newEntry(tool.toolCallId);
      blocks.push(entry);
    }
    if (!entry.toolCalls.includes(tool.toolCallId)) entry.toolCalls.push(tool.toolCallId);
    entry.info = info;
  }

  /** 前插半轮历史时，保留已显示的较新 UI，不重复挂载同一成品或重置正在操作的控件。 */
  function mergeEarlier(olderBlocks, currentBlocks) {
    const firstUser = currentBlocks.findIndex((block) => block.kind === "user");
    const prefix = firstUser < 0 ? currentBlocks : currentBlocks.slice(0, firstUser);
    const ids = new Set(prefix.filter((block) => block.kind === "interactive").map((block) => block.info?.id).filter(Boolean));
    for (let i = olderBlocks.length - 1; i >= 0; i--) {
      if (olderBlocks[i].kind === "user") break;
      if (olderBlocks[i].kind === "interactive" && ids.has(olderBlocks[i].info?.id)) olderBlocks.splice(i, 1);
    }
  }

  function finishPending() {
    if (!ctx) return;
    for (const entry of ctx.state.blocks) {
      if (entry.kind !== "interactive" || !entry.pending) continue;
      entry.pending = false;
      entry.error = "交互界面生成已中断";
      sync(entry);
    }
  }

  function reset() {
    for (const entry of mounted) {
      entry.viewer.destroy();
      entry.viewer = null;
    }
    mounted.clear();
  }

  return { init, isInteractive, typeOf, render, route, complete, replay, mergeEarlier, finishPending, reset };
})();
