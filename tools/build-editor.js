"use strict";

// 侧栏编辑器的构建脚本：把 CodeMirror 6 的 ESM 依赖打成渲染层能直接用 <script> 加载的经典脚本。
//   node tools/build-editor.js
// 产物 assets/editor/pi-editor.js 随仓库提交，运行时只加载这一个文件。
// 升级编辑器依赖后，重新构建并更新同目录的第三方许可文件。

const path = require("node:path");
const esbuild = require("esbuild");

const ROOT = path.join(__dirname, "..");
const ENTRY = path.join(ROOT, "assets", "editor", "pi-editor.entry.js");
const OUTPUT = path.join(ROOT, "assets", "editor", "pi-editor.js");

async function build() {
  const result = await esbuild.build({
    entryPoints: [ENTRY],
    outfile: OUTPUT,
    bundle: true,
    minify: true,
    format: "iife",
    target: "chrome120",
    // 将多行模板字符串内的空白保留为转义字符。
    supported: { "template-literal": false },
    legalComments: "none",
    metafile: true,
    logLevel: "warning",
  });
  const bytes = Object.values(result.metafile.outputs)[0].bytes;
  console.log(`已生成 ${path.relative(ROOT, OUTPUT)}（${(bytes / 1024).toFixed(0)} KB）`);
}

build().catch((error) => {
  console.error(error);
  process.exit(1);
});
