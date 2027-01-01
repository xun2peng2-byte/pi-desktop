"use strict";

window.LazyPanels = (() => {
  const scripts = new Map();
  const scriptElements = new Map();
  const styles = new Map();

  function loadScript(src, container = null) {
    const url = new URL(src, document.baseURI).href;
    if (scripts.has(url)) return scripts.get(url);
    let element = null;
    const promise = new Promise((resolve, reject) => {
      element = document.createElement("script");
      element.src = src;
      element.async = false;
      element.dataset.lazyPanelScript = src;
      element.addEventListener("load", resolve, { once: true });
      element.addEventListener("error", () => {
        element.remove?.();
        reject(new Error(`无法加载 ${src}`));
      }, { once: true });
      (container || document.body).appendChild(element);
    }).catch((error) => {
      if (scripts.get(url) === promise) scripts.delete(url);
      if (scriptElements.get(url) === element) scriptElements.delete(url);
      throw error;
    });
    scripts.set(url, promise);
    if (element) scriptElements.set(url, element);
    return promise;
  }

  function loadStyle(href, container = null) {
    const url = new URL(href, document.baseURI).href;
    if (styles.has(url)) return styles.get(url);
    const promise = new Promise((resolve, reject) => {
      const element = document.createElement("link");
      element.rel = "stylesheet";
      element.href = href;
      element.dataset.lazyPanelStyle = href;
      element.addEventListener("load", resolve, { once: true });
      element.addEventListener("error", () => {
        element.remove?.();
        reject(new Error(`无法加载 ${href}`));
      }, { once: true });
      (container || document.head).appendChild(element);
    }).catch((error) => {
      if (styles.get(url) === promise) styles.delete(url);
      throw error;
    });
    styles.set(url, promise);
    return promise;
  }

  /** 并行发起样式与脚本下载：所有动态 script 均带 async=false，浏览器并行拉取并严格按插入顺序执行。
   *  若前置脚本失败，清理本批次排在其后的后续脚本缓存与 DOM，避免依赖缺失时污染缓存导致重试永久失败。 */
  async function loadSequential(paths) {
    const useFragment = typeof document.createDocumentFragment === "function";
    const styleBatch = useFragment ? document.createDocumentFragment() : null;
    const scriptBatch = useFragment ? document.createDocumentFragment() : null;
    const entries = [];
    for (const src of paths) {
      const isStyle = src.endsWith(".css");
      const url = new URL(src, document.baseURI).href;
      const existed = isStyle ? styles.has(url) : scripts.has(url);
      const promise = isStyle ? loadStyle(src, styleBatch) : loadScript(src, scriptBatch);
      entries.push({ isStyle, url, existed, promise });
    }
    if (styleBatch && styleBatch.childNodes.length) document.head.appendChild(styleBatch);
    if (scriptBatch && scriptBatch.childNodes.length) document.body.appendChild(scriptBatch);
    const settled = await Promise.allSettled(entries.map((item) => item.promise));
    let firstError = null;
    let firstFailedScriptIdx = -1;
    for (let i = 0; i < settled.length; i++) {
      if (settled[i].status === "rejected") {
        if (!firstError) firstError = settled[i].reason;
        if (!entries[i].isStyle && firstFailedScriptIdx === -1) firstFailedScriptIdx = i;
      }
    }
    if (firstError) {
      if (firstFailedScriptIdx !== -1) {
        for (let i = firstFailedScriptIdx + 1; i < entries.length; i++) {
          const item = entries[i];
          if (item.isStyle || item.existed) continue;
          if (scripts.get(item.url) === item.promise) {
            scripts.delete(item.url);
            const el = scriptElements.get(item.url);
            if (el) {
              el.remove?.();
              scriptElements.delete(item.url);
            }
          }
        }
      }
      throw firstError;
    }
  }

  function createAction(name, path, label) {
    const proxy = (...args) => loadScript(path).then(() => {
      const action = window[name];
      if (typeof action !== "function" || action === proxy) throw new Error(`${label}模块未注册`);
      return action(...args);
    });
    window[name] = proxy;
    return proxy;
  }

  /** 首屏按钮按需加载模块：拦下首次点击，模块就绪后再把点击原样重放给它的处理器；加载失败恢复监听允许重试。 */
  function bindLazyAction(element, load, label) {
    if (!element) return;
    let inFlight = false;
    const handler = (event) => {
      if (event.__lazyReplay) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (inFlight) return;
      inFlight = true;
      element.removeEventListener("click", handler, true);
      Promise.resolve()
        .then(load)
        .then(() => {
          inFlight = false;
          const replay = new MouseEvent("click", { bubbles: true, cancelable: true });
          replay.__lazyReplay = true;
          element.dispatchEvent(replay);
        })
        .catch((error) => {
          inFlight = false;
          element.addEventListener("click", handler, true);
          toast(`${label}加载失败：${(error && error.message) || error}`, "error");
        });
    };
    element.addEventListener("click", handler, true);
  }

  function create(name, paths, label, loadModule) {
    let context = null;
    let actual = null;
    let loadPromise = null;
    let generation = 0;
    let requestedOpen = false;
    let active = false;
    let lastOpen = Promise.resolve(); // reveal 要等最近一次 openContext 完成后再定位

    const proxy = {
      init(nextContext) {
        context = nextContext;
        if (actual) actual.init(nextContext);
      },
      async load() {
        if (actual) return actual;
        if (!loadPromise) {
          loadPromise = loadSequential(paths)
            .then(async () => {
              const loaded = loadModule ? (await loadModule()).default : window[name];
              if (!loaded || loaded === proxy) {
                console.error(`[LazyPanels] ${label}模块未注册:`, {
                  name,
                  paths,
                  loaded: loaded,
                  isProxy: loaded === proxy,
                });
                throw new Error(`${label}模块未注册`);
              }
              if (context) loaded.init(context);
              actual = loaded;
              if (loadModule) window[name] = loaded;
              return actual;
            })
            .catch((error) => {
              loadPromise = null;
              if (context && context.showErrorToast) context.showErrorToast(`${label}加载失败`, error.message);
              throw error;
            });
        }
        return loadPromise;
      },
      openContext(...args) {
        requestedOpen = true;
        active = true;
        const token = ++generation;
        const opening = proxy.load().then(async (loaded) => {
          if (token !== generation || !requestedOpen) return undefined;
          const result = await loaded.openContext(...args);
          // 加载期间已切走（例如首次打开数据库后立即切回会话）：无论模块是否提供 clearContext 都要重新隐藏。
          if (!active) {
            if (loaded.clearContext) loaded.clearContext();
            const panelId = {
              GitPanel: "git-panel",
              DbPanel: "db-panel",
              SshWorkspace: "ssh-panel",
              TerminalWorkspace: "terminal-workspace-panel",
              EditorPanel: "editor-panel",
              UsagePanel: "usage-panel",
              ArtifactsPanel: "artifacts-panel",
            }[name] || "";
            if (panelId) document.getElementById(panelId)?.classList.add("hidden");
          }
          return result;
        });
        lastOpen = opening.catch(() => {});
        return opening;
      },
      /** 会话里的 pi:// 链接：面板打开后定位到具体对象（表、提交、文件差异）。 */
      async reveal(...args) {
        const loaded = await proxy.load();
        await lastOpen;
        if (!active || typeof loaded.reveal !== "function") return false;
        return loaded.reveal(...args);
      },
      clearContext(...args) {
        active = false;
        return actual && actual.clearContext ? actual.clearContext(...args) : undefined;
      },
      closeContext(...args) {
        requestedOpen = false;
        active = false;
        generation += 1;
        return actual && actual.closeContext ? actual.closeContext(...args) : undefined;
      },
      onProjectChanged(...args) {
        return actual && actual.onProjectChanged ? actual.onProjectChanged(...args) : undefined;
      },
      onUsageUpdated(...args) {
        return actual && actual.onUsageUpdated ? actual.onUsageUpdated(...args) : undefined;
      },
      dismissTransientUi(...args) {
        return actual && actual.dismissTransientUi ? actual.dismissTransientUi(...args) : undefined;
      },
      contextActiveTab(...args) {
        return actual && actual.contextActiveTab ? actual.contextActiveTab(...args) : null;
      },
      focusSearch(...args) {
        return actual && actual.focusSearch ? actual.focusSearch(...args) : false;
      },
      // 模块未加载（如启动恢复后从未激活的数据库标签）时不可能有未提交事务，可直接关闭。
      hasPendingTransactions(...args) {
        return actual && actual.hasPendingTransactions ? actual.hasPendingTransactions(...args) : false;
      },
      finishContext(...args) {
        return actual && actual.finishContext ? actual.finishContext(...args) : Promise.resolve(true);
      },
      isOpen() {
        return actual && actual.isOpen ? actual.isOpen() : requestedOpen;
      },
      hasToken(token) {
        return actual && typeof actual.hasToken === "function" ? actual.hasToken(token) : false;
      },
      close(...args) {
        requestedOpen = false;
        active = false;
        generation += 1;
        return actual && actual.close ? actual.close(...args) : undefined;
      },
      open(...args) {
        return proxy.openContext(...args);
      },
    };
    return proxy;
  }

  return { create, createAction, bindLazyAction, loadScript, loadStyle, loadSequential };
})();

window.GitPanel = LazyPanels.create("GitPanel", [
  "styles-git.css",
  "git-model.js",
  "git-diff-view.js",
  "git-panel-views.js",
  "site-publish-ui.js",
  "frontend-pack-ui.js",
  "git-panel-events.js",
  "git-conflicts.js",
  "git-panel-ops.js",
  "git-project-picker.js",
  "git-panel.js",
], "Git 面板");

window.DbPanel = LazyPanels.create("DbPanel", [
  "styles-db.css",
  "db-sql.js",
  "db-panel-views.js",
  "db-grid-model.js", "db-panel-grid.js",
  "db-panel-console.js",
  "db-panel-ai.js",
  "db-panel-sources.js",
  "db-ddl.js",
  "db-panel.js",
], "数据库面板");

window.UsagePanel = LazyPanels.create("UsagePanel", ["styles-usage.css", "usage-panel.js"], "用量看板");
window.SshWorkspace = LazyPanels.create("SshWorkspace", ["styles-ssh.css", "styles-ssh-workspace.css", "styles-ssh-monitor.css", "terminal-unicode.js", "terminal-xterm.js", "terminal-clipboard.js", "ssh-monitor.js", "ssh-suggest.js", "ssh-workspace.js"], "SSH 工作区");
window.TerminalWorkspace = LazyPanels.create("TerminalWorkspace", ["styles-file-preview.css", "styles-terminal.css", "styles-terminal-workspace.css", "styles-terminal-swarm.css", "terminal-unicode.js", "terminal-xterm.js", "terminal-clipboard.js", "terminal-prompt.js", "terminal-suggest.js", "terminal-agent-activity.js", "terminal-blocks.js", "editor-document.js", "terminal-file-preview.js", "terminal-swarm-model.js", "terminal-swarm.js"], "终端模式", () => import("./terminal-workspace.js"));
window.EditorPanel = LazyPanels.create("EditorPanel", ["styles-file-preview.css", "styles-editor.css", "editor-document.js", "editor-panel.js"], "编辑器");
window.ArtifactsPanel = LazyPanels.create("ArtifactsPanel", ["styles-artifact-viewer.css", "styles-artifacts.css", "artifact-viewer.js", "artifacts-panel.js"], "Artifacts");
window.openProviderManager = LazyPanels.createAction("openProviderManager", "provider-manager.js", "供应商管理");
window.openExtensionManager = LazyPanels.createAction("openExtensionManager", "extension-manager.js", "扩展管理");
window.openSessionManager = LazyPanels.createAction("openSessionManager", "session-manager.js", "会话管理");
els.btnProviderManager.addEventListener("click", window.openProviderManager);
els.btnExtensions.addEventListener("click", window.openExtensionManager);
LazyPanels.bindLazyAction(els.btnSessionManager, () => LazyPanels.loadScript("session-manager.js"), "会话管理");

// ---------------------------------------------------------------------------
// 非首屏聊天增强与侧栏/浮层按需代理：
// GenUI（~205 KB）、FilePreviewDock（~53 KB）、SubagentPanel（~43 KB）、
// PiChatWidgets（~27 KB）、ChatFind、ImagePreview 仅在真正触发时再加载。
// ---------------------------------------------------------------------------
const GENUI_PATHS = [
  "styles-genui.css",
  "genui-problems.js",
  "genui-renderer.js",
  "genui-charts.js",
  "genui-widgets.js",
  "genui-sandbox.js",
  "genui.js",
];
const FILE_PREVIEW_PATHS = ["styles-file-preview.css", "editor-document.js", "file-preview-dock.js"];
const SUBAGENT_PATHS = ["styles-subagent.css", "subagent-panel.js"];
const ARTIFACT_VIEWER_PATHS = ["styles-artifact-viewer.css", "artifact-viewer.js"];

window.ensureArtifactViewer = (() => {
  let ready = null;
  return () => {
    if (window.ArtifactViewer) return Promise.resolve(window.ArtifactViewer);
    if (!ready) {
      ready = LazyPanels.loadSequential(ARTIFACT_VIEWER_PATHS)
        .then(() => {
          if (!window.ArtifactViewer) throw new Error("Artifact 视图模块未注册");
          return window.ArtifactViewer;
        })
        .catch((error) => {
          ready = null;
          throw error;
        });
    }
    return ready;
  };
})();

window.GenUI = (() => {
  let context = null;
  let actual = null;
  let loading = null;
  let eventsBound = false;
  const pendingAutofix = [];
  const pendingParts = new Map();

  function load() {
    if (actual) return Promise.resolve(actual);
    if (!loading) {
      loading = LazyPanels.loadSequential(GENUI_PATHS)
        .then(() => {
          const loaded = window.GenUI;
          if (!loaded || loaded === proxy) throw new Error("智能界面模块未注册");
          actual = loaded;
          if (context) actual.init(context, { bindEvents: false });
          if (pendingAutofix.length) {
            actual.markAutofix(pendingAutofix.splice(0));
          }
          return actual;
        })
        .catch((error) => {
          loading = null;
          throw error;
        });
    }
    return loading;
  }

  const proxy = {
    init(nextContext) {
      context = nextContext;
      if (actual) {
        actual.init(nextContext, { bindEvents: false });
        return;
      }
      if (eventsBound || !context || !context.api) return;
      eventsBound = true;
      context.api.onGenuiValidate?.((request) => {
        load()
          .then((loaded) => loaded.validateRun(request))
          .then(
            (result) => context.api.genuiValidateResult({ id: request.id, result }),
            (error) => context.api.genuiValidateResult({ id: request.id, result: { error: { name: "SandboxError", message: String((error && error.message) || error) } } }),
          );
      });
      context.api.onGenuiAutofix?.((payload) => proxy.markAutofix(payload && payload.hashes));
    },
    renderPart(rec, text, options = {}) {
      if (!window.GenuiSegments || !GenuiSegments.hasBlocks(text)) return false;
      if (actual) return actual.renderPart(rec, text, options);
      pendingParts.set(rec, { text, options });
      if (rec && rec.el && !rec.__genuiLoading) {
        rec.__genuiLoading = true;
        if (window.Markdown && typeof window.Markdown.resetStream === "function") window.Markdown.resetStream(rec.el);
        rec.el.innerHTML = '<div class="genui-placeholder"><span class="spinner"></span><span>正在加载智能界面…</span></div>';
      }
      load().then((loaded) => {
        const latest = pendingParts.get(rec);
        pendingParts.delete(rec);
        if (rec) rec.__genuiLoading = false;
        if (latest && rec && rec.el && rec.el.isConnected) {
          loaded.renderPart(rec, latest.text, latest.options);
        }
      }).catch((error) => {
        const latest = pendingParts.get(rec);
        pendingParts.delete(rec);
        if (rec) rec.__genuiLoading = false;
        if (latest && rec && rec.el && rec.el.isConnected && window.Markdown && typeof window.Markdown.renderInto === "function") {
          window.Markdown.resetStream?.(rec.el);
          window.Markdown.renderInto(rec.el, latest.text, {
            streaming: !!(latest.options && latest.options.streaming),
            decorate: latest.options && latest.options.decorate,
          });
        }
        if (context && context.showErrorToast) context.showErrorToast("智能界面加载失败", (error && error.message) || String(error));
      });
      return true;
    },
    markAutofix(hashes) {
      if (actual) return actual.markAutofix(hashes);
      if (Array.isArray(hashes)) pendingAutofix.push(...hashes);
    },
    disposePart(rec) {
      pendingParts.delete(rec);
      actual?.disposePart(rec);
    },
    reset() {
      for (const [rec, part] of pendingParts) if (!part.options.local) pendingParts.delete(rec);
      if (actual) actual.reset();
    },
    get viewCount() {
      return actual ? actual.viewCount : 0;
    },
  };
  return proxy;
})();

window.ensureGenuiRenderer = async () => {
  if (!window.GenuiCharts) await LazyPanels.loadSequential(GENUI_PATHS.slice(0, GENUI_PATHS.indexOf("genui-charts.js") + 1));
  return window.GenuiRenderer;
};

window.PiChatWidgets = (() => {
  const WIDGET_FENCE_RE = /(?:^|\n)[ \t]{0,3}```widget[ \t]*\r?\n/i;
  let actual = null;
  let loading = null;
  const pendingParts = new Map();

  function load() {
    if (actual) return Promise.resolve(actual);
    if (!loading) {
      loading = LazyPanels.loadScript("chat-widgets.js")
        .then(() => {
          const loaded = window.PiChatWidgets;
          if (!loaded || loaded === proxy) throw new Error("交互组件模块未注册");
          actual = loaded;
          return actual;
        })
        .catch((error) => {
          loading = null;
          throw error;
        });
    }
    return loading;
  }

  const proxy = {
    hasWidgetBlocks(text) {
      return typeof text === "string" && WIDGET_FENCE_RE.test(text);
    },
    renderPart(rec, text, options = {}) {
      if (!proxy.hasWidgetBlocks(text)) return false;
      if (actual) return actual.renderPart(rec, text, options);
      pendingParts.set(rec, { text, options });
      if (rec && rec.el && !rec.__widgetLoading) {
        rec.__widgetLoading = true;
        if (window.Markdown && typeof window.Markdown.resetStream === "function") window.Markdown.resetStream(rec.el);
        rec.el.innerHTML = '<div class="genui-placeholder"><span class="spinner"></span><span>正在加载交互组件…</span></div>';
      }
      load().then((loaded) => {
        const latest = pendingParts.get(rec);
        pendingParts.delete(rec);
        if (rec) rec.__widgetLoading = false;
        if (latest && rec && rec.el && rec.el.isConnected) {
          loaded.renderPart(rec, latest.text, latest.options);
        }
      }).catch(() => {
        const latest = pendingParts.get(rec);
        pendingParts.delete(rec);
        if (rec) rec.__widgetLoading = false;
        if (latest && rec && rec.el && rec.el.isConnected && window.Markdown && typeof window.Markdown.renderInto === "function") {
          window.Markdown.resetStream?.(rec.el);
          window.Markdown.renderInto(rec.el, latest.text, {
            streaming: !!(latest.options && latest.options.streaming),
            decorate: latest.options && latest.options.decorate,
          });
        }
      });
      return true;
    },
    renderWidgetPayload(payload, options = {}) {
      if (actual) return actual.renderWidgetPayload(payload, options);
      const placeholder = document.createElement("div");
      placeholder.className = "genui-placeholder";
      placeholder.innerHTML = '<span class="spinner"></span><span>正在加载交互组件…</span>';
      load().then((loaded) => {
        if (!placeholder.isConnected) return;
        const rendered = loaded.renderWidgetPayload(payload, options);
        if (rendered) placeholder.replaceWith(rendered);
      }).catch(() => {
        if (!placeholder.isConnected) return;
        placeholder.className = "chat-widget chat-widget-fallback";
        placeholder.textContent = "交互组件加载失败，请重试";
      });
      return placeholder;
    },
  };
  return proxy;
})();

window.SubagentPanel = (() => {
  let actual = null;
  let loading = null;
  let openSeq = 0;
  let activeOpenId = null;
  const pendingBlocks = new Map();

  const tabId = (toolCallId) => `subagent:${toolCallId}`;
  const textOf = (value) => {
    if (!value) return "";
    if (typeof value === "string") return value;
    if (!Array.isArray(value.content)) return "";
    return value.content.filter((part) => part && part.type === "text").map((part) => part.text || "").join("\n");
  };
  const short = (value, max = 36) => {
    const clean = String(value || "").replace(/\s+/g, " ").trim();
    return clean.length > max ? clean.slice(0, max - 1) + "…" : clean;
  };
  function titleFromArgs(args) {
    if (Array.isArray(args && args.tasks) && args.tasks.length) {
      const agents = [...new Set(args.tasks.map((item) => item && item.agent).filter(Boolean))];
      return `并行 · ${short(agents.join(" + "), 24) || args.tasks.length + " 个代理"}`;
    }
    if (Array.isArray(args && args.chain) && args.chain.length) {
      const agents = [...new Set(args.chain.map((item) => item && item.agent).filter(Boolean))];
      return `代理链 · ${short(agents.join(" + "), 24) || args.chain.length + " 个代理"}`;
    }
    const agent = short(args && args.agent, 18) || "子代理";
    const task = short(args && args.task, 18);
    return task ? `${agent} · ${task}` : agent;
  }

  function load() {
    if (actual) return Promise.resolve(actual);
    if (!loading) {
      loading = LazyPanels.loadSequential(SUBAGENT_PATHS)
        .then(() => {
          const loaded = window.SubagentPanel;
          if (!loaded || loaded === proxy) throw new Error("子代理面板模块未注册");
          actual = loaded;
          for (const { file, block } of pendingBlocks.values()) actual.registerBlock(file, block);
          pendingBlocks.clear();
          return actual;
        })
        .catch((error) => {
          loading = null;
          throw error;
        });
    }
    return loading;
  }

  const proxy = {
    tabId,
    titleFromArgs,
    isRunning(id) {
      if (actual) return actual.isRunning(id);
      const pending = pendingBlocks.get(id);
      return !!(pending && pending.block && (pending.block.status === "running" || pending.block.status === "waiting"));
    },
    registerBlock(file, block) {
      if (actual) return actual.registerBlock(file, block);
      if (block && block.toolCallId) {
        const key = tabId(block.toolCallId);
        const prev = pendingBlocks.get(key);
        const merged = {
          ...(prev ? prev.block : {}),
          ...block,
          args: block.args && Object.keys(block.args).length ? block.args : (prev && prev.block && prev.block.args) || {},
          details: block.details || (prev && prev.block && prev.block.details) || null,
          startedAt: block.startedAt || (prev && prev.block && prev.block.startedAt) || null,
        };
        pendingBlocks.delete(key);
        pendingBlocks.set(key, { file: file || (prev && prev.file) || null, block: merged });
        if (pendingBlocks.size > 64) pendingBlocks.delete(pendingBlocks.keys().next().value);
      }
    },
    updateFromEvent(file, event) {
      if (actual) return actual.updateFromEvent(file, event);
      if (!event || !event.toolCallId) return false;
      const key = tabId(event.toolCallId);
      const entry = pendingBlocks.get(key);
      if (!entry || !entry.block) return false;
      const block = entry.block;
      const previousStatus = block.status;
      if (file) entry.file = file;
      if (event.type === "tool_execution_start") {
        if (event.toolName !== "subagent") return false;
        block.args = event.args || block.args || {};
        block.status = "running";
        block.startedAt = block.startedAt || Date.now();
        block.duration = null;
      } else if (event.type === "tool_execution_update") {
        const partial = event.partialResult || {};
        block.status = "running";
        block.output = textOf(partial);
        if (partial.details) block.details = partial.details;
      } else if (event.type === "tool_execution_end") {
        const result = event.result || {};
        block.status = event.isError ? "error" : "done";
        block.output = textOf(result);
        if (result.details) block.details = result.details;
        if (block.startedAt) block.duration = (Date.now() - block.startedAt) / 1000;
      } else {
        return false;
      }
      if (previousStatus !== block.status && window.WorkspaceTabs) window.WorkspaceTabs.render();
      return true;
    },
    updateFromWorkerEvent(payload) {
      return actual ? actual.updateFromWorkerEvent(payload) : false;
    },
    openWorker(workerId, initialWorker) {
      if (actual) return actual.openWorker(workerId, initialWorker);
      const seq = ++openSeq;
      activeOpenId = tabId(`worker:${workerId}`);
      return load().then((loaded) => {
        if (seq !== openSeq) return undefined;
        return loaded.openWorker(workerId, initialWorker);
      }).catch((error) => toast(`子代理面板加载失败：${(error && error.message) || error}`, "error"));
    },
    openContext(tab) {
      if (actual) return actual.openContext(tab);
      const seq = ++openSeq;
      const targetId = tab && tab.id;
      activeOpenId = targetId || null;
      return load().then((loaded) => {
        if (seq !== openSeq || activeOpenId !== targetId) return undefined;
        return loaded.openContext(tab);
      }).catch((error) => toast(`子代理面板加载失败：${(error && error.message) || error}`, "error"));
    },
    clearContext() {
      openSeq += 1;
      activeOpenId = null;
      if (actual && actual.clearContext) return actual.clearContext();
    },
    closeContext(id) {
      pendingBlocks.delete(id);
      if (activeOpenId === id) {
        activeOpenId = null;
        openSeq += 1;
      }
      if (actual) return actual.closeContext(id);
    },
  };
  return proxy;
})();

window.FilePreviewDock = (() => {
  let context = null;
  let actual = null;
  let loading = null;
  let pendingSession = undefined;
  let fpClickHandler = null;

  function load() {
    if (actual) return Promise.resolve(actual);
    if (!loading) {
      loading = LazyPanels.loadSequential(FILE_PREVIEW_PATHS)
        .then(() => {
          const loaded = window.FilePreviewDock;
          if (!loaded || loaded === proxy) throw new Error("文件预览模块未注册");
          if (fpClickHandler) {
            document.removeEventListener("click", fpClickHandler);
            fpClickHandler = null;
          }
          actual = loaded;
          if (context) actual.init(context);
          if (pendingSession !== undefined) actual.syncSession(pendingSession);
          return actual;
        })
        .catch((error) => {
          loading = null;
          throw error;
        });
    }
    return loading;
  }

  const proxy = {
    init(nextContext) {
      context = nextContext;
      if (actual) return actual.init(nextContext);
      if (!fpClickHandler && typeof document.addEventListener === "function") {
        fpClickHandler = (event) => {
          const trigger = event.target && event.target.closest && event.target.closest("[data-fp-open]");
          if (!trigger) return;
          event.preventDefault();
          event.stopPropagation();
          const target = {
            path: trigger.dataset.fpOpen,
            cwd: trigger.dataset.fpCwd || state.cwd || "",
            source: trigger.hasAttribute("data-fp-source"),
          };
          proxy.open(target)
            .then((opened) => {
              if (opened === false && context && context.api) context.api.openPath(target.path, target.cwd, "");
            })
            .catch((error) => {
              toast(`文件预览加载失败：${(error && error.message) || error}`, "error");
            });
        };
        document.addEventListener("click", fpClickHandler);
      }
      proxy.syncSidebar();
    },
    syncSession(file) {
      pendingSession = file;
      if (actual) return actual.syncSession(file);
    },
    syncSidebar() {
      if (actual) return actual.syncSidebar();
      if (typeof state !== "undefined" && state.inspectorOpen && (state.inspectorTab === "tree" || state.inspectorTab === "preview")) {
        load().then((loaded) => loaded.syncSidebar()).catch(() => {});
      }
    },
    open(options) {
      if (actual) return actual.open(options);
      return load().then((loaded) => loaded.open(options));
    },
    close() {
      if (actual) return actual.close();
    },
    isOpen() {
      return actual ? actual.isOpen() : false;
    },
    hasTabs() {
      return actual ? actual.hasTabs() : false;
    },
    hasToken(token) {
      return actual ? actual.hasToken(token) : false;
    },
  };
  return proxy;
})();

window.ChatFind = (() => {
  let loading = null;
  function load() {
    if (!loading) {
      loading = LazyPanels.loadScript("chat-find.js")
        .then(() => {
          const loaded = window.ChatFind;
          if (!loaded || loaded === proxy) throw new Error("会话查找模块未注册");
          return loaded;
        })
        .catch((error) => {
          loading = null;
          throw error;
        });
    }
    return loading;
  }
  const proxy = {
    open(options) {
      return load().then((loaded) => loaded && loaded.open && loaded.open(options))
        .catch((error) => toast(`会话查找加载失败：${(error && error.message) || error}`, "error"));
    },
    close() {},
    isOpen() { return false; },
  };
  return proxy;
})();

// 大图灯箱预览：首次点击任意带 [data-image-preview] 的元素时再加载 image-preview.js 并重放点击。
{
  const onImagePreviewClick = (event) => {
    if (event.__lazyReplay) return;
    const trigger = event.target && event.target.closest && event.target.closest("[data-image-preview]");
    if (!trigger) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    document.removeEventListener("click", onImagePreviewClick, true);
    LazyPanels.loadScript("image-preview.js")
      .then(() => {
        const replay = new MouseEvent("click", { bubbles: true, cancelable: true });
        replay.__lazyReplay = true;
        trigger.dispatchEvent(replay);
      })
      .catch((error) => {
        if (typeof document.addEventListener === "function") {
          document.addEventListener("click", onImagePreviewClick, true);
        }
        toast(`图片预览加载失败：${(error && error.message) || error}`, "error");
      });
  };
  if (typeof document.addEventListener === "function") {
    document.addEventListener("click", onImagePreviewClick, true);
  }
}

// ---------------------------------------------------------------------------
// 非首屏面板：首次打开时才加载脚本与样式，启动时少解析 66 KB JS + 17 KB CSS。
// 这些模块在加载时就绑好各自的按钮/弹层监听，所以拦下首次点击、加载完再重放。
// ---------------------------------------------------------------------------
const SSH_PANEL_PATHS = ["styles-ssh.css", "ssh-suggest.js", "ssh-manager.js"];
const REMOTE_CONTROL_PATHS = ["styles-remote-control.css", "remote-hosts.js", "remote-control.js"];
const TERMINAL_PANEL_PATHS = ["styles-terminal.css", "terminal-unicode.js", "terminal-xterm.js", "terminal-clipboard.js", "terminal-prompt.js", "terminal-suggest.js", "terminal-panel.js"];

let terminalPanelReady = null;
function prepareTerminalPanel() {
  if (!terminalPanelReady) {
    terminalPanelReady = LazyPanels.loadSequential(TERMINAL_PANEL_PATHS)
      .then(() => {
        window.TerminalPanel.init(panelContext);
        return window.TerminalPanel;
      })
      .catch((error) => {
        terminalPanelReady = null;
        throw error;
      });
  }
  return terminalPanelReady;
}

LazyPanels.bindLazyAction(els.btnSsh, () => LazyPanels.loadSequential(SSH_PANEL_PATHS), "SSH 连接");

// SSH 工作区：从 SSH 连接列表的「终端 / 文件」按钮进入并直接打开该连接。
window.openSshWorkspace = (connectionId) => WorkspaceTabs.openSsh(connectionId);
window.openTerminalWorkspace = (options) => WorkspaceTabs.openTerminal(options);

// SSH 认证提示可能由 AI 命令触发（SSH 面板尚未打开过）：收到提示时再加载面板模块代为弹窗。
// （单测沙箱里没有 preload API，按缺省跳过。）
const sshEvents = typeof api !== "undefined" && api && typeof api.onSshPrompt === "function" ? api : null;
function loadAndShowSshPrompt(request) {
  LazyPanels.loadSequential(SSH_PANEL_PATHS)
    .then(() => window.SshPrompts && window.SshPrompts.show(request))
    .catch(() => sshEvents.sshPromptRespond(request.id, null));
}
if (sshEvents) {
  sshEvents.onSshPrompt(loadAndShowSshPrompt);
  sshEvents.onSshPromptDone((payload) => window.SshPrompts && window.SshPrompts.dismiss(payload && payload.id));
  sshEvents.sshPendingPrompts().then((result) => {
    for (const request of (result && result.prompts) || []) loadAndShowSshPrompt(request);
  }).catch(() => {});
}
// 后台调用首次连接新主机时自动信任，只做无打扰提示；密钥变更则提示去 SSH 面板确认一次。
sshEvents?.onSshHostKeyNotice((notice) => {
  if (!notice) return;
  const where = `${notice.connectionName || notice.host}（${notice.host}${Number(notice.port) === 22 ? "" : `:${notice.port}`}）`;
  if (notice.status === "changed") {
    showErrorToast(`SSH 主机密钥已变更：${where}`, `新指纹 ${notice.keyType} ${notice.fingerprint}。为防止中间人攻击，后台连接已拒绝。确认是服务器重装等正常变更后，在 SSH 连接里点「测试连接」确认一次即可。`);
  } else {
    toast(`已记录 SSH 主机指纹：${where} ${notice.keyType} ${notice.fingerprint}`, "info", 4200);
  }
});
LazyPanels.bindLazyAction(els.btnSshRef, () => LazyPanels.loadSequential(SSH_PANEL_PATHS), "SSH 连接");
LazyPanels.bindLazyAction(els.btnRemoteControl, () => LazyPanels.loadSequential(REMOTE_CONTROL_PATHS), "远程控制");

// 常规设置（含记忆页）与命令面板：首次打开时才加载。两者都在加载时绑好自己的按钮/快捷键，
// 所以按钮拦下首次点击后重放，快捷键在模块就绪前由这里代为打开。
const GENERAL_SETTINGS_PATHS = [
  "styles-general-settings.css", "memory-settings.js", "external-mcp-settings.js",
  "styles-sync-settings.css", "sync-settings-view.js", "sync-settings.js", "general-settings.js",
];
function appendToChatDraft(text) {
  WorkspaceTabs.activateCurrentSession();
  const input = els.input;
  const end = input.value.length;
  input.setRangeText((end ? "\n" : "") + text, end, end, "end");
  input.dispatchEvent(new Event("input", { bubbles: true }));
  input.focus();
}

async function openGitHistory({ root = state.cwd, file, refresh } = {}) {
  const mod = await import("./workbench/git.mjs");
  return mod.open({ api, root, file, refresh, explain: async (hash, patch) => {
    document.querySelector("dialog.wb-dialog[open]")?.close();
    WorkspaceTabs.activateCurrentSession();
    window.SideChat.open(patch.slice(0, 12000), "解释提交 " + hash + " 的目的、行为变化与风险。" +
      (patch.length > 12000 ? "差异已截断，仅根据可见部分回答。" : ""), true, true);
  } });
}

const COMMAND_PALETTE_PATHS = ["command-palette.js"];
const FEEDBACK_PANEL_PATHS = ["styles-feedback.css", "feedback-dialog.js"];

/** 从命令面板直达指定设置页，未指定时恢复上次页签。 */
function openGeneralSettings(page) {
  return LazyPanels.loadSequential(GENERAL_SETTINGS_PATHS)
    .then(() => GeneralSettings.open(page))
    .catch((error) => toast(`常规设置加载失败：${(error && error.message) || error}`, "error"));
}

window.openFeedbackDialog = function openFeedbackDialog(options) {
  return LazyPanels.loadSequential(FEEDBACK_PANEL_PATHS)
    .then(() => window.FeedbackDialog.open(options))
    .catch((error) => toast(`反馈窗口加载失败：${(error && error.message) || error}`, "error"));
};

if (els.btnFeedback) els.btnFeedback.addEventListener("click", () => window.openFeedbackDialog());
LazyPanels.bindLazyAction(els.btnGeneralSettings, () => LazyPanels.loadSequential(GENERAL_SETTINGS_PATHS), "常规设置");
LazyPanels.bindLazyAction(els.btnCommandPalette, () => LazyPanels.loadSequential(COMMAND_PALETTE_PATHS), "命令面板");

Shortcuts.register({
  keys: "Ctrl+K",
  group: "会话与导航",
  desc: "命令面板（搜索命令、项目与会话）",
  when: (event) => !(event.target.closest && event.target.closest(".xterm")), // 终端内保留 ⌘K / Ctrl+K 给 shell
  run: () => {
    if (typeof CommandPalette !== "undefined") {
      if (CommandPalette.isOpen()) CommandPalette.close();
      else if (!Shortcuts.dialogOpen()) CommandPalette.open();
      return;
    }
    if (Shortcuts.dialogOpen()) return;
    LazyPanels.loadSequential(COMMAND_PALETTE_PATHS)
      .then(() => { if (!CommandPalette.isOpen()) CommandPalette.open(); })
      .catch((error) => toast(`命令面板加载失败：${(error && error.message) || error}`, "error"));
  },
});

function toggleTerminalPanel() {
  if (window.TerminalPanel) {
    window.TerminalPanel.toggle();
    return;
  }
  prepareTerminalPanel()
    .then(() => window.TerminalPanel.show())
    .catch((error) => toast(`终端加载失败：${(error && error.message) || error}`, "error"));
}

Shortcuts.register({
  keys: "Ctrl+`",
  group: "会话与导航",
  desc: "快捷终端抽屉",
  run: toggleTerminalPanel,
});

Shortcuts.register({
  keys: "Ctrl+Shift+`",
  group: "会话与导航",
  desc: "终端模式（Warp 风格）",
  run: () => WorkspaceTabs.togglePanel("terminal"),
});
