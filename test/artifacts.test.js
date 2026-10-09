"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { ArtifactStore, MAX_CONTENT_BYTES } = require("../src/main/artifact-store");
const { ArtifactBridge } = require("../src/main/artifact-bridge");
const {
  CSP,
  buildArtifactPage,
  createArtifactProtocolHandler,
  injectHead,
  isBlockedArtifactNavigation,
  parseArtifactUrl,
} = require("../src/main/artifact-protocol");
const { registerArtifactIpc, safeFileName } = require("../src/main/artifacts-ipc");
const { protectWindowNavigation } = require("../src/main/ipc-security");

function tempRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-artifacts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return root;
}

function createStore(t) {
  let clock = 1000;
  let seq = 0;
  return new ArtifactStore({
    root: path.join(tempRoot(t), "artifacts"),
    now: () => (clock += 1000),
    randomId: () => (++seq).toString(16).padStart(12, "0"),
  });
}

test("artifact store keeps every revision as a new version with its source", (t) => {
  const store = createStore(t);
  const created = store.create({ title: "  番茄钟  ", type: "html", content: "<h1>25:00</h1>", cwd: "/work/app", sessionFile: "/s/1.jsonl", toolCallId: "call-1" });
  assert.equal(created.artifact.id, "000000000001");
  assert.equal(created.artifact.title, "番茄钟");
  assert.equal(created.version, 1);
  assert.equal(path.basename(created.file), "v1.html");

  const updated = store.update({ id: created.artifact.id, oldStr: "25:00", newStr: "50:00", toolCallId: "call-2" });
  assert.equal(updated.version, 2);
  assert.equal(store.read(created.artifact.id).content, "<h1>50:00</h1>");
  assert.equal(store.read(created.artifact.id, 1).content, "<h1>25:00</h1>", "旧版本保留可回看");

  const rewritten = store.rewrite({ id: created.artifact.id, content: "<p>new</p>", title: "番茄钟 2" });
  assert.equal(rewritten.version, 3);
  const summary = store.get(created.artifact.id);
  assert.equal(summary.title, "番茄钟 2");
  assert.deepEqual(summary.versions.map((item) => [item.version, item.action]), [[1, "create"], [2, "update"], [3, "rewrite"]]);
  assert.equal(summary.cwd, "/work/app");
  assert.equal(summary.sessionFile, "/s/1.jsonl");
  assert.equal(summary.typeLabel, "HTML");
});

test("artifact updates must match exactly one location and inputs are validated", (t) => {
  const store = createStore(t);
  const { artifact } = store.create({ title: "Doc", type: "markdown", content: "a\nb\na" });
  assert.throws(() => store.update({ id: artifact.id, oldStr: "a", newStr: "c" }), /出现了 2 次/);
  assert.throws(() => store.update({ id: artifact.id, oldStr: "zzz", newStr: "c" }), /不存在/);
  assert.throws(() => store.update({ id: artifact.id, oldStr: "", newStr: "c" }), /非空/);
  assert.throws(() => store.create({ title: "", type: "html", content: "x" }), /标题/);
  assert.throws(() => store.create({ title: "x", type: "pdf", content: "x" }), /类型/);
  assert.throws(() => store.create({ title: "x", type: "svg", content: "<div/>" }), /<svg>/);
  assert.throws(() => store.create({ title: "x", type: "html", content: "x".repeat(MAX_CONTENT_BYTES + 1) }), /上限/);
  assert.throws(() => store.read("../../etc"), /id 无效/);
  assert.throws(() => store.read(artifact.id, 9), /没有版本/);
  assert.equal(store.list().length, 1);
});

test("artifact list is newest first and removal deletes every version", (t) => {
  const store = createStore(t);
  const first = store.create({ title: "One", type: "svg", content: "<svg></svg>" }).artifact;
  const second = store.create({ title: "Two", type: "html", content: "<p>2</p>" }).artifact;
  store.update({ id: first.id, oldStr: "<svg>", newStr: "<svg width=\"1\">" });
  assert.deepEqual(store.list().map((item) => item.title), ["One", "Two"]);
  store.remove(first.id);
  assert.deepEqual(store.list().map((item) => item.id), [second.id]);
  assert.equal(fs.existsSync(store.dir(first.id)), false);
  assert.throws(() => store.get(first.id), /不存在/);
});

test("artifact bridge authenticates, maps agent paths and reports changes", async (t) => {
  const store = createStore(t);
  const changes = [];
  const bridge = new ArtifactBridge({ store, mapAgentPath: (value) => value.replace("/home/me", "C:\\Users\\me"), onChange: (payload) => changes.push(payload) });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const env = bridge.environment();
  const post = (body, token = env.PI_DESKTOP_ARTIFACT_TOKEN) => fetch(`${env.PI_DESKTOP_ARTIFACT_BRIDGE}/artifact`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

  assert.equal((await post({ action: "create" }, "wrong")).status, 404);
  const created = await (await post({ action: "create", title: "Chart", type: "html", content: "<p>v1</p>", cwd: "/home/me/app", sessionFile: "/home/me/s.jsonl" })).json();
  assert.equal(created.ok, true);
  assert.equal(created.version, 1);
  assert.equal(store.get(created.artifact.id).cwd, "C:\\Users\\me/app");
  const updated = await (await post({ action: "update", id: created.artifact.id, old_str: "v1", new_str: "v2" })).json();
  assert.equal(updated.version, 2);
  const read = await (await post({ action: "read", id: created.artifact.id })).json();
  assert.equal(read.content, "<p>v2</p>");
  const failed = await post({ action: "update", id: created.artifact.id, old_str: "missing", new_str: "x" });
  assert.equal(failed.status, 400);
  assert.match((await failed.json()).error, /不存在/);
  assert.deepEqual(changes.map((item) => [item.action, item.version]), [["create", 1], ["update", 2]]);
});

test("artifact pages carry the sandbox CSP and a link bridge for every type", () => {
  const html = buildArtifactPage({ type: "html", title: "x", content: "<!doctype html><html><head><title>t</title></head><body>hi</body></html>" });
  assert.match(html, /^<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy"/);
  assert.match(html, /pi-artifact:open-link/);
  assert.match(html, /pi-artifact:resize/);
  assert.match(html, /<title>t<\/title>/);
  assert.doesNotMatch(html, /html\.pi-inline/);
  const inline = buildArtifactPage({ type: "html", title: "x", content: "<h1>x</h1>", inline: true });
  assert.match(inline, /html\.pi-inline/);
  assert.match(inline, /pi-artifact:presentation/);
  assert.match(inline, /pi-artifact:rendered/);
  assert.match(injectHead("<p>bare</p>"), /^<!doctype html><head><meta charset/);
  assert.match(injectHead("<!DOCTYPE html><body>x</body>"), /^<!DOCTYPE html><head>/);
  assert.match(injectHead("<html lang=\"zh\"><body>x</body></html>"), /^<html lang="zh"><head><meta charset/);

  const markdown = buildArtifactPage({ type: "markdown", title: "R<1>", content: "# 标题\n\n<script>alert(1)</script>" }, (source) => `<p>${source.replace(/</g, "&lt;")}</p>`);
  assert.match(markdown, /<title>R&lt;1&gt;<\/title>/);
  assert.doesNotMatch(markdown, /<script>alert/);
  // 导出 / 用默认应用打开的文档页里，还没写的章节显示为「待写」占位
  const outlined = buildArtifactPage({ type: "markdown", title: "Plan", content: "# Plan\n\n<!-- pending:s1 目标 <b> -->\n\n## 已写\n\n正文" }, (source) => `<p>${source}</p>`);
  assert.match(outlined, /<div class="pending">待写 · 目标 &lt;b&gt;<\/div>/);
  assert.match(outlined, /<p>## 已写<\/p>/);
  assert.doesNotMatch(outlined, /pending:s1/);
  const svg = buildArtifactPage({ type: "svg", title: "logo", content: "<svg viewBox=\"0 0 1 1\"></svg>" });
  assert.match(svg, /<body><svg viewBox/);

  assert.match(CSP, /default-src 'none'/);
  assert.match(CSP, /connect-src 'none'/);
  assert.match(CSP, /img-src data: blob:/);
  assert.match(CSP, /script-src 'unsafe-inline' 'unsafe-eval' https:\/\/cdnjs\.cloudflare\.com/);
});

test("artifact protocol serves versions with CSP headers and rejects unknown paths", async (t) => {
  const store = createStore(t);
  const { artifact } = store.create({ title: "Notes", type: "markdown", content: "# v1" });
  store.rewrite({ id: artifact.id, content: "# v2" });
  const handler = createArtifactProtocolHandler({ store, renderMarkdown: (source) => `<main>${source}</main>` });

  const latest = await handler({ url: `pi-artifact://${artifact.id}/latest` });
  assert.equal(latest.status, 200);
  assert.equal(latest.headers.get("content-security-policy"), CSP);
  assert.match(latest.headers.get("content-type"), /text\/html/);
  assert.match(await latest.text(), /<main># v2<\/main>/);
  assert.match(await (await handler({ url: `pi-artifact://${artifact.id}/v1` })).text(), /<main># v1<\/main>/);
  assert.equal((await handler({ url: `pi-artifact://${artifact.id}/v9` })).status, 404);
  assert.equal((await handler({ url: "pi-artifact://not-an-id/v1" })).status, 404);
  assert.equal((await handler({ url: `pi-artifact://${artifact.id}/../../etc/passwd` })).status, 404);
  assert.equal((await handler({ url: `pi-artifact://${artifact.id}/thumb` })).status, 404, "未配置截图服务时缩略图缺失");

  assert.deepEqual(parseArtifactUrl("pi-artifact://abcdefabcdef/v12"), { id: "abcdefabcdef", version: 12 });
  assert.deepEqual(parseArtifactUrl("pi-artifact://abcdefabcdef/thumb?v=3"), { id: "abcdefabcdef", thumb: true });
  assert.equal(parseArtifactUrl("https://abcdefabcdef/v1"), null);
});

test("artifact frames cannot navigate away from the artifact protocol", () => {
  const frame = { url: "pi-artifact://abcdefabcdef/v1" };
  assert.equal(isBlockedArtifactNavigation({ isMainFrame: false, frame, url: "https://evil.example/" }), true);
  assert.equal(isBlockedArtifactNavigation({ isMainFrame: false, frame, url: "pi-artifact://abcdefabcdef/v2" }), false);
  assert.equal(isBlockedArtifactNavigation({ isMainFrame: false, frame: { url: "about:blank" }, url: "pi-artifact://abcdefabcdef/v1" }), false);
  assert.equal(isBlockedArtifactNavigation({ isMainFrame: true, frame, url: "https://evil.example/" }), false);

  const listeners = new Map();
  const webContents = { on: (name, listener) => listeners.set(name, listener), setWindowOpenHandler() {} };
  protectWindowNavigation(webContents, { rendererFile: path.resolve("src/renderer/index.html"), openExternal() {} });
  let prevented = false;
  listeners.get("will-frame-navigate")({ isMainFrame: false, frame, url: "https://evil.example/", preventDefault: () => { prevented = true; } });
  assert.equal(prevented, true);
});

test("artifact IPC lists, reads, exports and deletes through the store", async (t) => {
  const store = createStore(t);
  const { artifact } = store.create({ title: "Report: Q3/Q4", type: "markdown", content: "# Q3" });
  const handlers = new Map();
  const changes = [];
  const revealed = [];
  const exportTarget = path.join(tempRoot(t), "out.md");
  registerArtifactIpc({
    ipcMain: { handle: (name, handler) => handlers.set(name, handler) },
    store,
    fs,
    dialog: { showSaveDialog: async (_parent, options) => ({ canceled: false, filePath: exportTarget, options }) },
    shell: { showItemInFolder: (file) => revealed.push(file), openPath: async () => "" },
    BrowserWindow: { fromWebContents: () => null },
    getWindow: () => null,
    onChange: (payload) => changes.push(payload),
  });
  const call = (name, payload) => handlers.get(name)({ sender: {} }, payload);

  assert.deepEqual((await call("artifacts:list")).items.map((item) => item.id), [artifact.id]);
  assert.equal((await call("artifacts:read", { id: artifact.id })).content, "# Q3");
  assert.equal((await call("artifacts:export", { id: artifact.id })).file, exportTarget);
  assert.equal(fs.readFileSync(exportTarget, "utf8"), "# Q3");
  assert.equal((await call("artifacts:reveal", { id: artifact.id })).ok, true);
  assert.equal(path.basename(revealed[0]), "v1.md");
  assert.equal((await call("artifacts:get", { id: "zzz" })).ok, false);

  // 用户在查看页里改一块 / 整篇保存：落成用户版本并广播变化；没改动不产生版本
  const edited = await call("artifacts:editBlock", { id: artifact.id, baseVersion: 1, start: 2, end: 4, oldText: "Q3", newText: "Q3 复盘" });
  assert.equal(edited.version, 2);
  assert.equal(edited.artifact.versions[1].author, "user");
  assert.equal((await call("artifacts:editBlock", { id: artifact.id, baseVersion: 2, start: 2, end: 9, oldText: "Q3 复盘", newText: "Q3 复盘" })).version, 2);
  assert.match((await call("artifacts:save", { id: artifact.id, baseVersion: 1, content: "# 旧" })).error, /已更新到 v2/);
  assert.equal((await call("artifacts:save", { id: artifact.id, baseVersion: 2, content: "# 新" })).version, 3);
  assert.deepEqual(changes.splice(0), [
    { id: artifact.id, version: 2, action: "edit", author: "user" },
    { id: artifact.id, version: 3, action: "edit", author: "user" },
  ]);

  assert.equal((await call("artifacts:delete", { id: artifact.id })).ok, true);
  assert.deepEqual(changes, [{ id: artifact.id, deleted: true }]);
  assert.deepEqual((await call("artifacts:list")).items, []);
  assert.equal(safeFileName("Report: Q3/Q4"), "Report Q3 Q4");
});

test("artifact tool extension loads through Pi and posts to the desktop bridge", async (t) => {
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const root = path.join(__dirname, "..");
  const loaded = await loadExtensions([path.join(root, "src", "main", "extensions", "artifact-tools.ts")], root);
  assert.deepEqual(loaded.errors, []);
  const definition = loaded.extensions[0].tools.get("artifact").definition;
  assert.match(definition.description, /standalone deliverable/);
  assert.match(definition.description, /directly inside the conversation/);
  assert.ok(definition.promptGuidelines.some((line) => /Intelligent UI proactively/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /long text answers stay in chat/.test(line) && /never use type=document for an interactive answer/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /Do not create a document just because an answer is long/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /never tell them to click Open/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /not a website in a card/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /Do not use artifact for changes to project files/.test(line)));
  assert.ok(definition.promptGuidelines.some((line) => /FIRST call of the turn/.test(line) && /outline/.test(line)), "文档先列提纲");
  assert.ok(definition.promptGuidelines.some((line) => /ONE section per call/.test(line)), "逐节填写");
  assert.deepEqual(definition.parameters.properties.action.enum, ["create", "fill", "update", "rewrite", "read"]);
  assert.equal(Object.keys(definition.parameters.properties).at(-1), "content", "长正文放在最后，前面的参数先流式到达");

  const store = createStore(t);
  const bridge = new ArtifactBridge({ store });
  await bridge.startBridge();
  t.after(() => bridge.shutdown());
  const previous = { bridge: process.env.PI_DESKTOP_ARTIFACT_BRIDGE, token: process.env.PI_DESKTOP_ARTIFACT_TOKEN };
  Object.assign(process.env, bridge.environment());
  t.after(() => {
    for (const [key, value] of [["PI_DESKTOP_ARTIFACT_BRIDGE", previous.bridge], ["PI_DESKTOP_ARTIFACT_TOKEN", previous.token]]) {
      if (value == null) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const ctx = { cwd: "/work/demo", sessionManager: { getSessionFile: () => "/sessions/demo.jsonl" } };
  const created = await definition.execute("call-1", { action: "create", title: "Dashboard", type: "html", content: "<p>1</p>" }, undefined, undefined, ctx);
  assert.equal(created.details.version, 1);
  assert.match(created.content[0].text, /已创建：「Dashboard」/);
  assert.match(created.content[0].text, /已自动内嵌显示在会话中[\s\S]*无需点击「打开」/);
  assert.equal(store.get(created.details.id).sessionFile, "/sessions/demo.jsonl");
  const updated = await definition.execute("call-2", { action: "update", id: created.details.id, old_str: "1", new_str: "2" }, undefined, undefined, ctx);
  assert.equal(updated.details.version, 2);
  assert.match(updated.content[0].text, /已自动内嵌显示在会话中/);
  const diagram = await definition.execute("svg", { action: "create", title: "流程图", type: "svg", content: '<svg xmlns="http://www.w3.org/2000/svg"></svg>' }, undefined, undefined, ctx);
  assert.match(diagram.content[0].text, /已自动内嵌显示在会话中/);
  const read = await definition.execute("read-ui", { action: "read", id: created.details.id }, undefined, undefined, ctx);
  assert.doesNotMatch(read.content[0].text, /已自动内嵌显示在会话中/);
  await assert.rejects(definition.execute("call-3", { action: "create", type: "html", content: "x" }, undefined, undefined, ctx), /title/);

  // 文档：先列提纲（屏幕上立刻出现骨架），再逐节 fill
  const outline = await definition.execute("call-4", {
    action: "create", type: "document", title: "季度计划", outline: [{ intent: "目标：本季度三件事" }, { intent: "风险：可能延期的部分" }],
  }, undefined, undefined, ctx);
  assert.equal(outline.details.type, "markdown");
  assert.equal(outline.details.pending, 2);
  assert.match(outline.content[0].text, /文档大纲已创建并在用户屏幕上打开/);
  assert.match(outline.content[0].text, /- s1：目标：本季度三件事\n- s2：风险：可能延期的部分/);
  await assert.rejects(definition.execute("call-5", { action: "create", type: "html", title: "x", outline: [{ intent: "a" }] }, undefined, undefined, ctx), /outline 只用于 type=document/);
  const first = await definition.execute("call-6", { action: "fill", id: outline.details.id, section: "s1", content: "## 目标\n\n上线新版本。" }, undefined, undefined, ctx);
  assert.equal(first.details.section, "s1");
  assert.match(first.content[0].text, /已写入 s1[\s\S]*- s2：/);
  const last = await definition.execute("call-7", { action: "fill", id: outline.details.id, section: "s2", content: "## 风险\n\n供应商延期。" }, undefined, undefined, ctx);
  assert.match(last.content[0].text, /所有章节都已写完/);
  assert.doesNotMatch(last.content[0].text, /已自动内嵌显示在会话中/);
  assert.equal(store.read(outline.details.id).content, "# 季度计划\n\n## 目标\n\n上线新版本。\n\n## 风险\n\n供应商延期。\n");

  // 用户在面板里改过 → 下一轮开始前以隐藏消息提醒模型先读再改，只提醒一次
  const [beforeStart] = loaded.extensions[0].handlers.get("before_agent_start");
  assert.equal(await beforeStart({}, ctx), undefined);
  store.save({ id: outline.details.id, baseVersion: 3, content: "# 季度计划\n\n用户改写了全文。\n" });
  const reminder = await beforeStart({}, ctx);
  assert.equal(reminder.message.display, false);
  assert.equal(reminder.message.customType, "pi-desktop-artifact-edits");
  assert.match(reminder.message.content, /「季度计划」[\s\S]*现为 v4[\s\S]*action=read/);
  assert.equal(await beforeStart({}, ctx), undefined);
});

test("document artifacts start from an outline and fill one section at a time", (t) => {
  const store = createStore(t);
  const created = store.create({ title: "调研报告", type: "document", lead: "一句话结论。", outline: [{ key: "market", intent: "市场：规模与增速" }, { intent: "竞品" }] });
  assert.equal(created.artifact.type, "markdown");
  assert.equal(created.artifact.typeLabel, "文档");
  assert.deepEqual(created.artifact.pending, [{ key: "market", intent: "市场：规模与增速" }, { key: "s2", intent: "竞品" }]);
  assert.equal(store.read(created.artifact.id).content, "# 调研报告\n\n一句话结论。\n\n<!-- pending:market 市场：规模与增速 -->\n\n<!-- pending:s2 竞品 -->\n");
  assert.throws(() => store.fill({ id: created.artifact.id, section: "nope", content: "## x" }), /market[\s\S]*s2/);
  const filled = store.fill({ id: created.artifact.id, section: "market", content: "## 市场\n\n规模 120 亿元。" });
  assert.equal(filled.version, 2);
  assert.deepEqual(filled.artifact.pending, [{ key: "s2", intent: "竞品" }]);
  assert.equal(filled.artifact.versions[1].action, "fill");
  store.fill({ id: created.artifact.id, section: "s2", content: "## 竞品\n\nA 与 B。" });
  assert.throws(() => store.fill({ id: created.artifact.id, section: "s2", content: "## 再写" }), /update/);
  const page = store.create({ title: "页", type: "html", content: "<p>1</p>" });
  assert.throws(() => store.fill({ id: page.artifact.id, section: "s1", content: "x" }), /只有文档类 Artifact 支持 fill/);
});

test("user edits land as user versions and never overwrite newer model writes", (t) => {
  const store = createStore(t);
  const { artifact } = store.create({ title: "笔记", type: "document", content: "# 笔记\n\n第一段。\n\n第二段。\n", sessionFile: "/s/a.jsonl" });
  const id = artifact.id;
  const source = store.read(id).content;
  const start = source.indexOf("第一段。");
  const edited = store.editBlock({ id, baseVersion: 1, start, end: start + 4, oldText: "第一段。", newText: "改过的第一段。" });
  assert.equal(edited.version, 2);
  assert.equal(edited.artifact.versions[1].author, "user");
  assert.equal(edited.artifact.versions[1].action, "edit");
  assert.equal(store.editBlock({ id, baseVersion: 2, start, end: start + 7, oldText: "改过的第一段。", newText: "改过的第一段。" }).unchanged, true);

  // 模型在用户编辑期间又写了一版：原文仍唯一存在时落到最新版本上，否则报冲突
  store.update({ id, oldStr: "# 笔记", newStr: "# 笔记（新）" });
  const rebased = store.editBlock({ id, baseVersion: 2, start: 0, end: 0, oldText: "第二段。", newText: "第二段改。" });
  assert.equal(rebased.version, 4);
  assert.match(store.read(id).content, /# 笔记（新）[\s\S]*改过的第一段。[\s\S]*第二段改。/);
  assert.throws(() => store.editBlock({ id, baseVersion: 2, start: 0, end: 0, oldText: "第二段。", newText: "x" }), /已更新到 v4/);

  // 整篇保存必须基于最新版本
  assert.throws(() => store.save({ id, baseVersion: 3, content: "# x\n" }), /已更新到 v4/);
  assert.equal(store.save({ id, baseVersion: 4, content: store.read(id).content }).unchanged, true);
  assert.equal(store.save({ id, baseVersion: 4, content: "# 全新\n" }).version, 5);

  // 只提醒一次；模型读过或自己写过之后不再提醒
  assert.deepEqual(store.takeUserEdits("/s/a.jsonl"), [{ id, title: "笔记", version: 5, typeLabel: "文档" }]);
  assert.deepEqual(store.takeUserEdits("/s/a.jsonl"), []);
  assert.deepEqual(store.takeUserEdits("/s/other.jsonl"), []);
  store.save({ id, baseVersion: 5, content: "# 再改\n" });
  store.markAgentSeen(id);
  assert.deepEqual(store.takeUserEdits("/s/a.jsonl"), []);
  store.save({ id, baseVersion: 6, content: "# 又改\n" });
  store.rewrite({ id, content: "# 模型重写\n" });
  assert.deepEqual(store.takeUserEdits("/s/a.jsonl"), []);
});

test("artifact bridge fills sections and reports user edits for the mapped session file", async (t) => {
  const store = createStore(t);
  const changes = [];
  const bridge = new ArtifactBridge({ store, mapAgentPath: (value) => value.replace(/^\/mnt\/c\//, "C:/"), onChange: (change) => changes.push(change) });
  const created = bridge.handle({ action: "create", title: "文档", type: "document", outline: [{ intent: "一" }], sessionFile: "/mnt/c/s.jsonl" });
  assert.equal(store.get(created.artifact.id).sessionFile, "C:/s.jsonl");
  const filled = bridge.handle({ action: "fill", id: created.artifact.id, section: "s1", content: "## 一\n\n内容" });
  assert.equal(filled.version, 2);
  assert.deepEqual(changes.map((change) => change.action), ["create", "fill"]);
  store.save({ id: created.artifact.id, baseVersion: 2, content: "# 文档\n\n用户版\n" });
  assert.deepEqual(bridge.handle({ action: "user-edits", sessionFile: "/mnt/c/s.jsonl" }).edits.map((item) => item.version), [3]);
  assert.deepEqual(bridge.handle({ action: "user-edits", sessionFile: "/mnt/c/s.jsonl" }).edits, []);
  assert.throws(() => bridge.handle({ action: "nope" }), /create \/ fill/);
});

test("completed turns surface artifact cards after the final answer, deduplicated per artifact", () => {
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "tool-activity.js"), "utf8");
  let seq = 0;
  const context = vm.createContext({
    document: { addEventListener() {} },
    escapeHtml: (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/"/g, "&quot;"),
    nextBlockId: () => `b${++seq}`,
    renderActivityGroup() {},
    PiTurnSummary: { collectChangedFiles: () => [] },
    PiThinkingFilter: { visibleMessageText: (message) => message.text || "" },
    state: { cwd: "/work", activeFile: "/s.jsonl", blocks: [] },
  });
  vm.runInContext(source, context);
  const id = "abcdefabcdef";
  const tool = (action, details, extra = {}) => ({ kind: "tool", name: "artifact", status: "done", args: { action, title: "Old", ...extra }, details });
  const user = { kind: "user", text: "做个看板" };
  const activity = {
    kind: "activity",
    items: [
      tool("create", { id, title: "看板", type: "html", version: 1, action: "create" }),
      tool("update", { id, title: "看板 <v2>", type: "html", version: 2, action: "update" }),
      tool("read", { id, title: "看板", type: "html", version: 2, action: "read" }),
    ],
  };
  const final = { kind: "assistant", message: { text: "好了" } };
  const blocks = [user, activity, final];
  context.blocks = blocks;
  context.user = user;
  const decoration = vm.runInContext("decorateCompletedTurnBlocks(blocks, user)", context);

  assert.deepEqual(blocks.map((block) => block.kind), ["user", "turnProcess", "activity", "assistant", "turnArtifacts", "turnActions"]);
  assert.equal(decoration.artifactsBlock, blocks[4]);
  assert.deepEqual(JSON.parse(JSON.stringify(decoration.artifactsBlock.artifacts)), [
    { action: "create", id, title: "看板 <v2>", type: "html", version: 2 },
  ]);
  context.info = decoration.artifactsBlock.artifacts[0];
  const card = vm.runInContext('artifactCardHtml(info, "done")', context);
  assert.match(card, /data-artifact-open="abcdefabcdef" data-artifact-version="2" data-artifact-title="看板 &lt;v2>"/);
  assert.match(card, /HTML · v2 · 新建/);
  assert.equal(vm.runInContext("isArtifactCardBlock(blocks[2].items[2])", context), false, "read 调用按普通工具行显示");
  assert.match(vm.runInContext('artifactCardHtml({ action: "update", id: "", title: "x", type: "", version: null }, "running")', context), /disabled[\s\S]*正在更新/);

  const intro = { kind: "assistant", message: { text: "拖动滑块观察结果。" } };
  const explanation = { kind: "assistant", message: { text: "输入金额和人数，即时计算分摊金额。" } };
  const uiActivity = { kind: "activity", items: [tool("create", { id, type: "html", version: 1, action: "create" })] };
  const ui = { kind: "interactive", info: { id, type: "html", version: 1 } };
  const plan = { kind: "tool", name: "exit_plan_mode", status: "done" };
  context.blocks = [user, plan, intro, explanation, uiActivity, ui, { kind: "assistant", message: { text: "可以继续调整。" } }];
  const uiDecoration = vm.runInContext("decorateCompletedTurnBlocks(blocks, user)", context);
  assert.equal(plan.processOwner, undefined, "同轮方案卡片不折叠进执行过程");
  assert.equal(ui.processOwner, undefined, "同轮智能 UI 不折叠进执行过程");
  assert.equal(intro.processOwner, undefined, "UI 前的讲解保留在正文，而不是折叠为执行过程");
  assert.equal(explanation.processOwner, undefined);
  assert.ok(context.blocks.indexOf(uiDecoration.processBlock) < context.blocks.indexOf(intro), "工具摘要不插进讲解与界面之间");
  assert.equal(uiDecoration.artifactsBlock, null, "不再重复生成 Artifact 外壳卡片");
});
