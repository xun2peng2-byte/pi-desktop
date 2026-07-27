// HTTP 更新链路冒烟测试（绿色版自更新）：
//   本地静态服务器发布 latest.json + app-<ver>.zip
//   → checkForUpdates 检出新版本（http 模式）
//   → applyUpdate 下载/解压/校验
//   → 同步执行辅助 bat（robocopy 覆盖 + 重启 exe）
//   → 校验目标目录被正确替换（/MIR 删除旧文件、/XF 保留大二进制）
// 运行：node test/http-update-smoke.js
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const { execFileSync } = require("child_process");

const updater = require("../src/main/updater");

function fail(msg) {
  console.error("[FAIL] " + msg);
  process.exit(1);
}
function ok(msg) {
  console.log("[ok] " + msg);
}
function assert(cond, msg) {
  if (!cond) fail(msg);
}

function makeZip(srcDir, zipPath) {
  const q = (p) => `'${p.replace(/'/g, "''")}'`;
  execFileSync(
    "powershell",
    ["-NoProfile", "-Command", `Compress-Archive -Path ${q(path.join(srcDir, "*"))} -DestinationPath ${q(zipPath)} -Force`],
    { stdio: "inherit" }
  );
}

function serve(dir) {
  const root = path.resolve(dir);
  const server = http.createServer((req, res) => {
    const p = path.resolve(root, "." + decodeURIComponent(req.url.split("?")[0]));
    if (!p.startsWith(root) || !fs.existsSync(p) || !fs.statSync(p).isFile()) {
      res.statusCode = 404;
      return res.end("not found");
    }
    res.end(fs.readFileSync(p));
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function main() {
  // ---- 版本比较单测 ----
  assert(updater.compareVersions("1.0.1", "1.0.0") === 1, "compareVersions 1.0.1 > 1.0.0");
  assert(updater.compareVersions("v1.0.10", "1.0.9") === 1, "compareVersions v1.0.10 > 1.0.9");
  assert(updater.compareVersions("1.0.0", "1.0.0") === 0, "compareVersions 相等");
  assert(updater.compareVersions("1.0.0", "1.0.1") === -1, "compareVersions 1.0.0 < 1.0.1");
  ok("compareVersions 单测通过");

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-upd-test-"));

  // ---- 发布侧：v9.9.9 的 app 包 + latest.json（含 update.json，模拟 pack --update 产物）----
  const pub = path.join(tmp, "pub");
  const newApp = path.join(tmp, "newapp");
  fs.mkdirSync(path.join(newApp, "src"), { recursive: true });
  fs.mkdirSync(path.join(newApp, "assets"), { recursive: true });
  fs.writeFileSync(path.join(newApp, "package.json"), JSON.stringify({ name: "pi-desktop", version: "9.9.9" }, null, 2));
  fs.writeFileSync(path.join(newApp, "src", "marker.txt"), "new version");
  fs.writeFileSync(path.join(newApp, "assets", "icon.png"), "icon"); // 真实打包 assets 必有图标（目录会进 zip）
  fs.mkdirSync(pub, { recursive: true });
  const server = await serve(pub);
  const port = server.address().port;
  const manifestUrl = `http://127.0.0.1:${port}/latest.json`;
  fs.writeFileSync(path.join(newApp, "update.json"), JSON.stringify({ manifestUrl }, null, 2));
  makeZip(newApp, path.join(pub, "app-9.9.9.zip"));
  fs.writeFileSync(
    path.join(pub, "latest.json"),
    JSON.stringify({ version: "9.9.9", url: "app-9.9.9.zip", notes: "测试更新" }, null, 2)
  );
  fs.writeFileSync(
    path.join(pub, "latest-same.json"),
    JSON.stringify({ version: "1.0.0", url: "app-9.9.9.zip" }, null, 2)
  );
  ok(`测试服务器 ${manifestUrl}`);

  // ---- 客户端侧：模拟绿色版安装目录（resources/app，非 git 仓库）----
  const appDir = path.join(tmp, "install", "resources", "app");
  fs.mkdirSync(path.join(appDir, "assets"), { recursive: true });
  fs.mkdirSync(path.join(appDir, "vendor", "pi", "dist"), { recursive: true });
  fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ name: "pi-desktop", version: "1.0.0" }, null, 2));
  fs.writeFileSync(path.join(appDir, "update.json"), JSON.stringify({ manifestUrl }, null, 2));
  fs.writeFileSync(path.join(appDir, "old-file.txt"), "should be removed by MIR");
  // 大二进制：/XF 排除 → /MIR 不应删除
  fs.writeFileSync(path.join(appDir, "assets", "pi-runtime-v0.82.1-win32-x64.tar.gz"), "fake payload");
  // 内置 pi：/XD vendor 排除 → /MIR 不应删除（走 pi 自己的更新通道）
  fs.writeFileSync(path.join(appDir, "vendor", "pi", "dist", "cli.js"), "// vendored pi");
  const dummyExe = path.join(tmp, "dummy.bat"); // 辅助脚本结尾 start 用的假 exe
  fs.writeFileSync(dummyExe, "@exit /b 0\r\n");

  try {
    // ---- 1) 检查更新：检出新版本 ----
    const status = await updater.checkForUpdates(appDir, { currentVersion: "1.0.0" });
    assert(status.mode === "http", `应为 http 模式：${JSON.stringify(status)}`);
    assert(status.behind === 1, `应检出新版本：${JSON.stringify(status)}`);
    assert(status.latestVersion === "9.9.9", "latestVersion 应为 9.9.9");
    ok(`checkForUpdates：检出新版本 v${status.latestVersion}`);

    // ---- 2) 应用更新：下载 → 解压 → 同步跑辅助脚本（pid 传不存在进程号跳过等待）----
    const result = await updater.applyUpdate(appDir, status, {
      stagingRoot: path.join(tmp, "staging"),
      exePath: dummyExe,
      pid: "999999",
      syncHelper: true,
    });
    assert(result.ok && result.http, `applyUpdate 失败：${result.error}`);
    ok("applyUpdate：" + result.steps.join("；"));

    // ---- 3) 校验目标目录已被替换 ----
    const newPkg = JSON.parse(fs.readFileSync(path.join(appDir, "package.json"), "utf8"));
    assert(newPkg.version === "9.9.9", `目标版本应为 9.9.9，实际 ${newPkg.version}`);
    assert(fs.readFileSync(path.join(appDir, "src", "marker.txt"), "utf8") === "new version", "marker.txt 内容不符");
    assert(!fs.existsSync(path.join(appDir, "old-file.txt")), "old-file.txt 应被 /MIR 删除");
    assert(
      fs.existsSync(path.join(appDir, "assets", "pi-runtime-v0.82.1-win32-x64.tar.gz")),
      "大二进制应被 /XF 保留"
    );
    assert(
      fs.readFileSync(path.join(appDir, "vendor", "pi", "dist", "cli.js"), "utf8") === "// vendored pi",
      "vendor/ 内置 pi 应被 /XD 保留"
    );
    assert(fs.existsSync(path.join(appDir, "update.json")), "update.json 应随新包保留");
    ok("目标目录替换校验通过（新文件到位 / 旧文件清除 / 大二进制保留 / vendor 保留 / update.json 保留）");

    // ---- 4) 无新版本时 behind=0 ----
    fs.writeFileSync(
      path.join(appDir, "update.json"),
      JSON.stringify({ manifestUrl: `http://127.0.0.1:${port}/latest-same.json` }, null, 2)
    );
    const same = await updater.checkForUpdates(appDir, { currentVersion: "1.0.0" });
    assert(same.mode === "http" && same.behind === 0, `应无更新：${JSON.stringify(same)}`);
    ok("checkForUpdates：同版本不提示更新");

    console.log("\nHTTP 更新链路冒烟测试全部通过 ✓");
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

main().catch((err) => fail(err && err.stack ? String(err.stack) : String(err)));
