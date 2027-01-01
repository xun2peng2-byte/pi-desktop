// 打包期渲染层合并：把首屏清单里的经典脚本与样式表各合成一个文件。
// 只在打包产物里执行，dev 继续走散文件（热重载需要）。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const SCRIPT_BUNDLE = "renderer.bundle.js";
const STYLE_BUNDLE = "styles.bundle.css";

function loadEsbuild() {
  if (process.env.PI_ESBUILD_MODULE) return require(process.env.PI_ESBUILD_MODULE);
  try {
    return require("esbuild");
  } catch (error) {
    const fast = path.join(__dirname, "..", ".fast-esbuild", "node_modules", "esbuild");
    if (fs.existsSync(fast)) return require(fast);
    throw error;
  }
}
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

const REFERENCE_FILE_PATTERN = /\.(?:[cm]?js|ts|html|css)$/;

function listReferenceFiles(dir, output = []) {
  if (!fs.existsSync(dir)) return output;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const target = path.join(dir, entry.name);
    if (entry.isDirectory()) listReferenceFiles(target, output);
    else if (REFERENCE_FILE_PATTERN.test(entry.name)) output.push(target);
  }
  return output;
}

const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** 注释里提到文件名（「app.js 注入上下文」）不算运行时引用：去掉整行与行尾的 // 注释、JSDoc 续行与 CSS 块注释。 */
function stripComments(file, text) {
  const withoutBlocks = file.endsWith(".css") ? text.replace(/\/\*[\s\S]*?\*\//g, "") : text;
  return withoutBlocks
    .split(/\r?\n/)
    .filter((line) => !/^\s*(?:\/\/|\*|\/\*)/.test(line))
    .map((line) => line.replace(/(^|\s)\/\/\s.*$/, ""))
    .join("\n");
}

/**
 * 已并入 bundle 的散文件删掉，生产包里不再存两份。
 * 运行时仍按路径加载的必须保留：主进程 require("../renderer/x")、其他页面 <script src="x.js">、
 * 按文件名拼路径读取等。判定从宽：src/ 下任何其他文件提到它的文件名就保留，宁可多留不误删。
 */
function removeBundledSources(appDir, rendererDir, files) {
  const candidates = [...new Set(files.map((file) => path.resolve(rendererDir, file)))]
    .filter((file) => path.dirname(file) === rendererDir && fs.existsSync(file));
  const skip = new Set([
    ...candidates,
    path.join(rendererDir, SCRIPT_BUNDLE),
    path.join(rendererDir, STYLE_BUNDLE),
    path.join(rendererDir, "renderer-script-manifest.js"),
  ]);
  const corpus = listReferenceFiles(path.join(appDir, "src"))
    .filter((file) => !skip.has(file))
    .map((file) => stripComments(file, fs.readFileSync(file, "utf8")))
    .join("\n");
  const kept = [];
  let removed = 0;
  let removedBytes = 0;
  for (const file of candidates) {
    const name = path.basename(file);
    const stem = name.replace(/\.[^.]+$/, "");
    const referenced = new RegExp(`(?<![\\w.-])${escapeRegExp(name)}(?![\\w-])|renderer/${escapeRegExp(stem)}(?![\\w-])`);
    if (referenced.test(corpus)) {
      kept.push(name);
      continue;
    }
    removedBytes += fs.statSync(file).size;
    fs.rmSync(file);
    removed += 1;
  }
  return { kept, removed, removedBytes };
}

function bundleWorkbench(rendererDir, minify) {
  const dir = path.join(rendererDir, "workbench");
  if (!fs.existsSync(dir)) return;
  const entryPoints = fs.readdirSync(dir).filter(name => name.endsWith(".mjs") && name !== "ui.mjs")
    .map(name => path.join(dir, name));
  if (!entryPoints.length) return;
  loadEsbuild().buildSync({ entryPoints, bundle: true, splitting: true, format: "esm", target: "chrome120",
    charset: "utf8", minify, allowOverwrite: true, outdir: dir, chunkNames: "shared/[name]-[hash]",
    outExtension: { ".js": ".mjs" } });
}

function bundleRenderer({ appDir, minify = false }) {
  const rendererDir = path.join(appDir, "src", "renderer");
  const htmlFile = path.join(rendererDir, "index.html");
  const html = fs.readFileSync(htmlFile, "utf8");
  bundleWorkbench(rendererDir, minify);
  const script = buildScriptBundle(rendererDir);
  const style = buildStyleBundle(rendererDir, html);
  if (minify) {
    // 经典脚本共享顶层绑定，按原格式压缩，保留供懒加载脚本使用的全局名称。
    const { transformSync } = loadEsbuild();
    const options = { minify: true, target: "chrome120", charset: "utf8", legalComments: "inline" };
    script.source = transformSync(script.source, { ...options, loader: "js" }).code;
    style.source = transformSync(style.source, { ...options, loader: "css" }).code;
  }
  fs.writeFileSync(path.join(rendererDir, SCRIPT_BUNDLE), script.source);
  fs.writeFileSync(path.join(rendererDir, STYLE_BUNDLE), style.source);
  fs.writeFileSync(htmlFile, rewriteIndexHtml(html, script.files.length, style.hrefs.length));
  const cleanup = removeBundledSources(appDir, rendererDir, [...script.files, ...style.hrefs]);
  return { scripts: script.files.length, styles: style.hrefs.length, ...cleanup };
}

module.exports = {
  bundleRenderer,
  buildScriptBundle,
  buildStyleBundle,
  readManifest,
  removeBundledSources,
  rewriteIndexHtml,
  SCRIPT_BUNDLE,
  STYLE_BUNDLE,
};
