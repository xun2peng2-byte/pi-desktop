// 打包期渲染层合并：把首屏清单里的经典脚本与样式表各合成一个文件。
// 只在打包产物里执行，dev 继续走散文件（热重载需要）。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SCRIPT_BUNDLE = "renderer.bundle.js";
const STYLE_BUNDLE = "styles.bundle.css";
const MANIFEST_SCRIPT_TAG = '<script src="renderer-script-manifest.js"></script>';
const SCRIPT_BUNDLE_TAG = `<script src="${SCRIPT_BUNDLE}"></script>`;
const STYLE_LINK_PATTERN = /^[ \t]*<link rel="stylesheet" href="([^"]+)" \/>[ \t]*\n?/gm;

function readManifest(rendererDir) {
  const manifestFile = path.join(rendererDir, "renderer-script-manifest.js");
  const context = {};
  vm.runInNewContext(fs.readFileSync(manifestFile, "utf8"), context, { filename: manifestFile });
  const files = context.PiRendererScriptManifest;
  if (!Array.isArray(files) || files.length === 0) throw new Error("渲染脚本清单为空");
  return files;
}

/** 经典脚本按清单顺序拼接：它们共享全局，不做模块改写。 */
function buildScriptBundle(rendererDir) {
  const files = readManifest(rendererDir);
  const parts = files.map((file) => {
    const target = path.resolve(rendererDir, file);
    if (!fs.existsSync(target)) throw new Error(`渲染脚本清单指向不存在的文件：${file}`);
    return `// ${file}\n${fs.readFileSync(target, "utf8")}`;
  });
  return { files, source: `"use strict";\n${parts.join("\n;\n")}\n` };
}

/** 首屏样式表按 head 中的顺序拼接：级联顺序必须保持不变。 */
function buildStyleBundle(rendererDir, html) {
  const hrefs = [...html.matchAll(STYLE_LINK_PATTERN)].map((match) => match[1]);
  if (hrefs.length === 0) throw new Error("index.html 里没有可合并的首屏样式表");
  const parts = hrefs.map((href) => {
    const target = path.resolve(rendererDir, href);
    if (!fs.existsSync(target)) throw new Error(`index.html 引用了不存在的样式表：${href}`);
    return `/* ${href} */\n${fs.readFileSync(target, "utf8")}`;
  });
  return { hrefs, source: `${parts.join("\n")}\n` };
}

/** 打包产物里的 index.html：首屏入口换成 bundle，其余（懒加载面板引用）保持原样。 */
function rewriteIndexHtml(html, scriptCount, styleCount) {
  if (!html.includes(MANIFEST_SCRIPT_TAG)) throw new Error("index.html 未引用渲染脚本清单");
  let rewritten = html.replace(MANIFEST_SCRIPT_TAG, SCRIPT_BUNDLE_TAG);
  let wroteStyleLink = false;
  rewritten = rewritten.replace(STYLE_LINK_PATTERN, (match, href) => {
    if (href === STYLE_BUNDLE) return match;
    if (wroteStyleLink) return "";
    wroteStyleLink = true;
    return `  <link rel="stylesheet" href="${STYLE_BUNDLE}" />\n`;
  });
  if (rewritten.includes('href="styles.css"')) throw new Error("index.html 首屏样式表未完成合并");
  if (scriptCount <= 0 || styleCount <= 0) throw new Error("渲染层合并结果为空");
  return rewritten;
}

function bundleRenderer({ appDir }) {
  const rendererDir = path.join(appDir, "src", "renderer");
  const htmlFile = path.join(rendererDir, "index.html");
  const html = fs.readFileSync(htmlFile, "utf8");
  const script = buildScriptBundle(rendererDir);
  const style = buildStyleBundle(rendererDir, html);
  fs.writeFileSync(path.join(rendererDir, SCRIPT_BUNDLE), script.source);
  fs.writeFileSync(path.join(rendererDir, STYLE_BUNDLE), style.source);
  fs.writeFileSync(htmlFile, rewriteIndexHtml(html, script.files.length, style.hrefs.length));
  return { scripts: script.files.length, styles: style.hrefs.length };
}

module.exports = { bundleRenderer, buildScriptBundle, buildStyleBundle, readManifest, rewriteIndexHtml, SCRIPT_BUNDLE, STYLE_BUNDLE };
