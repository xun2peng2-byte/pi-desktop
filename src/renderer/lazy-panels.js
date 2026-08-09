"use strict";

window.LazyPanels = (() => {
  const scripts = new Map();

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

  async function loadSequential(paths) {
    for (const src of paths) await loadScript(src);
  }

  function create(name, paths, label) {
    let context = null;
    let actual = null;
    let loadPromise = null;
    let generation = 0;
    let requestedOpen = false;
    let active = false;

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
              if (!loaded || loaded === proxy) throw new Error(`${label}模块未注册`);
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
        return proxy.load().then(async (loaded) => {
          if (token !== generation || !requestedOpen) return undefined;
          const result = await loaded.openContext(...args);
          if (!active && loaded.clearContext) {
            loaded.clearContext();
            const panelId = name === "GitPanel" ? "git-panel" : name === "DbPanel" ? "db-panel" : "";
            if (panelId) document.getElementById(panelId)?.classList.add("hidden");
          }
          return result;
        });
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
      dismissTransientUi(...args) {
        return actual && actual.dismissTransientUi ? actual.dismissTransientUi(...args) : undefined;
      },
      contextActiveTab(...args) {
        return actual && actual.contextActiveTab ? actual.contextActiveTab(...args) : null;
      },
      focusSearch(...args) {
        return actual && actual.focusSearch ? actual.focusSearch(...args) : false;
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

  return { create, loadScript, loadSequential };
})();

window.GitPanel = LazyPanels.create("GitPanel", [
  "git-panel-views.js",
  "site-publish-ui.js",
  "frontend-pack-ui.js",
  "git-panel-events.js",
  "git-panel-ops.js",
  "git-panel.js",
], "Git 面板");

window.DbPanel = LazyPanels.create("DbPanel", [
  "db-sql.js",
  "db-panel-views.js",
  "db-panel-grid.js",
  "db-panel-console.js",
  "db-panel-ai.js",
  "db-panel-sources.js",
  "db-panel.js",
], "数据库面板");
