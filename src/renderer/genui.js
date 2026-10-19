"use strict";

// 智能界面（Intelligent UI / DIL）：模型在回答里写 ```dil 代码块 → 主进程编译 → 隔离沙箱里的 Worker 运行 →
// 宿主组件把元素树渲染进对话流。用户操作在本地即时生效；带键的状态按会话落盘，
// 重新打开时恢复，下一轮由 pi 扩展作为隐藏上下文交给模型。
// 与 Artifact 的 HTML / SVG 内嵌界面并存：那条路线继续负责小游戏、动画与自定义绘图。
window.GenUI = (() => {
  const STREAM_COMPILE_MS = 120;
  const STATE_SAVE_MS = 400;
  const SWEEP_MS = 30000;
  let ctx = null;
  const views = new Set();
  let saved = { sessionFile: null, promise: null, views: {} };

  function init(context) {
    ctx = context;
    setInterval(sweep, SWEEP_MS);
  }

  /** FNV-1a：源码指纹，消息时间戳对不上时（外部内核回放）按它找回状态。 */
  function hash(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) h = Math.imul(h ^ text.charCodeAt(i), 16777619) >>> 0;
    return h.toString(16).padStart(8, "0");
  }

  function savedViews(sessionFile) {
    if (saved.sessionFile !== sessionFile) saved = { sessionFile, promise: null, views: {} };
    if (!saved.promise) {
      const current = saved;
      current.promise = (sessionFile ? ctx.api.genuiStateList(sessionFile) : Promise.resolve(null))
        .then((res) => {
          if (res && res.ok && res.views) Object.assign(current.views, res.views);
          return current.views;
        })
        .catch(() => current.views);
    }
    return saved.promise;
  }

  async function savedStateFor(sessionFile, key, sourceHash) {
    const all = await savedViews(sessionFile);
    if (all[key]) return all[key].state || null;
    if (!sourceHash) return null;
    const match = Object.values(all).find((view) => view && view.hash === sourceHash);
    return match ? match.state || null : null;
  }

  function rememberState(sessionFile, key, view) {
    if (saved.sessionFile === sessionFile) saved.views[key] = view;
  }

  class View {
    constructor({ sessionFile, key }) {
      this.sessionFile = sessionFile;
      this.key = key;
      this.source = "";
      this.streaming = false;
      this.closed = false;
      this.lastState = null;
      this.latest = null;
      this.runner = null;
      this.renderer = null;
      this.hasTree = false;
      this.label = "";
      this.error = "";
      this.compiling = false;
      this.dirty = false;
      this.compileTimer = null;
      this.saveTimer = null;
      this.pendingSave = null;
      this.detachedSweeps = 0;
      this.destroyed = false;
      this.el = document.createElement("div");
      this.el.className = "genui-block";
      this.el.setAttribute("aria-label", "智能界面");
      this.el.innerHTML =
        '<div class="dil-root genui-view"><div class="genui-placeholder"><span class="spinner"></span><span>正在生成界面…</span></div></div>' +
        '<div class="genui-status" role="status" hidden></div>' +
        '<pre class="genui-source" hidden><code></code></pre>' +
        '<div class="genui-tools" role="toolbar" aria-label="智能界面操作">' +
          '<button type="button" data-genui-action="source" data-tip="查看界面源码" aria-label="查看界面源码">' +
            '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/></svg></button>' +
          '<button type="button" data-genui-action="reset" data-tip="恢复初始状态" aria-label="恢复初始状态">' +
            '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg></button>' +
        "</div>";
      this.root = this.el.querySelector(".genui-view");
      this.statusEl = this.el.querySelector(".genui-status");
      this.sourceEl = this.el.querySelector(".genui-source");
      this.el.querySelector('[data-genui-action="source"]').addEventListener("click", () => this.toggleSource());
      this.el.querySelector('[data-genui-action="reset"]').addEventListener("click", () => this.reset());
      views.add(this);
    }

    setSource(source, { streaming, closed }) {
      this.streaming = !!streaming;
      const justClosed = !!closed && !this.closed;
      this.closed = !!closed;
      this.el.classList.toggle("genui-streaming", this.streaming && !this.closed);
      if (!this.sourceEl.hidden) this.sourceEl.firstChild.textContent = source;
      if (source !== this.source) {
        this.source = source;
        this.scheduleCompile(this.streaming ? STREAM_COMPILE_MS : 0);
      }
      // 源码写完后补记指纹：外部内核回放时消息时间戳可能对不上，靠它找回状态
      if (justClosed && this.lastState) this.queueState(this.lastState, "shape");
      this.renderStatus();
    }

    scheduleCompile(delay) {
      if (this.destroyed) return;
      if (this.compiling || this.compileTimer) {
        this.dirty = true;
        return;
      }
      this.compileTimer = setTimeout(() => {
        this.compileTimer = null;
        this.compile();
      }, delay);
    }

    async compile() {
      this.compiling = true;
      this.dirty = false;
      const source = this.source;
      let res = null;
      try {
        res = await ctx.api.genuiCompile(source);
      } catch (error) {
        res = { ok: false, error: error && error.message };
      }
      this.compiling = false;
      if (this.destroyed) return;
      if (res && res.ok) this.push(res);
      else this.fail(`界面编译失败：${(res && res.error) || "未知错误"}`);
      if (this.dirty || source !== this.source) this.scheduleCompile(this.streaming ? STREAM_COMPILE_MS : 0);
    }

    push(res) {
      this.latest = res;
      if (!this.runner) {
        this.startRunner();
        return;
      }
      if (this.starting) return; // startRunner 启动后会补发最新版本
      this.runner.update({ program: res.code, constants: res.constants });
    }

    async startRunner(initialStateOverride) {
      const runner = GenuiSandbox.createRunner({
        onSnapshot: (msg) => this.runner === runner && this.onSnapshot(msg),
        onState: (state, reason) => this.runner === runner && this.queueState(state, reason),
        onFailure: (error, stage) => this.runner === runner && this.onFailure(error, stage),
        onAction: (name, args) => this.runner === runner && this.onAction(name, args),
      });
      this.runner = runner;
      this.starting = true;
      try {
        const initialState = initialStateOverride !== undefined
          ? initialStateOverride
          : await savedStateFor(this.sessionFile, this.key, this.closed ? hash(this.source) : "");
        if (this.destroyed || this.runner !== runner) return;
        const first = this.latest;
        await runner.start({ program: first.code, constants: first.constants, initialState });
        if (this.latest !== first && this.runner === runner) runner.update({ program: this.latest.code, constants: this.latest.constants });
      } catch (error) {
        this.fail(`智能界面沙箱不可用：${error && error.message}`);
      } finally {
        this.starting = false;
      }
    }

    onSnapshot(msg) {
      if (msg.error) {
        this.error = `界面计算出错：${msg.error.message || msg.error.name || "未知错误"}`;
        if (!this.hasTree) this.showFallback();
        this.renderStatus();
        return;
      }
      if (!msg.tree) {
        // 程序目前什么也不画（只有 {@body} 语句）：生成结束后去掉占位
        if (!this.hasTree && !(this.streaming && !this.closed)) this.root.textContent = "";
        return;
      }
      if (!this.renderer) {
        this.root.textContent = "";
        this.renderer = GenuiRenderer.mount(this.root, { onEvent: (fnId, args) => this.runner?.trigger(fnId, args) });
      }
      this.renderer.update(msg.tree);
      this.hasTree = true;
      this.error = "";
      this.label = GenuiRenderer.firstTitle(msg.tree) || this.label;
      this.el.setAttribute("aria-label", this.label ? `智能界面：${this.label}` : "智能界面");
      this.renderStatus();
    }

    onFailure(error, stage) {
      const message = (error && (error.message || error.name)) || "未知错误";
      this.error = stage === "event" ? `操作处理出错：${message}` : message;
      if (!this.hasTree && stage !== "event") this.showFallback();
      this.renderStatus();
    }

    fail(message) {
      this.error = message;
      if (!this.hasTree) this.showFallback();
      this.renderStatus();
    }

    /** 沙箱不可用或首次渲染就失败：退回编译器给出的静态 Markdown，至少能读。 */
    showFallback() {
      if (this.streaming && !this.closed) return;
      const markdown = this.latest && this.latest.fallbackMarkdown;
      this.renderer?.destroy();
      this.renderer = null;
      this.root.innerHTML = markdown ? `<div class="md genui-fallback">${Markdown.render(markdown)}</div>` : "";
    }

    renderStatus() {
      const generating = this.streaming && !this.closed;
      const text = this.error && !generating ? this.error : "";
      this.statusEl.hidden = !text;
      if (this.statusEl.textContent !== text) this.statusEl.textContent = text;
    }

    /** initial / shape 是基线（立即保存，保证先于用户操作落盘）；event 是用户操作，合并后延迟保存。 */
    queueState(state, reason) {
      if (!this.sessionFile || !state || typeof state !== "object") return;
      this.lastState = state;
      if (reason !== "event") {
        if (this.pendingSave && this.pendingSave.reason === "event") this.flushState();
        this.pendingSave = { state, reason: reason === "shape" ? "shape" : "initial" };
        this.flushState();
        return;
      }
      this.pendingSave = { state, reason: "event" };
      clearTimeout(this.saveTimer);
      this.saveTimer = setTimeout(() => this.flushState(), STATE_SAVE_MS);
    }

    flushState() {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
      const pending = this.pendingSave;
      this.pendingSave = null;
      if (!pending) return;
      const sourceHash = this.closed ? hash(this.source) : "";
      rememberState(this.sessionFile, this.key, { state: pending.state, hash: sourceHash });
      ctx.api.genuiStateSave({ sessionFile: this.sessionFile, key: this.key, hash: sourceHash, label: this.label, state: pending.state, reason: pending.reason })
        .catch(() => {});
    }

    async onAction(name, args) {
      if (name === "copy") {
        await copyText(String(args[0] ?? ""), "已复制");
        return;
      }
      if (name === "openUrl") {
        let url;
        try {
          url = new URL(String(args[0] ?? ""));
        } catch {
          return;
        }
        if (url.protocol !== "https:" && url.protocol !== "http:") {
          ctx.toast("智能界面只能打开网页链接", "warning");
          return;
        }
        const ok = await ctx.confirmDialog({ title: "打开外部链接", message: `这个界面想在浏览器中打开：\n${url.href}`, okText: "在浏览器中打开" });
        if (ok) await ctx.api.openExternal(url.href);
        return;
      }
      if (name === "sendMessage") {
        const text = String(args[0] ?? "").trim();
        if (text && typeof sendTextPrompt === "function") {
          this.flushState(); // 先把界面状态落盘，下一轮的隐藏上下文才能带上
          await sendTextPrompt(text);
        }
      }
    }

    toggleSource() {
      const show = this.sourceEl.hidden;
      this.sourceEl.hidden = !show;
      if (show) this.sourceEl.firstChild.textContent = this.source;
      this.el.classList.toggle("genui-source-open", show);
    }

    /** 恢复初始状态：换一个新 Worker，不带保存的状态启动。 */
    reset() {
      if (!this.latest) return;
      this.runner?.dispose();
      this.runner = null;
      this.error = "";
      this.startRunner(null);
      this.renderStatus();
    }

    destroy() {
      if (this.destroyed) return;
      this.flushState();
      this.destroyed = true;
      clearTimeout(this.compileTimer);
      this.runner?.dispose();
      this.runner = null;
      this.renderer?.destroy();
      this.renderer = null;
      views.delete(this);
    }
  }

  /** 已经离开文档的界面（消息被替换、历史被重建）释放 Worker；连续两次扫描都不在文档中才算。 */
  function sweep() {
    for (const view of views) {
      if (view.el.isConnected) view.detachedSweeps = 0;
      else if (++view.detachedSweeps >= 2) view.destroy();
    }
  }

  function viewKey(message, partIndex, dilIndex, source) {
    const ts = message && message.timestamp != null ? String(message.timestamp) : `h${hash(source.slice(0, 200))}`;
    return `${ts}:${partIndex}:${dilIndex}`.replace(/[^\w:.-]/g, "_").slice(0, 160);
  }

  function teardown(rec) {
    for (const item of rec.genui.items) {
      item.view?.destroy();
      item.el.remove();
    }
    rec.genui = null;
  }

  /**
   * 渲染助手消息里的一个文本 part。没有 ```dil 块时返回 false，调用方照常整体渲染 Markdown；
   * 有界面时把 part 拆成 Markdown 片段与界面片段逐个对齐更新：流式中的界面保持同一个沙箱与 DOM，不会闪烁。
   */
  function renderPart(rec, text, { streaming = false, message = null, partIndex = 0, decorate = null } = {}) {
    if (!ctx || !window.GenuiSegments || !GenuiSegments.hasBlocks(text)) {
      if (rec.genui) {
        teardown(rec);
        rec.el.className = "md";
      }
      return false;
    }
    if (rec.genui && rec.genui.container !== rec.el) teardown(rec);
    if (!rec.genui) {
      Markdown.resetStream(rec.el);
      rec.el.className = "md-flow";
      rec.el.textContent = "";
      rec.genui = { container: rec.el, items: [] };
    }
    const segments = GenuiSegments.split(text);
    const items = rec.genui.items;
    let dilIndex = 0;
    segments.forEach((segment, i) => {
      let item = items[i];
      if (item && item.kind !== segment.kind) {
        item.view?.destroy();
        item.el.remove();
        item = null;
      }
      if (!item) {
        if (segment.kind === "md") {
          const el = document.createElement("div");
          el.className = "md";
          item = { kind: "md", el, rendered: undefined };
        } else {
          const view = new View({ sessionFile: ctx.state.activeFile || "", key: viewKey(message, partIndex, dilIndex, segment.source) });
          item = { kind: "dil", el: view.el, view };
        }
        items[i] = item;
      }
      if (rec.el.children[i] !== item.el) rec.el.insertBefore(item.el, rec.el.children[i] || null);
      if (segment.kind === "md") {
        if (item.rendered !== segment.text || item.streaming !== streaming) {
          Markdown.renderInto(item.el, segment.text, { streaming, decorate });
          item.rendered = segment.text;
          item.streaming = streaming;
        }
      } else {
        item.view.setSource(segment.source, { streaming, closed: segment.closed });
        dilIndex++;
      }
    });
    for (const item of items.splice(segments.length)) {
      item.view?.destroy();
      item.el.remove();
    }
    return true;
  }

  /** 会话切换 / 历史重建：释放全部 Worker（状态已落盘，重建后的界面会恢复）。 */
  function reset() {
    for (const view of [...views]) view.destroy();
  }

  return { init, renderPart, reset, hash, get viewCount() { return views.size; } };
})();
