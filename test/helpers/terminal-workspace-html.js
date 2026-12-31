"use strict";

// 测试页使用 file://，将生产环境懒加载的 ES 模块和它的相对导入打包成一个脚本。
let html;
module.exports = function terminalWorkspaceHtml() {
  if (!html) {
    const { outputFiles } = require("esbuild").buildSync({
      stdin: {
        contents: 'import workspace from "./terminal-workspace.js"; window.TerminalWorkspace = workspace;',
        resolveDir: require("node:path").resolve(__dirname, "../../src/renderer"),
      },
      bundle: true, write: false, format: "iife",
    });
    html = `<script src="data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString("base64")}"></script>`;
  }
  return html;
};
