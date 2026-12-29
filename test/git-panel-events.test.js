"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadEvents(ops = {}) {
  const window = {};
  const context = {
    window,
    document: { getElementById: () => null, querySelectorAll: () => [] },
    GitPanelOps: ops,
    GitViews: {},
    escapeHtml: (value) => String(value),
  };
  const source = fs.readFileSync(path.join(__dirname, "../src/renderer/git-panel-events.js"), "utf8");
  vm.runInNewContext(source, context, { filename: "git-panel-events.js" });
  return window.GitPanelEvents;
}

function targetFor(matches) {
  return {
    classList: { contains: () => false },
    closest(selector) {
      // A malformed selector must fail here just as it does in Chromium.
      if (selector.includes("env.ctx")) throw new SyntaxError(`Invalid selector: ${selector}`);
      return matches[selector] || null;
    },
  };
}

function createHandlers(overrides = {}, ops = {}) {
  const calls = [];
  const gp = { ctxMenu: null };
  const noop = () => {};
  const env = {
    ctx: {},
    gp,
    panelEl: noop,
    requestClose: noop,
    refreshAll: noop,
    refreshStatus: noop,
    submitPopForm: noop,
    renderBranchPopBody: noop,
    toggleAiPop: noop,
    resetAiPrompt: noop,
    updateHistorySelection: noop,
    closeBranchPop: noop,
    dispatchPopAction: noop,
    renderTabContent: () => calls.push(["renderTabContent"]),
    showCommitFileDiff: noop,
    selectCommit: (hash) => calls.push(["selectCommit", hash]),
    updateCommitControls: noop,
    saveAiSettings: noop,
    saveHistFilters: noop,
    syncGroupChecks: noop,
    renderChanges: noop,
    scheduleAiPromptSave: noop,
    filteredLog: () => [],
    closeAiPop: noop,
    msgEl: noop,
    openPopForm: noop,
    renderBranchPop: noop,
    openFrontendPack: () => calls.push(["openFrontendPack"]),
    openSitePublish: noop,
    openSitePublishOptions: noop,
    ...overrides,
  };
  return { gp, calls, handlers: loadEvents(ops).create(env) };
}

test("Git panel click delegation reaches branch tab and commit rows", () => {
  const { gp, calls, handlers } = createHandlers();

  const branchTab = { dataset: { tab: "branches" } };
  handlers.onPanelClick({ target: targetFor({ ".gp-tab": branchTab }) });
  assert.equal(gp.tab, "branches");
  assert.deepEqual(calls, [["renderTabContent"]]);

  const commitRow = { dataset: { hash: "240dec3" } };
  handlers.onPanelClick({ target: targetFor({ ".gp-commit-row": commitRow }) });
  assert.deepEqual(calls.at(-1), ["selectCommit", "240dec3"]);
});

test("Git panel click delegation starts frontend packaging", () => {
  const { calls, handlers } = createHandlers();
  handlers.onPanelClick({ target: targetFor({ "button[id]": { id: "gp-frontend-pack" } }) });
  assert.deepEqual(calls, [["openFrontendPack"]]);
});

test("branch actions dispatch non-current update and push", () => {
  const calls = [];
  const ops = {
    doUpdateBranch: (_ctx, _gp, _done, name) => calls.push(["update", name]),
    doPushBranch: (_ctx, _gp, _done, name) => calls.push(["push", name]),
  };
  const { handlers } = createHandlers({}, ops);
  for (const action of ["update-branch", "push-branch"]) {
    const item = { dataset: { bact: action, name: "feature/api" } };
    handlers.onPanelClick({ target: targetFor({ "[data-bact]": item }) });
  }
  assert.deepEqual(calls, [["update", "feature/api"], ["push", "feature/api"]]);
});

test("Git file menu opens SQL files with the repository root and reports failures", async () => {
  const file = "docs/sql/migrations/init.sql";
  const root = "C:\\projects\\service";
  const calls = [];
  let result = { ok: true };
  const { gp, handlers } = createHandlers({
    ctx: {
      api: { openPath: async (...args) => {
        calls.push(args);
        if (result instanceof Error) throw result;
        return result;
      } },
      toast: (...args) => calls.push(args),
    },
  });
  gp.status = { root };
  const item = { dataset: { fctx: "open" } };
  const clickOpen = async () => {
    gp.ctxMenu = { type: "file", path: file };
    handlers.onPanelClick({ target: targetFor({ "[data-fctx]": item }) });
    await new Promise(setImmediate);
  };

  await clickOpen();
  assert.deepEqual(calls, [[file, root]]);
  result = { ok: false, error: "默认打开应用不可用，请在常规设置中重新选择" };
  await clickOpen();
  assert.deepEqual(calls.at(-1), [result.error, "error"]);
  result = { ok: false, exists: false };
  await clickOpen();
  assert.deepEqual(calls.at(-1), [`文件不存在或无法打开：${file}`, "error"]);
  result = new Error("PyCharm 启动失败");
  await clickOpen();
  assert.deepEqual(calls.at(-1), ["打开文件失败：PyCharm 启动失败", "error"]);
});
