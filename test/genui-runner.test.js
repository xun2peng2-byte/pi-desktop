"use strict";

// 沙箱启动脚本的 CSP 哈希必须与浏览器真正执行的脚本文本一致：
// HTML 解析会先把 CRLF 归一成 LF，CRLF 检出（Windows）下若不归一，哈希对不上，
// 启动脚本被拦，pi-genui://runner/ 永远发不出 ready，整个智能界面退化成静态兜底。
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { buildRunnerPage } = require("../src/main/genui/runner");

test("智能界面沙箱的 CSP 哈希匹配浏览器解析后的脚本文本", () => {
  const { html, csp } = buildRunnerPage();
  const match = html.match(/<head>[\s\S]*?<script>([\s\S]*?)<\/script>/);
  assert.ok(match, "运行页应当包含内联启动脚本");
  const served = match[1].replace(/\r\n?/g, "\n");
  const hash = crypto.createHash("sha256").update(served, "utf8").digest("base64");
  assert.ok(csp.includes(`script-src 'sha256-${hash}'`), `CSP 缺少脚本哈希 ${hash}：${csp}`);
});
