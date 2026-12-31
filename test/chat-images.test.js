"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const vm = require("node:vm");
const os = require("node:os");
const { fileURLToPath, pathToFileURL } = require("node:url");
const { createFilePreviewService, registerFilePreviewIpc } = require("../src/main/file-preview");
const { resolveChatFile } = require("../src/main/chat-files");

function markdown() {
  const window = {};
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/renderer/markdown.js"), "utf8"), {window, URL});
  window.Markdown.configure({chatImages:true});
  return window.Markdown;
}

test("Markdown 图片保留中文、下划线、空格、嵌套括号、方括号外的说明与正常链接", () => {
  const md = markdown();
  const text = [
    "![效果](<D:/图 片/__raw__/(a(1)).png>)",
    '![](./assets/_x_/a.jpg "标题")',
    "![附件](file:///D:/a%20b.png)",
    "[文件夹](<D:/图 片/__raw__>) · [**原图**](<D:/图 片/__raw__/(a(1)).png>)",
  ].join("\n\n");
  const html = md.renderCached(text);
  assert.equal((html.match(/<pi-chat-image /g) || []).length, 3);
  assert.match(html, /data-src="D:\/图 片\/__raw__\/\(a\(1\)\).png"/);
  assert.match(html, /data-src=".\/assets\/_x_\/a.jpg"/);
  assert.match(html, /data-src="file:\/\/\/D:\/a%20b.png"/);
  assert.match(html, /data-file-path="D:\/图 片\/__raw__"/);
  assert.match(html, /<strong>原图<\/strong>/);
  assert.doesNotMatch(html, /<img/);
  assert.doesNotMatch(md.render(text, {editable:true}), /pi-chat-image/);
  md.configure({});
  assert.doesNotMatch(md.renderCached(text), /pi-chat-image/);
});

test("图片语法不会修改示例代码、激活脚本、加载网络共享或直接发出请求", () => {
  const md = markdown();
  const examples = ["\x60![a](file.png)\x60", "\x60\x60\x60md\n![a](file.png)\n\x60\x60\x60",
    "![a](javascript:alert(1))", "![b](data:text/html;base64,QQ==)", "![a](//server/share/x.png)",
    "![a](\\\\server\\share\\x.png)", "![a](data:image/svg+xml;base64,QQ==)", "![a](report.p"];
  for (const input of examples) assert.doesNotMatch(md.render(input), /<img|pi-chat-image|href=/);
  const remote = md.render('![x" onclick="1](https://img.example/a.png?x=1&y=2)');
  assert.match(remote,/data-src="https:\/\/img.example\/a.png\?x=1&amp;y=2"/);
  assert.doesNotMatch(remote, /<img| onclick="|<script/);
  assert.match(md.render("![a](data:image/png;base64,YQ==)"),/pi-chat-image/);
});

test("编号分段和有序无序混排", () => {
  const md = markdown();
  assert.equal(md.render("3. 第一层\n   - 第二层\n     1. 第三层\n4. 继续"),
    '<ol start="3"><li>第一层<ul><li>第二层<ol><li>第三层</li></ol></li></ul></li><li>继续</li></ol>');
});

test("图片尚未闭合时不暴露流式路径，代码块保持原样", () => {
  const md = markdown();
  const partial = "![界面截图](D:/work/part";
  assert.equal(md.render(partial, { streaming: true }), "<p>界面截图</p>");
  assert.match(md.render(partial + ".png)", {streaming: true}), /pi-chat-image/);
  assert.equal(md.render(partial), "<p>" + partial + "</p>");
  assert.match(md.render("```md\n" + partial, {streaming: true}), /D:\/work\/part/);
});

test("只读图片预览限制文件、格式、大小并独立回收，不影响同名预览和侧栏", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(),"chat-image-test-"));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const target = path.join(dir,"图 片 (x).png");
  fs.writeFileSync(target,"PNG");
  fs.writeFileSync(path.join(dir, "other.png"),"other");
  fs.writeFileSync(path.join(dir,"foo.txt"),"text");
  const big = path.join(dir,"big.png");
  fs.writeFileSync(big,"");
  fs.truncateSync(big, 33 * 1024 * 1024);
  const handlers = new Map();
  const service = createFilePreviewService({fs,path});
  const lookups = [];
  registerFilePreviewIpc({service,ipcMain:{handle:(name,fn)=>handlers.set(name,fn)},resolveTarget:async(payload)=>{
    lookups.push(payload.path);
    const info=await resolveChatFile(payload.path,payload.cwd);
    return info.exists ? {info} : {result:{ok:false}};
  }});
  const event = {sender:{id:17}};
  const preview = (file)=>handlers.get("files:previewChatImage")(event,{path:file,cwd:dir});
  const handle = service.createProtocolHandler({fetch:async(url)=>new Response(fs.readFileSync(fileURLToPath(url)))});
  const dock = service.register(target,17);
  const a = await preview(pathToFileURL(target).href);
  const b = await preview("图%20片%20(x).png");
  assert.equal(a.kind,"image");
  assert.equal(b.kind,"image");
  assert.equal(new Set([a.token,b.token,dock]).size,3);
  assert.equal((await service.write(a.token,"unexpected",null)).ok,false);
  assert.equal(await (await handle(new Request(a.url))).text(),"PNG");
  assert.equal((await handle(new Request(new URL("other.png",a.url)))).status,403);
  service.release(a.token,17);
  assert.equal((await handle(new Request(a.url))).status,404);
  assert.equal((await handle(new Request(b.url))).status,200);
  assert.equal((await service.describe(dock)).ok,true);
  lookups.length=0;
  for(const file of ["https://x/abc.png", "file://s/foo.png", "\\\\server\\public\\a.png", "foo.txt", "pi-preview://foo/a.jpg"]) {
    assert.equal((await preview(file)).ok,false);
  }
  assert.deepEqual(lookups,[]);
  assert.equal((await preview("big.png")).ok,false);
  assert.equal((await preview("gone.png")).ok,false);
  service.clearOwner(17);
  assert.equal((await handle(new Request(b.url))).status,404);
});
