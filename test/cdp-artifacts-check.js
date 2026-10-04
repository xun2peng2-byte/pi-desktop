// Artifacts end-to-end check: gallery, thumbnails, chat card → side panel, sandbox, links, versions, source,
// live document streaming (outline → section by section), inline block editing, delete.
// Prerequisite: an isolated app instance whose pi data dir is a throwaway directory, never the user's:
//   PI_CODING_AGENT_DIR=/tmp/pi-artifacts-e2e node tools/start.js --remote-debugging-port=9555 --user-data-dir=/tmp/pi-artifacts-profile
//   PI_CODING_AGENT_DIR=/tmp/pi-artifacts-e2e node test/cdp-artifacts-check.js
"use strict";

const fs = require("fs");
const path = require("path");
const { createCdpClient } = require("./cdp-client");
const { ArtifactStore } = require("../src/main/artifact-store");

const PORT = process.env.CDP_PORT || 9555;
const AGENT_DIR = process.env.PI_CODING_AGENT_DIR;
const SHOTS = process.env.ARTIFACT_SHOTS_DIR || "";
if (!AGENT_DIR || AGENT_DIR === path.join(require("os").homedir(), ".pi", "agent")) {
  console.error("请把 PI_CODING_AGENT_DIR 指向一次性目录（与被测实例相同），避免写入真实数据");
  process.exit(2);
}

const SANDBOX_PAGE = `<!doctype html><html><head><title>沙箱自检</title>
<style>body{font:15px/1.6 system-ui;padding:24px 32px;background:#f6f7fb;color:#1f2328}h1{font-size:22px}.ok{color:#0a7d33}.bad{color:#c62828}</style></head>
<body><h1>Artifact 沙箱自检 v2</h1><ul id="r"></ul><p><a id="ext" href="https://example.com/" style="display:inline-block;padding:10px 16px;background:#0969da;color:#fff;border-radius:8px">打开 example.com</a></p>
<script>
const r=document.getElementById('r');
const add=(name,blocked)=>{const li=document.createElement('li');li.className=blocked?'ok':'bad';li.textContent=(blocked?'已拦截：':'未拦截：')+name;li.dataset.check=name;li.dataset.blocked=String(blocked);r.appendChild(li)};
try{localStorage.setItem('x','1');add('localStorage',false)}catch(e){add('localStorage',true)}
try{void parent.document.title;add('宿主页面',false)}catch(e){add('宿主页面',true)}
add('piDesktop',typeof window.piDesktop==='undefined');
fetch('https://example.com/').then(()=>add('fetch',false),()=>add('fetch',true));
const img=new Image();img.onload=()=>add('外链图片',false);img.onerror=()=>add('外链图片',true);img.src='https://www.google.com/favicon.ico?'+Date.now();
</script></body></html>`;

// 依次推进时钟：同一毫秒内创建的样例在画廊里也有确定的先后顺序
let clock = Date.now() - 60000;
const store = new ArtifactStore({ root: path.join(AGENT_DIR, "artifacts"), now: () => (clock += 1000) });
const html = store.create({ title: "沙箱自检", type: "html", content: "<h1>v1</h1>", cwd: "/tmp/demo-project" }).artifact;
store.rewrite({ id: html.id, content: SANDBOX_PAGE });
const markdown = store.create({
  title: "季度报告",
  type: "markdown",
  content: "# 季度报告\n\n| 指标 | Q3 | Q4 |\n|---|---|---|\n| 收入 | 120 | 168 |\n| 用户 | 3.2k | 4.1k |\n\n> 增长主要来自新渠道。\n\n```js\nconsole.log('hi')\n```\n",
}).artifact;
const svg = store.create({
  title: "Logo 草图",
  type: "svg",
  content: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 120" width="400"><rect width="200" height="120" rx="18" fill="#0a84ff"/><text x="100" y="72" font-size="40" text-anchor="middle" fill="#fff" font-family="system-ui">π</text></svg>',
}).artifact;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let failures = 0;
function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail !== undefined ? `: ${JSON.stringify(detail)}` : ""}`);
  }
}

async function connect(url) {
  const ws = new WebSocket(url);
  const client = createCdpClient(ws);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  return { ws, ...client };
}

async function waitFor(evaluate, expression, timeout = 10000) {
  const started = Date.now();
  while (Date.now() - started < timeout) {
    const value = await evaluate(expression);
    if (value) return value;
    await sleep(100);
  }
  return null;
}

/** Artifact iframe 的正文：沙箱页面跑在进程外 iframe 里，附着到它的调试目标后读取。 */
async function frameText(page, version) {
  const url = `pi-artifact://${html.id}/v${version}`;
  const started = Date.now();
  while (Date.now() - started < 10000) {
    const { targetInfos } = await page.send("Target.getTargets");
    const target = targetInfos.find((item) => item.type === "iframe" && item.url === url);
    if (target) {
      const { sessionId } = await page.send("Target.attachToTarget", { targetId: target.targetId, flatten: true });
      try {
        while (Date.now() - started < 10000) {
          const { result } = await page.send("Runtime.evaluate", {
            expression: "document.querySelectorAll('[data-check]').length >= 5 && document.body.innerText",
            returnByValue: true,
          }, sessionId);
          if (result && result.value) return result.value;
          await sleep(150);
        }
      } finally {
        await page.send("Target.detachFromTarget", { sessionId }).catch(() => {});
      }
    }
    await sleep(150);
  }
  return null;
}

async function shot(page, name) {
  if (!SHOTS) return;
  const { data } = await page.send("Page.captureScreenshot", { format: "png" });
  fs.writeFileSync(path.join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
}

async function main() {
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");
  const page = await connect(target.webSocketDebuggerUrl);
  const { evaluate } = page;
  await page.send("Runtime.enable");
  await page.send("Page.enable");
  await waitFor(evaluate, "!!window.WorkspaceTabs && !!document.getElementById('artifacts-panel')", 20000);
  // 新配置目录首次启动会弹出更新说明，先关掉以免遮住截图与点击
  await sleep(1500);
  await evaluate("[...document.querySelectorAll('button')].find((b) => b.textContent.trim() === '知道了')?.click(), true");

  console.log("gallery");
  await evaluate("WorkspaceTabs.showArtifacts(), true");
  const cards = await waitFor(evaluate, "document.querySelectorAll('#artifacts-panel .af-card').length", 10000);
  check("gallery lists every stored artifact newest first", cards === 3 && await evaluate(
    "[...document.querySelectorAll('#artifacts-panel .af-card-title')].map((el) => el.textContent).join('|')") === "Logo 草图|季度报告|沙箱自检", cards);
  const thumbs = await waitFor(evaluate, "document.querySelectorAll('#artifacts-panel .af-thumb--ready').length === 3", 45000);
  check("thumbnails are captured for every artifact", !!thumbs, await evaluate("[...document.querySelectorAll('#artifacts-panel .af-thumb')].map((el) => el.className)"));
  check("gallery tab is titled Artifacts", await evaluate("[...document.querySelectorAll('.wtab.active .wtab-title')].map((el) => el.textContent).join()") === "Artifacts");
  await shot(page, "gallery");
  await evaluate("document.querySelector('.af-search').value = '报告'; document.querySelector('.af-search').dispatchEvent(new Event('input', { bubbles: true })); true");
  check("search filters by title", await evaluate("document.querySelectorAll('#artifacts-panel .af-card').length") === 1);
  await evaluate("document.querySelector('.af-search').value = ''; document.querySelector('.af-search').dispatchEvent(new Event('input', { bubbles: true })); true");

  console.log("chat card → side panel");
  await evaluate("WorkspaceTabs.activateCurrentSession()");
  await waitFor(evaluate, "!document.getElementById('session-view').classList.contains('hidden')");
  await evaluate(`(() => {
    const host = document.createElement("div");
    host.id = "artifact-e2e-card";
    host.innerHTML = artifactCardHtml({ action: "create", id: ${JSON.stringify(html.id)}, title: "沙箱自检", type: "html", version: 2 }, "done");
    document.getElementById("chat").appendChild(host);
    host.querySelector("[data-artifact-open]").click();
    return true;
  })()`);
  const docked = await waitFor(evaluate, `!document.getElementById('artifact-dock').hidden && document.querySelector('#artifact-dock .av-frame')?.getAttribute('src')`, 10000);
  check("chat card opens the side panel on the produced version", docked === `pi-artifact://${html.id}/v2`, docked);
  const layout = await evaluate(`(() => {
    const dock = document.getElementById('artifact-dock').getBoundingClientRect();
    const chat = document.querySelector('#session-workspace > .chat-surface').getBoundingClientRect();
    return { dock: Math.round(dock.width), chat: Math.round(chat.width), sideBySide: chat.right <= dock.left + 1 };
  })()`);
  check("side panel sits beside the chat", layout.sideBySide && layout.dock >= 340 && layout.chat >= 300, layout);
  check("iframe is sandboxed without same-origin", await evaluate("document.querySelector('#artifact-dock .av-frame').getAttribute('sandbox')") === "allow-scripts allow-modals allow-forms");
  check("panel header names the artifact and its version", await evaluate("document.querySelector('#artifact-dock .av-bar h2').textContent + '|' + document.querySelector('#artifact-dock .av-version-label').textContent") === "沙箱自检|v2");

  const text = await frameText(page, 2);
  check("artifact page renders inside the sandbox", !!text && text.includes("Artifact 沙箱自检 v2"), text);
  for (const name of ["localStorage", "宿主页面", "piDesktop", "fetch", "外链图片"]) {
    check(`sandbox blocks ${name}`, !!text && text.includes(`已拦截：${name}`), text);
  }
  await shot(page, "dock-html");

  console.log("links");
  const linkPoint = await evaluate(`(() => {
    const rect = document.querySelector('#artifact-dock .av-frame').getBoundingClientRect();
    return { x: rect.left, y: rect.top };
  })()`);
  // 链接在页面里的位置：标题 + 5 行检查结果之后。逐行点击直到宿主弹出确认框。
  let dialog = null;
  for (let y = 180; y <= 460 && !dialog; y += 12) {
    for (const type of ["mousePressed", "mouseReleased"]) {
      await page.send("Input.dispatchMouseEvent", { type, x: linkPoint.x + 90, y: linkPoint.y + y, button: "left", clickCount: 1 });
    }
    dialog = await waitFor(evaluate, "(() => { const m = document.querySelector('#app-modal'); return m && !m.closest('.hidden') && /example\\.com/.test(m.textContent) ? m.textContent : null })()", 300);
  }
  check("clicking a link asks the host before opening a browser", !!dialog && /打开外部链接/.test(dialog), dialog);
  await evaluate("[...document.querySelectorAll('#app-modal button')].find((b) => b.textContent.trim() === '取消')?.click(), true");
  check("the frame itself never navigated away", await evaluate("document.querySelector('#artifact-dock .av-frame').getAttribute('src')") === `pi-artifact://${html.id}/v2`);

  console.log("expand to a tab: versions and source");
  await evaluate("document.querySelector('#artifact-dock [data-av-act=\"expand\"]').click(), true");
  const tabFrame = await waitFor(evaluate, "document.querySelector('#artifacts-panel .av-frame')?.getAttribute('src')", 10000);
  check("expanding opens the artifact in its own tab", tabFrame === `pi-artifact://${html.id}/v2`, tabFrame);
  check("viewer tab is titled after the artifact", await evaluate("document.querySelector('.wtab.active .wtab-title')?.textContent") === "沙箱自检");
  await evaluate("document.querySelector('#artifacts-panel [data-av-act=\"prev-version\"]').click(), true");
  check("previous version loads v1", await waitFor(evaluate, `document.querySelector('#artifacts-panel .av-frame')?.getAttribute('src') === 'pi-artifact://${html.id}/v1'`) === true);
  check("version label marks an older version", await evaluate("document.querySelector('#artifacts-panel .av-version-label').textContent") === "v1/2");
  await evaluate("document.querySelector('#artifacts-panel [data-av-view=\"source\"]').click(), true");
  const source = await waitFor(evaluate, "document.querySelector('#artifacts-panel .av-code code')?.textContent", 5000);
  check("source view shows the selected version", source === "<h1>v1</h1>", source);
  await evaluate("document.querySelector('#artifacts-panel [data-av-view=\"preview\"]').click(); document.querySelector('#artifacts-panel [data-av-act=\"next-version\"]').click(); true");

  console.log("markdown and svg");
  await evaluate(`WorkspaceTabs.openArtifactTab(${JSON.stringify(markdown.id)}, { title: "季度报告" }), true`);
  const rendered = await waitFor(evaluate, "document.querySelector('#artifacts-panel .ad-doc table') && document.querySelector('#artifacts-panel .ad-doc h1')?.textContent", 5000);
  check("documents render natively in the app", rendered === "季度报告", rendered);
  check("code blocks keep their copy button", await evaluate("!!document.querySelector('#artifacts-panel .ad-doc pre [data-copy]')"));
  await sleep(400); // 等标签页入场动效结束再截图
  await shot(page, "markdown-tab");
  await evaluate("document.querySelector('#artifacts-panel [data-av-view=\"source\"]').click(), true");
  const markdownSource = await waitFor(evaluate, "document.querySelector('#artifacts-panel .av-source-editor')?.value", 5000);
  check("Markdown view is an editable source editor", typeof markdownSource === "string" && markdownSource.startsWith("# 季度报告") && await evaluate("!document.querySelector('#artifacts-panel .av-source-editor').readOnly"));
  await evaluate("document.querySelector('#artifacts-panel [data-av-view=\"preview\"]').click(), true");
  await evaluate(`WorkspaceTabs.openArtifactTab(${JSON.stringify(svg.id)}, { title: "Logo 草图" }), true`);
  check("svg artifact opens in its own tab", await waitFor(evaluate, `document.querySelector('#artifacts-panel .av-frame')?.getAttribute('src') === 'pi-artifact://${svg.id}/v1'`) === true);
  check("each artifact keeps one tab", await evaluate("document.querySelectorAll('.wtab').length") >= 4);

  console.log("live update");
  store.update({ id: svg.id, oldStr: "#0a84ff", newStr: "#30d158" });
  // 由外部写入时没有桥接通知；用菜单里的「重新加载」模拟模型改动后的刷新
  await evaluate("document.querySelector('#artifacts-panel [data-av-act=\"menu\"]').click(), true");
  await waitFor(evaluate, "!!document.querySelector('.av-menu [data-act=\"reload\"]')");
  await evaluate("document.querySelector('.av-menu [data-act=\"reload\"]').click(), true");
  check("reload picks up a new version", await waitFor(evaluate, `document.querySelector('#artifacts-panel .av-frame')?.getAttribute('src') === 'pi-artifact://${svg.id}/v2'`) === true);

  console.log("live document: outline first, then section by section");
  await evaluate("WorkspaceTabs.activateCurrentSession()");
  await waitFor(evaluate, "!document.getElementById('session-view').classList.contains('hidden')");
  const sessionFile = await evaluate("state.activeFile");
  const emit = (event) => evaluate(`handleEvent(${JSON.stringify(event)}), true`);
  const assistantStart = () => emit({ type: "message_start", message: { role: "assistant", content: [], timestamp: Date.now() } });
  const outlineArgs = { action: "create", type: "document", title: "季度计划", outline: [{ intent: "目标：本季度要完成的三件事" }, { intent: "风险：可能延期的部分与兜底" }] };
  const outlineJson = JSON.stringify(outlineArgs);
  const cut = outlineJson.indexOf("延期");
  await emit({ type: "agent_start" });
  await assistantStart();
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "call-outline", toolName: "artifact" } });
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: outlineJson.slice(0, cut) } });
  const outlineView = await waitFor(evaluate, `(() => {
    const dock = document.getElementById('artifact-dock');
    const pending = [...dock.querySelectorAll('.ad-pending')].map((el) => el.textContent);
    return !dock.hidden && pending.length === 2 ? { title: dock.querySelector('.av-bar h2').textContent, status: dock.querySelector('.av-status')?.textContent, pending } : null;
  })()`, 5000);
  check("the outline appears while the model is still writing the tool call", !!outlineView && outlineView.title === "季度计划" && outlineView.status === "正在列提纲…", outlineView);
  check("unfinished outline items show what has been written so far", !!outlineView && /待写风险：可能$/.test(outlineView.pending[1]), outlineView);
  await shot(page, "dock-outline");

  const doc = store.create({ ...outlineArgs, cwd: await evaluate("state.cwd"), sessionFile, toolCallId: "call-outline" }).artifact;
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: outlineJson.slice(cut) } });
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "call-outline", name: "artifact", arguments: outlineArgs } } });
  await emit({ type: "tool_execution_start", toolCallId: "call-outline", toolName: "artifact", args: outlineArgs });
  await emit({
    type: "tool_execution_end", toolCallId: "call-outline", toolName: "artifact", isError: false,
    result: { content: [{ type: "text", text: "文档大纲已创建" }], details: { id: doc.id, title: "季度计划", type: "markdown", version: 1, action: "create", pending: 2 } },
  });
  check("after create the panel switches to the stored document", await waitFor(evaluate, `ArtifactDock.currentId() === ${JSON.stringify(doc.id)} && document.querySelector('#artifact-dock .av-version-label')?.textContent === 'v1' && document.querySelectorAll('#artifact-dock .ad-pending').length === 2`) === true);

  const fillArgs = { action: "fill", id: doc.id, section: "s1", content: "## 目标\n\n上线**新版本**，把 7 日留存从 38% 提到 42%。\n\n| 指标 | 现在 | 目标 |\n|---|---|---|\n| 留存 | 38% | 42% |" };
  const fillJson = JSON.stringify(fillArgs);
  const fillCut = fillJson.indexOf("提到") + 2;
  await assistantStart();
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "call-fill-1", toolName: "artifact" } });
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: fillJson.slice(0, fillCut) } });
  const live = await waitFor(evaluate, `(() => {
    const el = document.querySelector('#artifact-dock .ad-live');
    return el ? { heading: el.querySelector('h2')?.textContent, text: el.textContent, caret: !!el.querySelector('p .ad-caret'), pending: document.querySelectorAll('#artifact-dock .ad-pending').length, status: document.querySelector('#artifact-dock .av-status')?.textContent } : null;
  })()`, 5000);
  check("a section streams into place as the model writes it", !!live && live.heading === "目标" && live.text.includes("上线新版本，把 7 日留存从 38% 提到") && live.pending === 1, live);
  check("the caret follows the text being written", !!live && live.caret, live);
  check("the header names the section being written", !!live && live.status === "正在撰写「目标」…", live);
  await shot(page, "dock-streaming");

  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: fillJson.slice(fillCut) } });
  check("the rest of the section, including a table, streams in", await waitFor(evaluate, "!!document.querySelector('#artifact-dock .ad-live table')") === true);
  store.fill({ id: doc.id, section: "s1", content: fillArgs.content, toolCallId: "call-fill-1" });
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: { type: "toolCall", id: "call-fill-1", name: "artifact", arguments: fillArgs } } });
  await emit({ type: "tool_execution_start", toolCallId: "call-fill-1", toolName: "artifact", args: fillArgs });
  await emit({ type: "tool_execution_end", toolCallId: "call-fill-1", toolName: "artifact", isError: false, result: { content: [{ type: "text", text: "已写入 s1" }], details: { id: doc.id, title: "季度计划", type: "markdown", version: 2, action: "fill", section: "s1", pending: 1 } } });
  const filled = await waitFor(evaluate, `(() => {
    const dock = document.getElementById('artifact-dock');
    return !dock.querySelector('.ad-live') && dock.querySelector('.av-version-label')?.textContent === 'v2'
      ? { headings: [...dock.querySelectorAll('.ad-doc h2')].map((el) => el.textContent), pending: dock.querySelectorAll('.ad-pending').length, status: !!dock.querySelector('.av-status') }
      : null;
  })()`, 5000);
  check("the saved version replaces the live preview", !!filled && filled.headings.join() === "目标" && filled.pending === 1 && !filled.status, filled);

  console.log("closing the panel mid-run");
  await evaluate("document.querySelector('#artifact-dock [data-av-act=\"close\"]').click(), true");
  check("the close button hides the panel", await evaluate("document.getElementById('artifact-dock').hidden") === true);
  const fill2 = { action: "fill", id: doc.id, section: "s2", content: "## 风险\n\n供应商接口可能延期两周；兜底是先用旧接口灰度。" };
  await assistantStart();
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, id: "call-fill-2", toolName: "artifact" } });
  await emit({ type: "message_update", assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: JSON.stringify(fill2).slice(0, 80) } });
  await sleep(400);
  store.fill({ id: doc.id, section: "s2", content: fill2.content, toolCallId: "call-fill-2" });
  await emit({ type: "tool_execution_start", toolCallId: "call-fill-2", toolName: "artifact", args: fill2 });
  await emit({ type: "tool_execution_end", toolCallId: "call-fill-2", toolName: "artifact", isError: false, result: { content: [{ type: "text", text: "已写入 s2" }], details: { id: doc.id, title: "季度计划", type: "markdown", version: 3, action: "fill", section: "s2", pending: 0 } } });
  await emit({ type: "agent_end", messages: [] });
  check("a panel the user closed stays closed for the rest of the run", await evaluate("document.getElementById('artifact-dock').hidden") === true);
  await evaluate(`(() => {
    // 运行结束时聊天会重绘：卡片宿主可能已被移除，重新挂一个
    const host = document.getElementById("artifact-e2e-card") || document.getElementById("chat").appendChild(Object.assign(document.createElement("div"), { id: "artifact-e2e-card" }));
    host.innerHTML = artifactCardHtml({ action: "create", id: ${JSON.stringify(doc.id)}, title: "季度计划", type: "markdown", version: 3 }, "done");
    host.querySelector("[data-artifact-open]").click();
    return true;
  })()`);
  check("the chat card reopens the finished document", await waitFor(evaluate, "!document.getElementById('artifact-dock').hidden && document.querySelectorAll('#artifact-dock .ad-doc h2').length === 2 && !document.querySelector('#artifact-dock .ad-pending')") === true);
  await shot(page, "dock-finished");

  console.log("inline editing");
  await evaluate(`(() => {
    const block = [...document.querySelectorAll('#artifact-dock .ad-block.ad-editable')].find((el) => el.textContent.includes('供应商接口'));
    block.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    return true;
  })()`);
  const editor = await waitFor(evaluate, "document.querySelector('#artifact-dock .ad-editor')?.value", 3000);
  check("double-clicking a block opens it as Markdown in place", editor === "供应商接口可能延期两周；兜底是先用旧接口灰度。", editor);
  await evaluate(`(() => {
    const textarea = document.querySelector('#artifact-dock .ad-editor');
    textarea.value = '供应商接口可能延期**三周**；兜底是先用旧接口灰度。';
    textarea.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  })()`);
  await shot(page, "dock-editing");
  await evaluate("document.querySelector('#artifact-dock .ad-editor').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', metaKey: true, bubbles: true })), true");
  const saved = await waitFor(evaluate, "document.querySelector('#artifact-dock .av-version-label')?.textContent === 'v4' && !document.querySelector('#artifact-dock .ad-editor') && document.querySelector('#artifact-dock .ad-doc').textContent.includes('延期三周')", 5000);
  check("saving the block creates a new version shown in place", saved === true);
  const onDisk = store.read(doc.id);
  check("the edit is stored as the user's version and touches only that block", onDisk.artifact.versions.at(-1).author === "user" &&
    onDisk.content === "# 季度计划\n\n## 目标\n\n上线**新版本**，把 7 日留存从 38% 提到 42%。\n\n| 指标 | 现在 | 目标 |\n|---|---|---|\n| 留存 | 38% | 42% |\n\n## 风险\n\n供应商接口可能延期**三周**；兜底是先用旧接口灰度。\n", onDisk.content);
  check("the header marks the user's edit", (await evaluate("document.querySelector('#artifact-dock .av-meta').textContent")).includes("你的编辑"));
  check("the model is told about the edit before its next turn", JSON.stringify(store.takeUserEdits(sessionFile)) === JSON.stringify([{ id: doc.id, title: "季度计划", version: 4, typeLabel: "文档" }]));

  console.log("delete");
  await evaluate("WorkspaceTabs.showArtifacts(), true");
  await waitFor(evaluate, "document.querySelectorAll('#artifacts-panel .af-card').length === 4");
  await evaluate(`document.querySelector('[data-af-menu="${svg.id}"]').click(), true`);
  const menu = await waitFor(evaluate, "[...document.querySelectorAll('.af-menu [data-act]')].map((b) => b.textContent).join('|')");
  check("card menu offers the gallery actions", menu === "打开|打开来源会话|导出…|在文件管理器中显示|用默认应用打开|删除", menu);
  await evaluate("document.querySelector('.af-menu [data-act=\"delete\"]').click(), true");
  await waitFor(evaluate, "!document.getElementById('app-modal-overlay').classList.contains('hidden')");
  await evaluate("[...document.querySelectorAll('#app-modal button')].find((b) => b.textContent.trim() === '删除')?.click(), true");
  check("deleting removes the card and its tab", await waitFor(evaluate, `document.querySelectorAll('#artifacts-panel .af-card').length === 3 && ![...document.querySelectorAll('.wtab')].some((el) => el.dataset.id === 'artifact:${svg.id}')`) === true);
  check("deleted artifact is gone from disk", !fs.existsSync(path.join(AGENT_DIR, "artifacts", svg.id)));

  await evaluate("document.getElementById('artifact-e2e-card')?.remove(), true");
  page.ws.close();
  console.log(failures ? `\n${failures} check(s) failed` : "\nAll checks passed");
  process.exitCode = failures ? 1 : 0;
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
