"use strict";

window.LazyPanels = (() => {
  const scripts = new Map();
  const styles = new Map();

  function loadScript(src) {
    const url = new URL(src, document.baseURI).href;
    if (scripts.has(url)) return scripts.get(url);
    const promise = new Promise((resolve, reject) => {
      const element = document.createElement("script");
      element.src = src;
      element.async = false;
      element.dataset.lazyPanelScript = src;
      element.addEventListener("load", resolve, { once: true });
      element.addEventListener("error", () => reject(new Error(`无法加载 ${src}`)), { once: true });
      document.body.appendChild(element);
    }).catch((error) => {
      scripts.delete(url);
      throw error;
    });
    scripts.set(url, promise);
    return promise;
  }

  function loadStyle(href) {
    const url = new URL(href, document.baseURI).href;
    if (styles.has(url)) return styles.get(url);
    const promise = new Promise((resolve, reject) => {
      const element = document.createElement("link");
      element.rel = "stylesheet";
      element.href = href;
      element.dataset.lazyPanelStyle = href;
      element.addEventListener("load", resolve, { once: true });
      element.addEventListener("error", () => reject(new Error(`无法加载 ${href}`)), { once: true });
      document.head.appendChild(element);
    }).catch((error) => {
      styles.delete(url);
      throw error;
    });
    styles.set(url, promise);
    return promise;
  }

  async function loadSequential(paths) {
    for (const src of paths) {
      await (src.endsWith(".css") ? loadStyle(src) : loadScript(src));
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

  /** 首屏按钮按需加载模块：拦下首次点击，模块就绪后再把点击原样重放给它的处理器。 */
  function bindLazyAction(element, load, label) {
    if (!element) return;
    const handler = (event) => {
      if (event.__lazyReplay) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      element.removeEventListener("click", handler, true);
      Promise.resolve()
        .then(load)
        .then(() => {
          const replay = new MouseEvent("click", { bubbles: true, cancelable: true });
          replay.__lazyReplay = true;
          element.dispatchEvent(replay);
        })
        .catch((error) => {
          toast(`${label}加载失败：${(error && error.message) || error}`, "error");
        });
    };
    element.addEventListener("click", handler, true);
  }

  function create(name, paths, label) {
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
            .then(() => {
              const loaded = window[name];
              if (!loaded || loaded === proxy) {
                console.error(`[LazyPanels] ${label}模块未注册:`, {
                  name,
                  paths,
                  loaded: loaded,
                  isProxy: loaded === proxy,
                });
                throw new Error(`${label}模块未注册`);
              }
              actual = loaded;
              if (context) actual.init(context);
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
            const panelId = { GitPanel: "git-panel", DbPanel: "db-panel", SshWorkspace: "ssh-panel", TerminalWorkspace: "terminal-workspace-panel" }[name] || "";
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
  "git-clone-dialog.js",
  "git-project-picker.js",
  "git-panel.js",
], "Git 面板");

window.DbPanel = LazyPanels.create("DbPanel", [
  "styles-db.css",
  "db-sql.js",
  "db-panel-views.js",
  "db-panel-grid.js",
  "db-panel-console.js",
  "db-panel-ai.js",
  "db-panel-sources.js",
  "db-ddl.js",
  "db-import.js",
  "db-panel-design.js",
  "db-panel-objects.js",
  "db-panel-er.js",
  "db-panel-compare.js",
  "db-panel-jump.js",
  "db-panel.js",
], "数据库面板");

window.UsagePanel = LazyPanels.create("UsagePanel", ["styles-usage.css", "usage-panel.js"], "用量看板");
window.SshWorkspace = LazyPanels.create("SshWorkspace", ["styles-ssh.css", "styles-ssh-workspace.css", "styles-ssh-monitor.css", "terminal-unicode.js", "terminal-xterm.js", "terminal-clipboard.js", "ssh-monitor.js", "ssh-suggest.js", "ssh-workspace.js"], "SSH 工作区");
window.TerminalWorkspace = LazyPanels.create("TerminalWorkspace", ["styles-terminal-workspace.css", "terminal-unicode.js", "terminal-xterm.js", "terminal-clipboard.js", "terminal-blocks.js", "terminal-file-preview.js", "terminal-workspace.js"], "终端模式");
window.ArtifactsPanel = LazyPanels.create("ArtifactsPanel", ["styles-artifacts.css", "artifacts-panel.js"], "Artifacts");
window.openProviderManager = LazyPanels.createAction("openProviderManager", "provider-manager.js", "供应商管理");
window.openExtensionManager = LazyPanels.createAction("openExtensionManager", "extension-manager.js", "扩展管理");
els.btnProviderManager.addEventListener("click", window.openProviderManager);
els.btnExtensions.addEventListener("click", window.openExtensionManager);

// ---------------------------------------------------------------------------
// 非首屏面板：首次打开时才加载脚本与样式，启动时少解析 66 KB JS + 17 KB CSS。
// 这些模块在加载时就绑好各自的按钮/弹层监听，所以拦下首次点击、加载完再重放。
// ---------------------------------------------------------------------------
const SSH_PANEL_PATHS = ["styles-ssh.css", "ssh-suggest.js", "ssh-manager.js"];
const REMOTE_CONTROL_PATHS = ["styles-remote-control.css", "remote-control.js"];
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
function showSshPrompt(request) {
  LazyPanels.loadSequential(SSH_PANEL_PATHS)
    .then(() => window.SshPrompts && window.SshPrompts.show(request))
    .catch(() => sshEvents.sshPromptRespond(request.id, null));
}
if (sshEvents) {
  sshEvents.onSshPrompt(showSshPrompt);
  sshEvents.onSshPromptDone((payload) => window.SshPrompts && window.SshPrompts.dismiss(payload && payload.id));
  sshEvents.sshPendingPrompts().then((result) => {
    for (const request of (result && result.prompts) || []) showSshPrompt(request);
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
const GENERAL_SETTINGS_PATHS = ["styles-general-settings.css", "memory-settings.js", "external-mcp-settings.js", "general-settings.js"];
const COMMAND_PALETTE_PATHS = ["command-palette.js"];
const FEEDBACK_PANEL_PATHS = ["styles-feedback.css", "feedback-dialog.js"];

function openGeneralSettings() {
  return LazyPanels.loadSequential(GENERAL_SETTINGS_PATHS)
    .then(() => GeneralSettings.open())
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
