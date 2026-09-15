"use strict";

// 手机远程页与桌面渲染进程共用同一份 Markdown 渲染与思考过滤逻辑。
// 桌面的 src/renderer/*.js 是唯一真源，这里把它生成到手机站点目录；
// test/remote-assets-sync.test.js 会守住两边不再各自演化。
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");
const SOURCE_DIR = path.join(ROOT, "src", "renderer");
const TARGET_DIR = path.join(ROOT, "deploy", "pi-desktop-site", "site", "remote");

const BANNER = "// 由 tools/sync-remote-assets.js 从 src/renderer/ 生成，请勿直接编辑。\n";

const ASSETS = [
  { file: "markdown.js", append: "" },
  // 图标表自己就挂在 window.PiToolIcons 上，手机页直接取用，不需要额外别名。
  { file: "tool-icons.js", append: "" },
  {
    file: "thinking-filter.js",
    // 手机页用自己的全局名引用同一套过滤逻辑。
    append: '\nif (typeof window !== "undefined") window.PiRemoteThinkingFilter = thinkingFilterApi;\n',
  },
];

/** 生成物统一用 LF 落地：桌面仓库在 Windows 上 autocrlf 会把工作区文件转成 CRLF，
 *  不做归一化时同一份源在不同平台上生成出不同字节，测试在某些机器上必然报错。 */
function normalizeEol(text) {
  return String(text).replace(/\r\n/g, "\n");
}

function build(asset) {
  const source = normalizeEol(fs.readFileSync(path.join(SOURCE_DIR, asset.file), "utf8"));
  return `${BANNER}${source}${asset.append}`;
}

function sync({ check = false } = {}) {
  const stale = [];
  for (const asset of ASSETS) {
    const target = path.join(TARGET_DIR, asset.file);
    const wanted = build(asset);
    const current = fs.existsSync(target) ? normalizeEol(fs.readFileSync(target, "utf8")) : "";
    if (current === wanted) continue;
    stale.push(asset.file);
    if (!check) fs.writeFileSync(target, wanted);
  }
  return stale;
}

if (require.main === module) {
  const check = process.argv.includes("--check");
  const stale = sync({ check });
  if (!stale.length) {
    process.stdout.write("手机远程页共享资源已是最新\n");
  } else if (check) {
    process.stderr.write(`手机远程页共享资源已过期：${stale.join(", ")}\n请运行 node tools/sync-remote-assets.js\n`);
    process.exitCode = 1;
  } else {
    process.stdout.write(`已更新：${stale.join(", ")}\n`);
  }
}

module.exports = { sync, build, normalizeEol, ASSETS, BANNER, SOURCE_DIR, TARGET_DIR };
