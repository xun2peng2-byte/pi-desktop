"use strict";

// 测试驱动使用 CI 的 Node。安装好的应用只继承 Windows 自带命令，不继承构建机凭据、项目或模型。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const http = require("node:http");
const os = require("node:os");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { once } = require("node:events");
const { setTimeout: sleep } = require("node:timers/promises");
const { chromium } = require("playwright-core");

function cleanEnvironment(root) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^(SystemRoot|windir|SystemDrive|ComSpec|PATHEXT|PROCESSOR_ARCHITECTURE|NUMBER_OF_PROCESSORS|OS|USERNAME|COMPUTERNAME|ALLUSERSPROFILE|ProgramData|PUBLIC)$/i.test(key)) env[key] = value;
  }
  const system = path.join(process.env.SystemRoot, "System32");
  const home = path.join(root, "新用户");
  const temp = path.join(home, "临时目录");
  Object.assign(env, {
    PATH: [system, process.env.SystemRoot, path.join(system, "WindowsPowerShell/v1.0")].join(";"),
    USERPROFILE: home, HOME: home, TEMP: temp, TMP: temp,
    ProgramFiles: path.join(root, "Programs"), "ProgramFiles(x86)": path.join(root, "Programs32"),
    APPDATA: path.join(home, "AppData/Roaming"), LOCALAPPDATA: path.join(home, "AppData/Local"),
    PI_CODING_AGENT_DIR: path.join(home, ".pi/agent"), CODEX_HOME: path.join(home, ".codex"),
    PI_DESKTOP_TEST_RUN: "1", PI_DESKTOP_SMOKE_HIDDEN: "1",
    PI_DESKTOP_SMOKE_LOG: path.join(root, "startup.log"), PI_DESKTOP_SMOKE_QUIT_MS: "180000",
  });
  for (const dir of [temp, env.APPDATA, env.LOCALAPPDATA]) fs.mkdirSync(dir, { recursive: true });
  for (const command of ["node", "git", "npm", "codex"]) {
    const found = spawnSync(path.join(system, "where.exe"), [command], { env, cwd: root, windowsHide: true });
    assert.equal(found.status, 1, "Unexpected host command " + command);
  }
  return env;
}

async function withApp(exe, root, run) {
  const env = cleanEnvironment(root);
  const profile = path.join(root, "用户 数据");
  const port = path.join(profile, "DevToolsActivePort");
  fs.rmSync(port, { force: true });
  const child = spawn(exe, ["--remote-debugging-port=0", "--user-data-dir=" + profile], {
    env, cwd: path.dirname(exe), windowsHide: true, stdio: "ignore",
  });
  const exited = once(child, "exit");
  let browser;
  try {
    // DevToolsActivePort 文件可能先于本地监听端口就绪，尤其是第二次启动。
    const deadline = Date.now() + 30000;
    let lastError;
    while (Date.now() < deadline && child.exitCode === null) {
      if (fs.existsSync(port)) {
        const [number, route] = fs.readFileSync(port, "utf8").trim().split(/\r?\n/);
        if (/^\d+$/.test(number) && route?.startsWith("/devtools/browser/")) {
          try {
            browser = await chromium.connectOverCDP("ws://127.0.0.1:" + number + route, { timeout: 5000 });
            break;
          } catch (error) { lastError = error; }
        }
      }
      await sleep(150);
    }
    if (!browser) throw lastError || new Error("PI Desktop did not expose its test port");
    const context = browser.contexts()[0];
    const page = context.pages()[0] || await context.waitForEvent("page");
    page.setDefaultTimeout(90000);
    await page.waitForSelector("#input");
    await run(page);
    await page.close();
  } finally {
    if (browser) await browser.close();
    await Promise.race([exited, sleep(5000, null, { ref: false })]);
    if (child.exitCode === null) { child.kill(); await exited; }
  }
}

function modelServer() {
  const requests = [];
  const server = http.createServer(async (req, res) => {
    const json = body => { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body)); };
    if (req.headers.authorization !== "Bearer sk-local-test-only") {
      res.statusCode = 401;
      return json({ error: { message: "Invalid API key" } });
    }
    if (req.url === "/v1/models") return json({ object: "list", data: [{ id: "qa-chat", object: "model", owned_by: "local" }] });
    if (req.url !== "/v1/chat/completions") { res.statusCode = 404; return json({}); }
    let payload = "";
    for await (const part of req) payload += part;
    requests.push(payload);
    res.setHeader("Content-Type", "text/event-stream");
    for (const delta of [{ role: "assistant", content: "收到测试消息" }, {}]) {
      const chunk = { id: "chatcmpl-test", object: "chat.completion.chunk", created: 1234567890, model: "qa-chat",
        choices: [{ index: 0, delta, finish_reason: delta.content ? null : "stop" }] };
      res.write("data: " + JSON.stringify(chunk) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  return { server, requests };
}

async function verify(exe, root) {
  const { server, requests } = modelServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const work = path.join(root, "测试 项目");
    fs.mkdirSync(work);
    await withApp(exe, root, async page => {
      await page.waitForSelector('[data-setup="accounts"]');
      const git = await page.evaluate(dir => window.piDesktop.gitInit(dir), work);
      assert.equal(git.ok, true, git.error);
      assert.ok(fs.existsSync(path.join(work, ".git", "HEAD")));
      const profiles = await page.evaluate(() => window.piDesktop.terminalProfiles());
      const bash = profiles.profiles.find(item => item.id === "git-bash");
      assert.ok(bash?.file, "Git Bash profile missing");
      const relative = path.relative(fs.realpathSync.native(root), fs.realpathSync.native(bash.file));
      assert.ok(!path.isAbsolute(relative) && !relative.startsWith(".."), "Expected the installed Git Bash");
      const terminal = await page.evaluate(cwd => window.piDesktop.terminalCreate({ cwd, profileId: "cmd" }), work);
      assert.equal(terminal.ok, true, terminal.error);
      const marker = path.join(work, "tools.txt");
      try {
        await page.evaluate(id => window.piDesktop.terminalWrite(id,
          "node -p process.execPath > tools.tmp && npm.cmd --version >> tools.tmp && git --version >> tools.tmp && move tools.tmp tools.txt\r"), terminal.id);
        for (let i = 0; i < 200 && !fs.existsSync(marker); i++) await sleep(100);
        const output = fs.readFileSync(marker, "utf8");
        assert.match(output, /node-v[\d.]+-win-x64[\\/]node.exe/i);
        assert.match(output, /[\r\n]\d+\.\d+\.\d+[\r\n]+git version/);
      } finally { await page.evaluate(id => window.piDesktop.terminalKill(id), terminal.id); }
      console.log("Clean profile, Git and terminal OK");
      const draft = "保留我的第一条消息";
      await page.fill("#input", draft);
      await page.press("#input", "Enter");
      await page.waitForSelector('[data-act="chatgpt-login"]');
      assert.doesNotMatch(await page.locator("body").innerText(), /No API key|已暂停|未找到 Codex/);
      await page.click("#pv-close");
      await page.click('[data-setup="providers"]');
      await page.fill("#pa-url", "http://127.0.0.1:" + server.address().port + "/v1");
      await page.fill("#pa-key", "sk-intentionally-invalid");
      await page.click("#pa-detect");
      await page.getByText(/服务商拒绝了密钥/).first().waitFor();
      await page.fill("#pa-key", "sk-local-test-only");
      await page.click("#pa-detect");
      await page.click("#pa-save");
      await page.waitForSelector("#providers-overlay", { state: "hidden" });
      assert.equal((await page.locator("#input").innerText()).trim(), draft);
      assert.equal(requests.length, 0, "No implicit sends on login");
      await page.press("#input", "Enter");
      await page.getByText("收到测试消息", { exact: true }).first().waitFor();
      assert.ok(requests.some(body => body.includes(draft)));
      console.log("Missing model, invalid key, retry, draft and streaming reply OK");
    });
    await withApp(exe, root, async page => {
      await page.getByText("qa-chat", { exact: true }).first().waitFor();
      assert.equal(await page.locator(".empty-model-setup").count(), 0);
      console.log("Model restored on second launch");
    });
  } finally { server.close(); }
}

// 用一个拒绝 -xf 参数的进程模拟系统 tar 提前关闭管道，验证真实安装包的备用解压路径。
async function verifyTarRecovery(exe, root) {
  const app = path.join(path.dirname(exe), "resources", "app");
  const { prepareBash } = require(path.join(app, "tools", "prepare-bash.js"));
  const runtime = path.join(root, "解压 重试");
  const bash = await prepareBash(app, runtime, { systemTar: process.execPath });
  assert.ok(fs.existsSync(bash));
  assert.equal(await prepareBash(app, runtime), bash);
  const git = path.resolve(path.dirname(bash), "../../cmd/git.exe");
  const result = spawnSync(git, ["--version"], { env: cleanEnvironment(root), encoding: "utf8", windowsHide: true });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^git version/);
  assert.equal(fs.readdirSync(path.join(runtime, "bash")).length, 1);
  console.log("Bundled Git recovery after a broken tar pipe OK");
}

async function main() {
  const args = process.argv.slice(2);
  const skipTarRecovery = args.includes("--skip-tar-recovery") || process.env.PI_SKIP_TAR_RECOVERY === "1";
  const exeArg = args.find((arg) => !arg.startsWith("-"));
  if (!exeArg) throw new Error("Missing PI Desktop executable path");
  const exe = path.resolve(exeArg);
  assert.ok(fs.statSync(exe).isFile());
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "PI 安装验收 "));
  try {
    await verify(exe, root);
    if (skipTarRecovery) console.log("Skipping bundled Git tar recovery check (--skip-tar-recovery)");
    else await verifyTarRecovery(exe, root);
  } catch (error) {
    const log = path.join(root, "startup.log");
    if (fs.existsSync(log)) console.error(fs.readFileSync(log, "utf8").slice(-2200));
    throw error;
  } finally { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 250 }); }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
