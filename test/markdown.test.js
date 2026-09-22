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
  const labeled = markdown.render("```js\nconst copied = true;\n```");

  assert.match(plain, /<pre class="code-block code-block-plain">/);
  assert.match(plain, /class="code-actions" role="toolbar" aria-label="代码块操作"/);
  assert.match(plain, /<button type="button" data-copy data-tip="复制内容" aria-label="复制内容"><svg/);
  assert.doesNotMatch(plain, />复制<\/button>/);
  assert.match(labeled, /<pre class="code-block">/);
  assert.match(labeled, /<span class="code-language">js<\/span>/);
});
