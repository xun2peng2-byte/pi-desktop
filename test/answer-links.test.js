"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const vm = require("node:vm");
const { pathToFileURL } = require("node:url");
const { resolveChatFile } = require("../src/main/chat-files");
const { collectTurnOutputs, collectChangedFiles, createFileChangeCollector } = require("../src/renderer/turn-summary");
const { CodexTurn } = require("../src/main/codex-turn");
const { AGENT_GUIDANCE, ANSWER_GUIDANCE } = require("../src/main/agent-guidance");
const window = {};
vm.runInNewContext(fs.readFileSync(path.resolve(__dirname, "../src/renderer/markdown.js"), "utf8"), { window, URL });
const { Markdown } = window;
Markdown.configure({ chatImages: true });

test("总结规则要求说明用途、验证和限制", () => {
  assert(AGENT_GUIDANCE.some((text) => text.includes(ANSWER_GUIDANCE)));
  assert.match(ANSWER_GUIDANCE, /中间产物/);
  assert.match(ANSWER_GUIDANCE, /未验证/);
});

test("网页保留描述、下划线、括号与查询参数，中文标点不进入目标", () => {
  const dest = "https://example.org/__guide__/reader_(v2)?lang=zh&v=full";
  const html = Markdown.render(`[使用说明](${dest})。参阅：${dest}。`);
  assert.equal(html.split(`href="${dest.replace("&", "&amp;")}"`).length, 3);
  assert.match(html, />使用说明<\/span>/);
  assert.doesNotMatch(html, /<strong>/);
  assert.match(Markdown.render("文档：[说明](https://example.org/a", { streaming: true }), /文档：说明<\/p>/);
  for (const url of ["javascript:alert(1)", "data:text/html,m", "https://", "file://server/a.txt", "//host/data.png"]) {
    assert.doesNotMatch(Markdown.render(`[不可用](${url})`), /href=|data-file-path|onclick/);
  }
});

test("文件链接与代码引用不会把行号、目录分隔符和中文标点混在一起", () => {
  const html = Markdown.render("文件：D:\\项目\\a.js:12:4，见 D:/x/__dir__/a.ts#L2-L9。\n\n[说明](<D:/a (v2)/x.md>)");
  for (const p of ["D:\\项目\\a.js:12:4", "D:/x/__dir__/a.ts#L2-L9", "D:/a (v2)/x.md"]) {
    assert(html.includes(`data-file-path="${p}"`), html);
  }
  const inert = Markdown.fileReference('a.txt" title="b', '<img src="x">');
  assert.doesNotMatch(inert, /<img| title="b/);
  assert.match(inert, /&lt;img/);
});

test("本地链接解析相对路径、文件 URL 与行号，原名存在时不二次解码", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ref-"));
  const file = path.join(dir, "示例 文件.txt");
  const literal = path.join(dir, "示例%20文件.txt");
  fs.writeFileSync(file, "test");
  t.after(() => { for (const p of [literal, file]) if (fs.existsSync(p)) fs.unlinkSync(p); fs.rmdirSync(dir); });
  for (const [p, line, column] of [
    ["示例%20文件.txt:7:2",7,2], [pathToFileURL(file).href + "#L3-L6",3,null],
    ["示例 文件.txt#L12-L13",12,null], [encodeURI(file.replace(/\\/g, "/")) + "#L13",13,null],
  ]) {
    const info = await resolveChatFile(p, dir);
    assert.deepEqual([info.resolved, info.line, info.column, info.exists], [file, line, column, true]);
  }
  fs.writeFileSync(literal, "literal");
  assert.equal((await resolveChatFile(path.basename(literal), dir)).resolved, literal);
  assert.equal((await resolveChatFile("missing.txt", dir)).exists, false);
});

test("中间文件只采集明确链接、工具产物和输出文件，去重并排除终稿、代码、失败与读取", () => {
  const progress = Markdown.localLinks([
    "[设计图](<outputs/图 (2).png>)", "![预览](D:/Project/final.png)", "[网页](https://example.org/a.md)",
    "[源码](a.ts)", "\x60[示例](fake.docx)\x60", "\x60\x60\x60md", "[示例](b.md)", "\x60\x60\x60",
  ].join("\n"));
  assert.equal(progress.length, 3);
  const make = (name, artifactPath, status = "done", extra = {}) => ({ kind:"tool", name, status, details:{ artifactPath, ...extra } });
  const blocks = [{ kind: "activity", items: [
    make("browser", "d:\\project\\outputs\\图 (2).png"), make("browser", "bad.png", "error"),
    make("read", "read.png"), make("window_debug", "win.png"), make("browser", "trace.zip", "done", { action:"trace_start" }),
    make("browser", undefined, "done", { result: { artifacts: [{ path: "ok.zip" }] } }),
    { ...make("browser", "cancelled.png"), cancelled: true },
    make("bash", "do-not-infer.txt"), make("browser", "https://example.org/file"),
  ] }];
  const files = [{path:"outputs/draft.docx"}, {path:"outputs/old.md",status:"deleted"}, {path:"src/index.js"}, {path:"README.md"}];
  const outputs = collectTurnOutputs({cwd:"D:/Project", progress, files, blocks, delivered:["./final.png"]});
  assert.deepEqual(outputs.map(o=>o.label),["设计图","win.png","ok.zip","draft.docx"]);
});

test("同一项目中混用绝对与相对路径只列一个文件，保留逐次差异", () => {
  const edit = path => ({kind:"tool", name:"edit", status:"done", args:{path,oldText:"a",newText:"b\nc"}});
  const files = collectChangedFiles([edit("src/demo.ts"),edit("D:\\Project\\src\\DEMO.ts")], "d:/project");
  assert.equal(files.length, 1);
  assert.deepEqual([files[0].add,files[0].del,files[0].diffs.length], [4,2,2]);
});

test("Codex 工具开始时还没有差异，完成后统计与历史回放匹配", () => {
  const messages = [], events = [];
  const turn = new CodexTurn({session:{ message: (m) => messages.push(m) }, emit: (e) => events.push(e), id:"turn"});
  const item = { type:"fileChange", id:"one", changes:[] };
  turn.notify("item/started", { item });
  turn.notify("item/completed", { item:{...item, status:"completed",changes:[{path:"old.js", kind:{type:"update", movePath:"new.js"}, diff:"@@ -1 +1 @@\n-a\n+b"}]} });
  const result = events.find(e => e.type === "tool_execution_end").result;
  const files = collectChangedFiles([{kind:"tool",name:"apply_patch",status:"done",details:result.details}]);
  const collector = createFileChangeCollector();
  messages.forEach(m=>collector.accept(m));
  assert.deepEqual(collector.records()[0].files,files);
  assert.deepEqual([files[0].status, files[0].path, files[0].fromPath,files[0].add,files[0].del],["renamed","new.js","old.js",1,1]);
});
