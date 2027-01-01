"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

function loadMarkdown() {
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "markdown.js"), "utf8");
  const context = { URL, window: {} };
  vm.runInNewContext(source, context, { filename: "markdown.js" });
  return context.window.Markdown;
}

test("file-like inline code starts as inert code pending disk validation", () => {
  const html = loadMarkdown().render("Open `hospital-quote.docx` and `E:\\\\output\\preview.customext`.");

  assert.match(html, /<code class="file-ref-candidate" data-file-path="hospital-quote\.docx">/);
  assert.match(html, /data-file-path="E:\\\\output\\preview\.customext"/);
  assert.doesNotMatch(html, /<a class="file-chip"/);
});

test("field names and versions remain ordinary non-clickable inline code", () => {
  const html = loadMarkdown().render("Fields: `customer.status`, `user.permissions`, `release.1.5.2`.");

  assert.match(html, /<code>customer\.status<\/code>/);
  assert.match(html, /<code>user\.permissions<\/code>/);
  assert.match(html, /<code>release\.1\.5\.2<\/code>/);
  assert.doesNotMatch(html, /data-file-path=/);
  assert.doesNotMatch(html, /file-chip/);
});

test("explicit local markdown links remain inert until validation", () => {
  const html = loadMarkdown().render("[Preview](output/preview.pdf)");

  assert.match(html, /<code class="file-ref-candidate" data-file-path="output\/preview\.pdf">/);
  assert.doesNotMatch(html, /<a class="file-chip"/);
});

test("angle-bracket local links support absolute paths containing spaces", () => {
  const html = loadMarkdown().render(
    "[Rules](</Users/mac/Library/Application Support/pi-desktop/empty-project/rules.yaml>) and " +
      "[Log](</tmp/Run Logs/output.log>)"
  );

  assert.match(
    html,
    /<code class="file-ref-candidate" data-file-path="\/Users\/mac\/Library\/Application Support\/pi-desktop\/empty-project\/rules\.yaml">/
  );
  assert.match(html, /<span class="file-chip-name">Rules<\/span>/);
  assert.match(html, /data-file-path="\/tmp\/Run Logs\/output\.log"/);
  assert.equal((html.match(/class="file-ref-candidate"/g) || []).length, 2);
  assert.doesNotMatch(html, /\]\(&lt;/);
});

test("source file references with line locations remain file candidates", () => {
  const html = loadMarkdown().render("Check `src/renderer/app.js:42:7` and `README.md#L12-L18`.");

  assert.match(html, /data-file-path="src\/renderer\/app\.js:42:7"/);
  assert.match(html, /data-file-path="README\.md#L12-L18"/);
  assert.doesNotMatch(html, /<button class="file-chip"/);
});

test("cached rendering preserves the exact safe markdown output", () => {
  const markdown = loadMarkdown();
  const source = "## Result\n\nOpen `src/main/main.js` and **verify** it.";

  assert.equal(markdown.renderCached(source), markdown.render(source));
  assert.equal(markdown.renderCached(source), markdown.render(source));
});

test("bare external links use a compact label without changing the destination", () => {
  const html = loadMarkdown().render(
    "参考：https://github.com/BrotatoMods/Brotato-ContentLoader?tab=readme-ov-file。"
  );

  assert.match(html, /class="external-link"/);
  assert.match(html, /href="https:\/\/github\.com\/BrotatoMods\/Brotato-ContentLoader\?tab=readme-ov-file"/);
  assert.match(html, /<span class="external-link-label">github\.com › BrotatoMods\/Brotato-ContentLoader<\/span>/);
  assert.match(html, /<\/a>。<\/p>/);
  assert.doesNotMatch(html, />https:\/\/github\.com/);
});

test("named external links keep their authored label and receive the link treatment", () => {
  const html = loadMarkdown().render("[Create a model response](https://platform.openai.com/docs/api-reference/responses)");

  assert.match(html, /class="external-link"/);
  assert.match(html, /<span class="external-link-label">Create a model response<\/span>/);
});

test("fenced content renders as a copyable card with an extensible action toolbar", () => {
  const markdown = loadMarkdown();
  const plain = markdown.render("```\nHP = 0x12345678\n```");
  const labeled = markdown.render("```js\nconst copied = true;\nconst second = 2;\n```");

  assert.match(plain, /<pre class="code-block code-block-plain" data-code-lines="1">/);
  assert.match(plain, /class="code-actions" role="toolbar" aria-label="代码块操作"/);
  assert.match(plain, /<button type="button" data-wrap-code data-tip="自动换行" aria-label="自动换行" aria-pressed="false"><svg/);
  assert.match(plain, /<button type="button" data-copy data-tip="复制内容" aria-label="复制内容"><svg/);
  assert.doesNotMatch(plain, />复制<\/button>/);
  assert.match(labeled, /<pre class="code-block" data-code-lines="2">/);
  assert.match(labeled, /<span class="code-language">js<\/span>/);
});

test("a plain fence holding only a file path becomes a file candidate inside the code card", () => {
  const markdown = loadMarkdown();
  const html = markdown.render("```\n/Users/mac/Downloads/work/out/app-signed.apk\n```");

  assert.match(html, /<pre class="code-block code-block-plain code-block-file" data-code-lines="1">/);
  assert.doesNotMatch(html, /data-wrap-code/);
  assert.match(
    html,
    /<code><code class="file-ref-candidate" data-file-path="\/Users\/mac\/Downloads\/work\/out\/app-signed\.apk"><svg[\s\S]*<span class="file-chip-name">\/Users\/mac\/Downloads\/work\/out\/app-signed\.apk<\/span><\/code><\/code>/
  );
  assert.match(html, /data-copy/, "复制键仍复制整段路径");
  assert.match(markdown.render("```text\nC:\\out\\a & b.zip\n```"), /data-file-path="C:\\out\\a &amp; b\.zip"/);

  for (const source of [
    "```bash\nadb install -r /Users/mac/out/app.apk\n```",
    "```bash\n/Users/mac/out/build.sh\n```",
    "```\n/Users/mac/out/a.apk\n/Users/mac/out/b.apk\n```",
    "```\nHP = 0x12345678\n```",
    "```\n/Users/mac/out/app.apk",
  ]) {
    assert.doesNotMatch(markdown.render(source), /file-ref-candidate|code-block-file/, source);
  }
});

test("shell fences get a run action only after the desktop opts in and the fence is closed", () => {
  const markdown = loadMarkdown();
  const source = "```bash\nnpm run dev\n```\n\n```js\nconsole.log(1)\n```\n\n```bash\nnpm te";

  assert.doesNotMatch(markdown.render(source), /data-run-code/, "手机远程页与文件预览没有本机终端");
  markdown.configure({ runShell: "posix" });
  const html = markdown.render(source);
  assert.equal((html.match(/data-run-code/g) || []).length, 1, "只有已闭合的 bash 围栏可运行");
  assert.match(html, /<button type="button" data-run-code data-tip="在终端中运行" aria-label="在终端中运行"><svg/);
  assert.doesNotMatch(markdown.render("```powershell\nGet-ChildItem\n```"), /data-run-code/);
  assert.doesNotMatch(markdown.render("```bash\n\n```"), /data-run-code/);

  markdown.configure({ runShell: "windows" });
  assert.match(markdown.render("```powershell\nGet-ChildItem\n```"), /data-run-code/);
  assert.doesNotMatch(markdown.render("```zsh\nls\n```"), /data-run-code/);
});

test("console transcripts run only their prompted command lines", () => {
  const { commandText } = loadMarkdown();

  assert.equal(commandText("$ npm install\nadded 3 packages\n$ npm test\n"), "npm install\nnpm test");
  assert.equal(commandText("cd app\nnpm start\n\n"), "cd app\nnpm start");
  assert.equal(commandText("cat <<'EOF' > a.txt\n  indented\nEOF\n"), "cat <<'EOF' > a.txt\n  indented\nEOF");
});

test("local dev addresses without a scheme open over http and keep their port in the label", () => {
  const html = loadMarkdown().render("打开 localhost:5173/docs。也可以访问 127.0.0.1:8000，或者 http://localhost:3000/ 。");

  assert.match(html, /href="http:\/\/localhost:5173\/docs"/);
  assert.match(html, /<span class="external-link-label">localhost:5173 › docs<\/span><\/a>。也可以/);
  assert.match(html, /href="http:\/\/127\.0\.0\.1:8000"/);
  assert.match(html, /href="http:\/\/localhost:3000\/"/);
  assert.match(html, /<span class="external-link-label">localhost:3000<\/span>/);
  assert.doesNotMatch(html, /localhost:3000\/ 。"/);
});

test("bare links stop at full-width punctuation instead of swallowing the next sentence", () => {
  const html = loadMarkdown().render("服务已启动：http://localhost:3000，然后刷新页面。");

  assert.match(html, /href="http:\/\/localhost:3000"/);
  assert.match(html, /<\/a>，然后刷新页面。<\/p>/);
});

test("inline code that is exactly a web address becomes a link and keeps code styling", () => {
  const html = loadMarkdown().render("访问 `http://127.0.0.1:8000/a?b=1&c=2`、`localhost:5173`，配置项 `server.port` 保持不变。");

  assert.match(html, /<a class="code-link" href="http:\/\/127\.0\.0\.1:8000\/a\?b=1&amp;c=2"[^>]*><code>http:\/\/127\.0\.0\.1:8000\/a\?b=1&amp;c=2<\/code><\/a>/);
  assert.match(html, /<a class="code-link" href="http:\/\/localhost:5173"[^>]*><code>localhost:5173<\/code><\/a>/);
  assert.match(html, /<code>server\.port<\/code>/);
});

test("editable markdown keeps semantic formatting without chat decorations", () => {
  const markdown = loadMarkdown();
  markdown.configure({ runShell: "posix" });
  const source = [
    "# WebRTC", "", "**重点** 和 `README.md`、`http://localhost:3000`。", "",
    "[文档](https://example.com/docs)", "", "https://example.com/long/path", "",
    "> - 项目", "", "```bash", "npm test", "```", "", "```", "README.md", "```",
  ].join("\n");
  const html = markdown.render(source, { editable: true });
  assert.match(html, /<h1>WebRTC<\/h1>/);
  assert.match(html, /<strong>重点<\/strong>/);
  assert.match(html, /<code>README\.md<\/code>/);
  assert.match(html, /<code>http:\/\/localhost:3000<\/code>/);
  assert.match(html, /<a href="https:\/\/example\.com\/docs">文档<\/a>/);
  assert.match(html, /<p>https:\/\/example\.com\/long\/path<\/p>/);
  assert.match(html, /<blockquote><ul><li>项目<\/li><\/ul><\/blockquote>/);
  assert.match(html, /<pre><code class="language-bash">npm test<\/code><\/pre>/);
  assert.match(html, /<pre><code>README\.md<\/code><\/pre>/);
  assert.doesNotMatch(html, /code-header|file-ref|external-link|code-link|<button|<svg/);
  assert.match(markdown.render(source), /code-header/, "普通聊天渲染不受编辑模式影响");
});
