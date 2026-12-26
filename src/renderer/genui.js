"use strict";

// 智能界面（Intelligent UI / DIL）：模型在回答里写 ```dil 代码块 → 主进程编译 → 隔离沙箱里的 Worker 运行 →
// 宿主组件把元素树渲染进对话流。用户操作在本地即时生效；带键的状态按会话落盘，
// 重新打开时恢复，下一轮由 pi 扩展作为隐藏上下文交给模型。
// 与 Artifact 的 HTML / SVG 内嵌界面并存：那条路线继续负责小游戏、动画与自定义绘图。
//
// 出了问题不静默：编译诊断、沙箱里被保护罩吞掉的错误、宿主没有的组件、事件处理报错都汇成一份问题清单
// （GenuiProblems），显示在界面下方（可展开详情、一键「让模型修复」），并记入状态库，下一轮作为
// genui_diagnostics 交给模型。pi 内核下还会在同一次回答里自动修正：回答结束时 pi 扩展经主进程请这里
// 在沙箱里试跑一遍（validateRun），有问题就让模型立刻重写，出错的旧界面随后折叠（markAutofix）。
window.GenUI = (() => {
  const STREAM_COMPILE_MS = 120;
  const STATE_SAVE_MS = 400;
  const PROBLEM_REPORT_MS = 800;
  const SWEEP_MS = 30000;
  // 生成于这段时间内的界面才把编译/渲染问题报给模型：打开很久以前的会话不该把旧问题翻出来。
  const RECENT_MS = 15 * 60 * 1000;
  // 试跑一个界面最多等多久：要比沙箱自己的 3 秒看门狗再多留出 Worker 启动的时间，死循环才会以 timeout 报上来
  const VALIDATE_RUN_MS = 5000;
  const { collectProblems, formatProblem, problemKey, plainProblem, sourceHash: hash, errorText } = window.GenuiProblems;
  let ctx = null;
  const views = new Set();
  let sweepTimer = null;
  function syncSweepTimer() {
    if (views.size && !sweepTimer) {
      sweepTimer = setInterval(sweep, SWEEP_MS);
    } else if (!views.size && sweepTimer) {
      clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }
  // 已经在同一次回答里自动修正过的界面（按源码指纹）：它们折叠起来，新界面在下方
  const superseded = new Set();
  let saved = { sessionFile: null, promise: null, views: {} };

  let eventsBound = false;

  function init(context, { bindEvents = true } = {}) {
    ctx = context;
    if (!bindEvents || eventsBound) return;
    eventsBound = true;
    ctx.api.onGenuiValidate?.((request) => {
      validateRun(request).then(
        (result) => ctx.api.genuiValidateResult({ id: request.id, result }),
        (error) => ctx.api.genuiValidateResult({ id: request.id, result: { error: { name: "SandboxError", message: String(error && error.message) } } }),
      );
    });
    ctx.api.onGenuiAutofix?.((payload) => markAutofix(payload && payload.hashes));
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

  /**
   * 在沙箱里试跑一个编译好的界面（不进聊天、不落盘），交回首轮渲染发现的问题素材。
   * 主进程替 pi 扩展做同轮自动修正前的校验时调用：模型写的代码只在这里的隔离沙箱里执行。
   */
  function validateRun({ code, constants } = {}) {
    return new Promise((resolve) => {
      let done = false;
      let runner = null;
      const finish = (result) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        runner?.dispose();
        resolve(result);
      };
      const timer = setTimeout(() => finish({ timeout: true }), VALIDATE_RUN_MS);
      runner = GenuiSandbox.createRunner({
        onSnapshot: (msg) => finish({
          error: msg.error || null,
          faults: Array.isArray(msg.faults) ? msg.faults : [],
          unknown: msg.tree ? GenuiRenderer.unknownTags(msg.tree) : [],
          lint: msg.tree && GenuiRenderer.lintTree ? GenuiRenderer.lintTree(msg.tree) : [],
          label: msg.tree ? GenuiRenderer.firstTitle(msg.tree) : "",
        }),
        onFailure: (error, stage) => finish({ error: { name: (error && error.name) || "SandboxError", message: (error && error.message) || "沙箱出错" }, stage }),
        onState: () => {},
        onAction: () => {},
      });
      runner.start({ program: String(code || ""), constants: constants || {}, initialState: null })
        .catch((error) => finish({ unavailable: true, message: String(error && error.message) }));
    });
  }

  /** 同一次回答里已经让模型重写过的界面：折叠起来，新界面在下方。 */
  function markAutofix(hashes) {
    if (!Array.isArray(hashes)) return;
    for (const h of hashes) if (typeof h === "string" && /^[0-9a-f]{8}$/.test(h)) superseded.add(h);
    for (const view of views) view.checkSuperseded();
  }

  function isRecent(message) {
    const raw = message && message.timestamp;
    const ts = typeof raw === "number" ? raw : Date.parse(String(raw || ""));
    return Number.isFinite(ts) && Math.abs(Date.now() - ts) < RECENT_MS;
  }

  class View {
    constructor({ sessionFile, key, live = false, local = null }) {
      this.sessionFile = sessionFile;
      this.local = local;
      this.key = key;
      // live：这个界面是本窗口里刚生成的（见过流式输出，或消息很新），它的问题才报给模型
      this.live = !!live;
      this.source = "";
      this.streaming = false;
      this.closed = false;
      this.lastState = null;
      this.latest = null;
      this.runner = null;
      this.renderer = null;
      this.hasTree = false;
      this.label = "";
      // 问题来源：编译失败 / 沙箱故障 / 渲染抛错 / 事件处理抛错 / 保护罩吞掉的错误 / 宿主没有的组件
      this.compileError = "";
      this.sandboxError = "";
      this.renderError = "";
      this.eventErrors = [];
      this.faults = [];
      this.unknown = [];
      this.lint = [];
      this.problemsOpen = false;
      // <timer> 节拍：上一拍的快照回来之前不发下一拍（慢的界面自然降帧，不会排队）
      this.tickInFlight = false;
      this.visible = true;
      this.expanded = false;
      this.isSuperseded = false;
      this.reportTimer = null;
      this.reportedSig = "[]";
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
        '<div class="genui-status" hidden><span class="genui-status-text" role="status"></span>' +
          '<button type="button" class="genui-status-btn" data-genui-action="problems" aria-expanded="false">详情</button>' +
          '<button type="button" class="genui-status-btn genui-status-fix" data-genui-action="fix">让模型修复</button></div>' +
        '<ol class="genui-problems" hidden></ol>' +
        '<pre class="genui-source" hidden><code></code></pre>' +
        '<div class="genui-tools" role="toolbar" aria-label="智能界面操作">' +
          '<button type="button" data-genui-action="expand" data-tip="放大查看" aria-label="放大查看" aria-pressed="false">' +
            '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7"/></svg></button>' +
          '<button type="button" data-genui-action="source" data-tip="查看界面源码" aria-label="查看界面源码">' +
            '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m16 18 6-6-6-6M8 6l-6 6 6 6"/></svg></button>' +
          '<button type="button" data-genui-action="reset" data-tip="恢复初始状态" aria-label="恢复初始状态">' +
            '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/></svg></button>' +
        "</div>";
      this.root = this.el.querySelector(".genui-view");
      this.statusEl = this.el.querySelector(".genui-status");
      this.statusTextEl = this.el.querySelector(".genui-status-text");
      this.problemsBtn = this.el.querySelector('[data-genui-action="problems"]');
      this.fixBtn = this.el.querySelector('[data-genui-action="fix"]');
      this.problemsEl = this.el.querySelector(".genui-problems");
      this.sourceEl = this.el.querySelector(".genui-source");
      this.problemsBtn.addEventListener("click", () => this.toggleProblems());
      this.fixBtn.addEventListener("click", () => this.fixWithModel());
      this.el.querySelector('[data-genui-action="source"]').addEventListener("click", () => this.toggleSource());
      this.el.querySelector('[data-genui-action="reset"]').addEventListener("click", () => this.reset());
      this.expandBtn = this.el.querySelector('[data-genui-action="expand"]');
      this.expandBtn.addEventListener("click", () => this.toggleExpanded());
      this.onKeydown = (ev) => {
        if (ev.key === "Escape" && this.expanded) {
          ev.stopPropagation();
          this.toggleExpanded(false);
        }
      };
      // 离开视口的界面暂停 <timer>：动画与模拟只在看得见时跑
      this.visibility = typeof IntersectionObserver !== "undefined"
        ? new IntersectionObserver((entries) => {
          for (const entry of entries) this.visible = entry.isIntersecting;
        })
        : null;
      this.visibility?.observe(this.el);
      views.add(this);
      syncSweepTimer();
    }

    setSource(source, { streaming, closed }) {
      this.streaming = !!streaming;
      if (this.streaming) this.live = true;
      const justClosed = !!closed && !this.closed;
      this.closed = !!closed;
      this.el.classList.toggle("genui-streaming", this.streaming && !this.closed);
      if (!this.sourceEl.hidden) this.sourceEl.firstChild.textContent = source;
      if (source !== this.source) {
        this.source = source;
        this.eventErrors = []; // 换了程序，旧程序的事件报错不再成立
        this.scheduleCompile(this.streaming ? STREAM_COMPILE_MS : 0);
      }
      // 源码写完后补记指纹：外部内核回放时消息时间戳可能对不上，靠它找回状态
      if (justClosed && this.lastState) this.queueState(this.lastState, "shape");
      this.renderStatus();
      this.checkSuperseded();
    }

    checkSuperseded() {
      if (!this.local && !this.isSuperseded && this.closed && !this.streaming && superseded.has(hash(this.source))) this.setSuperseded();
    }

    /** 模型已在同一次回答里重写了这个界面：只留一行说明，需要时可以展开看原界面。 */
    setSuperseded() {
      this.isSuperseded = true;
      const count = this.problems().length;
      const note = document.createElement("div");
      note.className = "genui-superseded-note";
      const text = document.createElement("span");
      text.textContent = count ? `这个界面有 ${count} 处问题，已让模型在下方重新生成` : "这个界面有问题，已让模型在下方重新生成";
      const toggle = document.createElement("button");
      toggle.type = "button";
      toggle.className = "genui-status-btn";
      toggle.textContent = "查看原界面";
      toggle.setAttribute("aria-expanded", "false");
      toggle.addEventListener("click", () => {
        const open = this.el.classList.toggle("genui-superseded-open");
        toggle.textContent = open ? "收起原界面" : "查看原界面";
        toggle.setAttribute("aria-expanded", open ? "true" : "false");
      });
      note.append(text, toggle);
      this.el.prepend(note);
      this.el.classList.add("genui-superseded");
      // 这些问题已随自动修正交给模型，下一轮不必再提
      this.flushReport(true);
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
      else {
        this.compileError = `界面编译失败：${(res && res.error) || "未知错误"}`;
        if (!this.hasTree) this.showFallback();
        this.renderStatus();
      }
      if (this.dirty || source !== this.source) this.scheduleCompile(this.streaming ? STREAM_COMPILE_MS : 0);
    }

    push(res) {
      this.latest = res;
      if (this.compileError) {
        this.compileError = "";
        this.renderStatus();
      }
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
          : this.local ? this.local.values[this.key] || null
          : await savedStateFor(this.sessionFile, this.key, this.closed ? hash(this.source) : "");
        if (this.destroyed || this.runner !== runner) return;
        const first = this.latest;
        await runner.start({ program: first.code, constants: first.constants, initialState });
        if (this.latest !== first && this.runner === runner) runner.update({ program: this.latest.code, constants: this.latest.constants });
      } catch (error) {
        this.sandboxError = `智能界面沙箱不可用：${error && error.message}`;
        if (!this.hasTree) this.showFallback();
        this.renderStatus();
      } finally {
        this.starting = false;
      }
    }

    onSnapshot(msg) {
      this.tickInFlight = false;
      this.faults = Array.isArray(msg.faults) ? msg.faults : [];
      if (msg.error) {
        this.renderError = `界面计算出错：${errorText(msg.error)}`;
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
        this.renderer = GenuiRenderer.mount(this.root, {
          onEvent: (fnId, args) => this.runner?.trigger(fnId, args),
          onTimer: (fnId, args) => this.tick(fnId, args),
          isActive: () => this.isActive(),
        });
      }
      this.renderer.update(msg.tree);
      this.hasTree = true;
      this.renderError = "";
      this.unknown = GenuiRenderer.unknownTags ? GenuiRenderer.unknownTags(msg.tree) : [];
      this.lint = GenuiRenderer.lintTree ? GenuiRenderer.lintTree(msg.tree) : [];
      this.label = GenuiRenderer.firstTitle(msg.tree) || this.label;
      this.el.setAttribute("aria-label", this.label ? `智能界面：${this.label}` : "智能界面");
      this.renderStatus();
    }

    onFailure(error, stage) {
      this.tickInFlight = false;
      const message = (error && (error.message || error.name)) || "未知错误";
      if (stage === "event") {
        // 事件报错要一直留着：同样的操作再做一次还会报错，这是要修的 bug
        const text = `操作处理出错：${errorText({ name: error && error.name, message })}`;
        if (!this.eventErrors.includes(text)) this.eventErrors = [...this.eventErrors, text].slice(-5);
      } else {
        this.sandboxError = message;
        if (!this.hasTree) this.showFallback();
      }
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

    /** 当前的问题清单（生成中不算：写到一半的源码几乎总有问题）。 */
    problems() {
      if (this.streaming && !this.closed) return [];
      const latest = this.latest || {};
      return collectProblems({
        errors: [
          { message: this.compileError, origin: "compile" },
          { message: this.sandboxError, origin: "sandbox" },
          { message: this.renderError, origin: "render" },
        ],
        eventErrors: this.eventErrors,
        diagnostics: latest.diagnostics,
        sites: latest.sites,
        faults: this.faults,
        unknown: this.unknown,
        lint: this.lint,
      });
    }

    /** <timer> 能不能走：生成结束、在视口里、窗口在前台、没有被同轮修正替换。 */
    isActive() {
      return !this.destroyed && this.closed && !this.streaming && !this.isSuperseded &&
        (this.visible || this.expanded) && !document.hidden && this.el.isConnected;
    }

    tick(fnId, args) {
      if (this.tickInFlight || !this.runner || !this.isActive()) return;
      if (this.runner.tick(fnId, args)) this.tickInFlight = true;
    }

    /** 放大查看：界面铺满聊天区域，Esc 或再点一次还原。图表、地图按新尺寸重新布局。 */
    toggleExpanded(force) {
      const next = typeof force === "boolean" ? force : !this.expanded;
      if (next === this.expanded) return;
      this.expanded = next;
      this.el.classList.toggle("genui-expanded", next);
      this.expandBtn.setAttribute("aria-pressed", next ? "true" : "false");
      this.expandBtn.setAttribute("data-tip", next ? "还原" : "放大查看");
      this.expandBtn.setAttribute("aria-label", next ? "还原" : "放大查看");
      if (next) document.addEventListener("keydown", this.onKeydown, true);
      else document.removeEventListener("keydown", this.onKeydown, true);
      if (!next) this.el.scrollIntoView({ block: "nearest" });
    }

    renderStatus() {
      const problems = this.problems();
      const firstError = problems.find((p) => p.severity === "error");
      let text = "";
      if (firstError) text = problems.length > 1 ? `${firstError.message}（共 ${problems.length} 处问题）` : firstError.message;
      else if (problems.length) text = `界面有 ${problems.length} 处问题，部分内容可能没有按预期显示`;
      this.statusEl.hidden = !text;
      this.statusEl.classList.toggle("genui-status-warning", !firstError);
      if (this.statusTextEl.textContent !== text) this.statusTextEl.textContent = text;
      if (!problems.length) this.problemsOpen = false;
      this.problemsBtn.textContent = this.problemsOpen ? "收起" : "详情";
      this.problemsBtn.setAttribute("aria-expanded", this.problemsOpen ? "true" : "false");
      this.problemsEl.hidden = !this.problemsOpen;
      if (this.problemsOpen) this.renderProblems(problems);
      this.scheduleReport(problems);
    }

    renderProblems(problems) {
      const sig = JSON.stringify(problems.map(problemKey));
      if (this.problemsEl.dataset.sig === sig) return;
      this.problemsEl.dataset.sig = sig;
      this.problemsEl.textContent = "";
      for (const p of problems) {
        const li = document.createElement("li");
        li.className = `genui-problem genui-problem-${p.severity}`;
        if (p.line || p.snippet) {
          const where = document.createElement("span");
          where.className = "genui-problem-where";
          if (p.line) where.append(p.snippet ? `第 ${p.line} 行 ` : `第 ${p.line} 行`);
          if (p.snippet) {
            const code = document.createElement("code");
            code.textContent = p.snippet;
            where.append(code);
          }
          li.append(where);
        }
        li.append(p.message);
        this.problemsEl.append(li);
      }
    }

    toggleProblems() {
      this.problemsOpen = !this.problemsOpen;
      this.renderStatus();
    }

    /** 报给模型的部分：刚生成的界面报全部；旧会话里的界面只报用户这次操作触发的事件报错。 */
    reportable(problems) {
      if (this.isSuperseded) return [];
      return (this.live ? problems : problems.filter((p) => p.origin === "event")).map(plainProblem);
    }

    scheduleReport(problems) {
      if (!this.sessionFile || this.destroyed) return;
      if (JSON.stringify(this.reportable(problems)) === this.reportedSig) {
        clearTimeout(this.reportTimer);
        this.reportTimer = null;
        return;
      }
      clearTimeout(this.reportTimer);
      // 等首轮渲染与随后几次重算稳定下来再报，避免把一闪而过的中间态记下来
      this.reportTimer = setTimeout(() => this.flushReport(), PROBLEM_REPORT_MS);
    }

    /** delivered=true：用户点了「让模型修复」，这些问题随消息直接交给模型，隐藏上下文不再重复。 */
    flushReport(delivered = false) {
      clearTimeout(this.reportTimer);
      this.reportTimer = null;
      if (!this.sessionFile || !ctx?.api?.genuiProblemsReport) return Promise.resolve();
      const problems = this.problems();
      const list = delivered ? problems.map(plainProblem) : this.reportable(problems);
      const sig = JSON.stringify(list);
      if (!delivered && sig === this.reportedSig) return Promise.resolve();
      this.reportedSig = JSON.stringify(this.reportable(problems));
      return ctx.api.genuiProblemsReport({ sessionFile: this.sessionFile, key: this.key, label: this.label, problems: list, delivered })
        .catch(() => {});
    }

    async fixWithModel() {
      const problems = this.problems();
      if (!problems.length || this.fixBtn.disabled) return;
      this.fixBtn.disabled = true;
      try {
        const text = [
          `修复上面的智能界面${this.label ? `「${this.label}」` : ""}，桌面端报告了 ${problems.length} 处问题：`,
          ...problems.map((p) => `- ${formatProblem(p)}`),
          "请修正后重新给出完整的 dil 代码块。",
        ].join("\n");
        this.flushState();
        await this.flushReport(true);
        await (this.local ? this.local.send(text) : sendTextPrompt(text));
      } finally {
        this.fixBtn.disabled = false;
      }
    }

    /** initial / shape 是基线（立即保存，保证先于用户操作落盘）；event 是用户操作，合并后延迟保存。 */
    queueState(state, reason) {
      if (this.local) {
        this.local.values[this.key] = state;
        return;
      }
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
      if (name === "openModule") {
        // 只导航 / 预填（见 module-links.js），不需要额外确认；非 pi:// 地址一律拒绝。
        const url = String(args[0] ?? "");
        if (!window.PiModuleLinks || !PiModuleLinks.parse(url)) {
          ctx.toast("智能界面只能打开 pi:// 模块链接", "warning");
          return;
        }
        await PiModuleLinks.open(url);
        return;
      }
      if (name === "sendMessage") {
        const text = String(args[0] ?? "").trim();
        if (text) {
          this.flushState(); // 先把界面状态落盘，下一轮的隐藏上下文才能带上
          await (this.local ? this.local.send(text) : sendTextPrompt(text));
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
      this.sandboxError = "";
      this.renderError = "";
      this.eventErrors = [];
      this.faults = [];
      this.tickInFlight = false;
      this.startRunner(null);
      this.renderStatus();
    }

    destroy() {
      if (this.destroyed) return;
      this.flushState();
      if (this.reportTimer) this.flushReport();
      this.destroyed = true;
      this.toggleExpanded(false);
      this.visibility?.disconnect();
      clearTimeout(this.compileTimer);
      this.runner?.dispose();
      this.runner = null;
      this.renderer?.destroy();
      this.renderer = null;
      views.delete(this);
      syncSweepTimer();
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
  function renderPart(rec, text, { streaming = false, message = null, partIndex = 0, decorate = null, local = null } = {}) {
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
          const view = new View({
            sessionFile: local ? "" : ctx.state.activeFile || "",
            local,
            key: viewKey(message, partIndex, dilIndex, segment.source),
            live: streaming || isRecent(message),
          });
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

  /** 主聊天重建时保留独立侧栏，侧栏关闭或切换时自行释放。 */
  function reset() {
    for (const view of [...views]) if (!view.local) view.destroy();
  }

  function disposePart(rec) {
    if (rec?.genui) teardown(rec);
  }

  return { init, renderPart, disposePart, reset, hash, validateRun, markAutofix, get viewCount() { return views.size; } };
})();
