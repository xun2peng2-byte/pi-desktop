// pi-desktop 一键发版：打包 → 生成增量更新包 →（可选编译引导安装程序）→ 上传发布。
//
// 用法：
//   pnpm release -- --notes="更新说明"
//   node tools/release.js --set-latest --notes="更新说明"
//   node tools/release.js --skip-pack --dry-run
//
// 默认会生成一键安装程序；仅在排障时使用 --no-installer 跳过。
// 版本号默认读取 package.json，发版前应先在 package.json 中升级版本。
//
// 说明：
//   1. 调用 tools/pack.js --update --zip 产出：
//      - release/<name>-<platform>-<arch>.zip   完整绿色包（新用户下载）
//      - release/update/app-<version>.zip        增量更新包（客户端自动更新）
//   2. --installer 时调用 Inno Setup（tools/installer/pi-desktop.iss）编译
//      一键引导安装程序 release/installer/pi-desktop-setup-<version>.exe 并一并上传；
//      安装包文件名带 -setup 后缀，服务端按安装程序登记。
//   3. 上传走 pi_service 的发版脚本通道（经网关），优先使用 X-OPS-TOKEN；
//      未配置运维密钥时回退到平台管理员账号登录。
//
// 配置（环境变量或不入库的 tools/release.config.json）：
//   PI_RELEASE_GATEWAY   网关地址，默认 http://192.168.186.168:9000
//   PI_RELEASE_OPS_TOKEN pi_service 的 OPS_UPLOAD_TOKEN（推荐，适合非交互发版）
//   PI_RELEASE_USER      平台账号（OPS token 未配置时使用）
//   PI_RELEASE_PASS      平台密码（也可运行后按提示输入）
//   PI_UPDATE_URL        latest.json 公网地址，默认 <网关>/pi/pi-desktop/update/latest.json
"use strict";

const fs = require("fs");
const os = require("os");
const path = require("path");
const http = require("http");
const https = require("https");
const readline = require("readline");
const { spawnSync } = require("child_process");

const ROOT = path.join(__dirname, "..");
const PKG = require(path.join(ROOT, "package.json"));
const TOKEN_CACHE = path.join(os.homedir(), ".pi-desktop", "release-token.json");
const CONFIG_FILE = path.join(__dirname, "release.config.json");

function log(msg) {
  process.stdout.write(`[release] ${msg}\n`);
}

function fail(msg) {
  console.error(`[release] ${msg}`);
  process.exit(1);
}

// ---------------- 配置 ----------------

function loadConfig() {
  let fileCfg = {};
  if (fs.existsSync(CONFIG_FILE)) {
    try {
      fileCfg = JSON.parse(fs.readFileSync(CONFIG_FILE, "utf8"));
    } catch (e) {
      fail(`release.config.json 解析失败：${e.message}`);
    }
  }
  const pick = (envKey, fileKey, def) =>
    process.env[envKey] || fileCfg[fileKey] || def || "";
  const gateway = pick(
    "PI_RELEASE_GATEWAY",
    "gateway",
    "http://192.168.186.168:9000"
  ).replace(/\/+$/, "");
  return {
    gateway,
    opsToken: pick("PI_RELEASE_OPS_TOKEN", "opsToken"),
    user: pick("PI_RELEASE_USER", "user"),
    pass: pick("PI_RELEASE_PASS", "pass"),
    updateUrl: pick(
      "PI_UPDATE_URL",
      "updateUrl",
      `${gateway}/pi/pi-desktop/update/latest.json`
    ),
  };
}

function parseArgs() {
  const args = process.argv.slice(2);
  const opt = {
    setLatest: args.includes("--set-latest"),
    installer: !args.includes("--no-installer"),
    skipPack: args.includes("--skip-pack"),
    dryRun: args.includes("--dry-run"),
    notes: "",
    version: PKG.version,
  };
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg.startsWith("--notes=")) opt.notes = arg.slice("--notes=".length);
    if (arg === "--notes" && args[i + 1]) opt.notes = args[++i];
    if (arg.startsWith("--version=")) opt.version = arg.slice("--version=".length);
    if (arg === "--version" && args[i + 1]) opt.version = args[++i];
  }
  if (!/^\d+\.\d+\.\d+$/.test(opt.version)) {
    fail(`版本号格式错误：${opt.version}（应为 x.y.z）`);
  }
  if (!opt.skipPack && opt.version !== PKG.version) {
    fail(`--version=${opt.version} 与 package.json 的 ${PKG.version} 不一致；请先更新 package.json，或配合 --skip-pack 上传已有产物`);
  }
  return opt;
}

// ---------------- HTTP 工具 ----------------

function request(method, urlStr, { headers = {}, body = null, timeout = 30000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const mod = u.protocol === "https:" ? https : http;
    const req = mod.request(
      u,
      { method, headers: { ...headers }, timeout },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          resolve({ status: res.statusCode, text });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("请求超时")));
    req.on("error", reject);
    if (body) req.write(body);
    req.end();
  });
}

async function verifyLatestManifest(cfg, version) {
  const res = await request("GET", cfg.updateUrl, { timeout: 30000 });
  if (res.status !== 200) {
    fail(`上传后清单校验失败（HTTP ${res.status}）：${cfg.updateUrl}`);
  }
  let manifest;
  try {
    manifest = JSON.parse(res.text);
  } catch {
    fail(`上传后清单不是有效 JSON：${cfg.updateUrl}`);
  }
  if (!manifest || manifest.version !== version) {
    fail(
      `上传后清单版本不一致：期望 v${version}，实际 v${manifest?.version || "?"}`
    );
  }
  const packageUrl = manifest.url && new URL(manifest.url, cfg.updateUrl);
  if (!packageUrl || path.basename(packageUrl.pathname) !== `app-${version}.zip`) {
    fail(`上传后清单未指向 v${version} 增量包`);
  }
  log(`已校验 latest.json：v${version} / ${path.basename(packageUrl.pathname)}`);
}

/** multipart 流式上传（大文件不读入内存），带进度输出 */
function uploadMultipart(urlStr, { headers = {}, fields, files, timeout = 0 }) {
  return new Promise((resolve, reject) => {
    const boundary = "----pi-release-" + Date.now().toString(16);
    const u = new URL(urlStr);
    const mod = u.protocol === "https:" ? https : http;

    const parts = [];
    for (const [name, value] of Object.entries(fields)) {
      parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`));
    }
    const fileParts = files
      .filter((f) => f && f.path)
      .map((f) => ({
        ...f,
        head: Buffer.from(
          `--${boundary}\r\nContent-Disposition: form-data; name="${f.name}"; filename="${path.basename(f.path)}"\r\nContent-Type: ${f.contentType || "application/octet-stream"}\r\n\r\n`
        ),
        size: fs.statSync(f.path).size,
      }));
    const tail = Buffer.from(`--${boundary}--\r\n`);
    const totalSize =
      parts.reduce((n, b) => n + b.length, 0) +
      fileParts.reduce((n, f) => n + f.head.length + f.size + 2, 0) +
      tail.length;

    const req = mod.request(
      u,
      {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": totalSize,
        },
        timeout: timeout || 0,
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () =>
          resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") })
        );
      }
    );
    req.on("error", reject);

    let sent = 0;
    const t0 = Date.now();
    const tick = (n) => {
      sent += n;
      const pct = ((sent / totalSize) * 100).toFixed(1);
      const speed = sent / 1024 / 1024 / Math.max((Date.now() - t0) / 1000, 0.001);
      process.stdout.write(`\r[release] 上传中 ${pct}%（${speed.toFixed(1)} MB/s）  `);
    };

    for (const b of parts) req.write(b);
    const writeFile = (idx) => {
      if (idx >= fileParts.length) {
        req.write(tail);
        req.end();
        return;
      }
      const f = fileParts[idx];
      req.write(f.head);
      const stream = fs.createReadStream(f.path, { highWaterMark: 1024 * 1024 });
      stream.on("data", (c) => tick(c.length));
      stream.on("error", reject);
      stream.on("end", () => {
        req.write("\r\n");
        writeFile(idx + 1);
      });
      stream.pipe(req, { end: false });
    };
    writeFile(0);
  });
}

// ---------------- 鉴权 ----------------

function readCachedToken() {
  try {
    const data = JSON.parse(fs.readFileSync(TOKEN_CACHE, "utf8"));
    if (data.token && data.expiresAt && Date.now() < data.expiresAt - 60000) return data.token;
  } catch {}
  return null;
}

function saveCachedToken(token, expiresInSec) {
  fs.mkdirSync(path.dirname(TOKEN_CACHE), { recursive: true });
  fs.writeFileSync(
    TOKEN_CACHE,
    JSON.stringify({ token, expiresAt: Date.now() + expiresInSec * 1000 }, null, 2)
  );
}

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    if (hidden && process.stdin.isTTY) {
      // 简单隐藏输入
      process.stdout.write(question);
      const stdin = process.stdin;
      stdin.setRawMode(true);
      let buf = "";
      const onData = (ch) => {
        ch = ch.toString();
        if (ch === "\r" || ch === "\n") {
          stdin.setRawMode(false);
          stdin.removeListener("data", onData);
          process.stdout.write("\n");
          rl.close();
          resolve(buf);
        } else if (ch === "") {
          process.exit(1);
        } else if (ch === "") {
          buf = buf.slice(0, -1);
        } else {
          buf += ch;
        }
      };
      stdin.on("data", onData);
    } else {
      rl.question(question, (ans) => {
        rl.close();
        resolve(ans.trim());
      });
    }
  });
}

async function login(cfg) {
  const cached = readCachedToken();
  if (cached) {
    log("使用缓存的登录 token");
    return cached;
  }
  if (!cfg.user) cfg.user = await ask("平台账号: ");
  if (!cfg.pass) cfg.pass = await ask("平台密码: ", true);

  log(`登录网关 ${cfg.gateway} …`);
  const res = await request(
    "POST",
    `${cfg.gateway}/api/v1/web-auth/login/password`,
    {
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ username: cfg.user, password: cfg.pass }),
    }
  );
  let json;
  try {
    json = JSON.parse(res.text);
  } catch {
    fail(`登录响应解析失败（HTTP ${res.status}）：${res.text.slice(0, 200)}`);
  }
  const token = json?.data?.access_token;
  if (res.status !== 200 || !token) {
    fail(`登录失败（HTTP ${res.status}）：${json?.message || res.text.slice(0, 200)}`);
  }
  saveCachedToken(token, json.data.expires_in || 3600);
  log("登录成功，token 已缓存");
  return token;
}

// ---------------- 打包 & 安装程序 ----------------

function runPack(opt) {
  const key = `${process.platform}-${process.arch}`;
  const updateUrl = new URL(CFG.updateUrl);
  updateUrl.pathname = updateUrl.pathname.replace(/\/latest\.json$/, `/${key}/latest.json`);
  const args = ["tools/pack.js", "--update", `--update-url=${updateUrl}`, "--zip"];
  if (process.platform === "darwin") args.push("--dmg");
  log(`打包（pack.js --update --zip）…`);
  const r = spawnSync("node", args, { cwd: ROOT, stdio: "inherit", env: { ...process.env, PI_UPDATE_NOTES: opt.notes } });
  if (r.status !== 0) fail("pack.js 执行失败");
}

function buildInstaller(version) {
  if (process.platform === "darwin") {
    const dmg = path.join(ROOT, "release", "installer", `pi-desktop-${version}-mac-${process.arch}.dmg`);
    if (!fs.existsSync(dmg)) fail(`DMG 安装程序不存在：${dmg}`);
    return dmg;
  }
  const iss = path.join(ROOT, "tools", "installer", "pi-desktop.iss");
  if (!fs.existsSync(iss)) {
    fail("未找到 tools/installer/pi-desktop.iss，无法生成一键安装程序");
  }
  const isccCandidates = [
    "iscc",
    "C:/Program Files (x86)/Inno Setup 6/ISCC.exe",
    "C:/Program Files/Inno Setup 6/ISCC.exe",
    `${process.env.LOCALAPPDATA}/Programs/Inno Setup 6/ISCC.exe`,
  ];
  const iscc = isccCandidates.find((c) => {
    if (c === "iscc") {
      const r = spawnSync("where", ["iscc"], { stdio: "pipe", shell: true });
      return r.status === 0;
    }
    return fs.existsSync(c);
  });
  if (!iscc) {
    fail("未检测到 Inno Setup（iscc）；请先执行 winget install JRSoftware.InnoSetup");
  }

  // vendor/pi 的 node_modules 存在超长路径（全路径接近 260 字符上限），
  // ISCC 处理会报“系统找不到指定的路径”。先 robocopy 到短路径暂存目录再编译。
  const staging = "C:\\pi-installer-staging";
  const srcDir = path.join(ROOT, "release", `${PKG.name}-${process.platform}-${process.arch}`);
  log(`同步到短路径暂存目录 ${staging}（规避超长路径）…`);
  const rob = spawnSync("robocopy", [srcDir, staging, "/MIR", "/NFL", "/NDL", "/NJH", "/NJS", "/NP"], { stdio: "inherit" });
  if (rob.status === null || rob.status > 7) fail(`robocopy 同步失败（退出码 ${rob.status}）`);

  log("编译一键引导安装程序（Inno Setup）…");
  fs.mkdirSync(path.join(ROOT, "release", "installer"), { recursive: true });
  const r = spawnSync(
    iscc,
    [`-DAppVersion=${version}`, `-DSourceDir=${staging}`, iss],
    { cwd: ROOT, stdio: "inherit", shell: false }
  );
  fs.rmSync(staging, { recursive: true, force: true });
  if (r.status !== 0) fail("Inno Setup 编译失败");
  const exe = path.join(ROOT, "release", "installer", `pi-desktop-setup-${version}.exe`);
  return fs.existsSync(exe) ? exe : null;
}

// ---------------- 主流程 ----------------

const CFG = loadConfig();

async function main() {
  const opt = parseArgs();
  const version = opt.version;
  const zipName = `${PKG.name}-${process.platform}-${process.arch}.zip`;
  const fullZip = path.join(ROOT, "release", zipName);
  const updateZip = path.join(ROOT, "release", "update", `app-${version}.zip`);

  if (!opt.skipPack && !opt.dryRun) runPack(opt);
  if (!fs.existsSync(fullZip)) fail(`完整包不存在：${fullZip}`);
  if (!fs.existsSync(updateZip)) fail(`增量包不存在：${updateZip}`);

  const installerName = process.platform === "darwin"
    ? `pi-desktop-${version}-mac-${process.arch}.dmg`
    : `pi-desktop-setup-${version}.exe`;
  const expectedInstaller = path.join(ROOT, "release", "installer", installerName);
  if (opt.dryRun) {
    log(`自检通过：v${version}`);
    log(`完整包：${fullZip}`);
    log(`增量包：${updateZip}`);
    log(
      opt.installer
        ? `安装程序：${fs.existsSync(expectedInstaller) ? expectedInstaller : "正式执行时生成"}`
        : "安装程序：已通过 --no-installer 跳过"
    );
    log(`上传通道：${CFG.opsToken ? "X-OPS-TOKEN" : "平台管理员登录"}`);
    return;
  }

  let installerExe = null;
  if (opt.installer) {
    if (opt.skipPack && fs.existsSync(expectedInstaller)) {
      installerExe = expectedInstaller;
      log(`复用已有安装程序：${installerExe}`);
    } else {
      installerExe = buildInstaller(version);
    }
  }

  let authHeaders;
  let url;
  if (CFG.opsToken) {
    authHeaders = { "X-OPS-TOKEN": CFG.opsToken };
    url = `${CFG.gateway}/pi/api/v1/software/versions/upload`;
    log("使用 X-OPS-TOKEN 发版通道");
  } else {
    const token = await login(CFG);
    authHeaders = { Authorization: `Bearer ${token}` };
    url = `${CFG.gateway}/pi/api/v1/software/versions`;
  }
  const fields = {
    version,
    notes: opt.notes,
    set_latest: opt.setLatest ? "true" : "false",
    platform: process.platform,
    arch: process.arch,
  };
  const files = [
    { name: "full_package", path: fullZip, contentType: "application/zip" },
    { name: "update_package", path: updateZip, contentType: "application/zip" },
  ];
  if (installerExe) {
    files.push({
      name: "installer_package",
      path: installerExe,
      contentType: process.platform === "darwin" ? "application/x-apple-diskimage" : "application/vnd.microsoft.portable-executable",
    });
  }

  log(`上传 v${version}（完整包 ${(fs.statSync(fullZip).size / 1024 / 1024).toFixed(0)}MB、增量包 ${(fs.statSync(updateZip).size / 1024).toFixed(0)}KB${installerExe ? "、安装程序" : ""}）…`);
  const res = await uploadMultipart(url, {
    headers: authHeaders,
    fields,
    files,
  });
  process.stdout.write("\n");

  let json;
  try {
    json = JSON.parse(res.text);
  } catch {
    fail(`上传响应解析失败（HTTP ${res.status}）：${res.text.slice(0, 300)}`);
  }
  if (res.status === 401 || res.status === 403) {
    if (!CFG.opsToken) fs.rmSync(TOKEN_CACHE, { force: true });
    fail(
      `上传被拒（HTTP ${res.status}）：${json?.message || "无权限"}${
        CFG.opsToken ? "（请核对 PI_RELEASE_OPS_TOKEN）" : "（已清除缓存 token，请重跑）"
      }`
    );
  }
  if (res.status !== 200 || (json && json.code && json.code !== 200 && json.code !== 0)) {
    fail(`上传失败（HTTP ${res.status}）：${json?.message || res.text.slice(0, 300)}`);
  }

  if (opt.setLatest) {
    await verifyLatestManifest(CFG, version);
  }

  log(`发布成功：v${version}${opt.setLatest ? "（已设为当前版本，客户端将检查到更新）" : ""}`);
}

main().catch((e) => fail(e.message || String(e)));
