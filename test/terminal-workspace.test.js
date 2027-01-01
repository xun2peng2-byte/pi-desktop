"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { ShellIntegration, integrationKind } = require("../src/main/shell-integration");
const { discoverProfiles, resolveProfile, findAgyBinary } = require("../src/main/terminal-profiles");
const { TerminalWorkflows, extractTemplateArguments, parseWorkflowDocument } = require("../src/main/terminal-workflows");
const { TerminalAi, parseDiagnosis } = require("../src/main/terminal-ai");
const {
  TerminalManager,
  mergeWindowsPathEntries,
  stripForeignTerminalEnv,
  detectWindowsPtyMeta,
  createConptyDa1Interceptor,
  CONPTY_MODERN_BUILD,
} = require("../src/main/terminal-manager");
const {
  OutputCoalescer,
  hasIncompleteTrailingEscape,
  endsWithScreenClear,
} = require("../src/main/terminal-output-coalescer");
const { TerminalHistory } = require("../src/main/terminal-history");
const { TerminalCompletion } = require("../src/main/terminal-completion");
const TerminalBlocks = require("../src/renderer/terminal-blocks");
const TerminalUnicode = require("../src/renderer/terminal-unicode");
const TerminalXterm = require("../src/renderer/terminal-xterm");

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("ShellIntegration supports PowerShell/pwsh, bash, zsh and respects force flag", () => {
  const dir = createTempDir("pi-si-");
  try {
    assert.equal(integrationKind("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"), "powershell");
    assert.equal(integrationKind("C:\\Program Files\\PowerShell\\7\\pwsh.exe"), "powershell");
    assert.equal(integrationKind("/bin/zsh"), "zsh");
    assert.equal(integrationKind("C:\\Program Files\\Git\\bin\\bash.exe"), "bash");
    assert.equal(integrationKind("cmd.exe"), "");

    const integration = new ShellIntegration({
      fs,
      path,
      targetDir: dir,
      enabled: () => false,
    });

    // Disabled by default when enabled() returns false
    const skipped = integration.launch({ file: "powershell.exe" }, {});
    assert.equal(skipped.kind, "");

    // Forced on for Warp Terminal Workspace sessions
    const forced = integration.launch({ file: "powershell.exe" }, {}, { force: true });
    assert.equal(forced.kind, "powershell");
    assert.ok(forced.args.includes("-NoExit"));
    assert.ok(forced.args.includes("-ExecutionPolicy"));
    assert.ok(forced.env.PI_PS_INTEGRATION_SCRIPT.endsWith("integration.ps1"));
    assert.ok(fs.existsSync(forced.env.PI_PS_INTEGRATION_SCRIPT));

    const bashForced = integration.launch({ file: "C:\\Program Files\\Git\\bin\\bash.exe" }, {}, { force: true });
    assert.equal(bashForced.kind, "bash");
    assert.equal(bashForced.args[0], "--init-file");
    assert.ok(fs.existsSync(bashForced.args[1]));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("discoverProfiles enumerates Windows and Unix shells with OSC 133 capabilities", () => {
  const winExisting = new Set([
    "C:\\Program Files\\PowerShell\\7\\pwsh.exe",
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "C:\\Program Files\\Git\\bin\\bash.exe",
    "C:\\Windows\\System32\\cmd.exe",
    "C:\\Windows\\System32\\wsl.exe",
  ]);
  const winRes = discoverProfiles({
    platform: "win32",
    env: {
      SystemRoot: "C:\\Windows",
      ProgramFiles: "C:\\Program Files",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    },
    existsSync: (p) => winExisting.has(p),
  });
  assert.deepEqual(winRes.profiles.map((p) => p.id), ["pwsh", "powershell", "git-bash", "cmd", "wsl"]);
  assert.equal(winRes.defaultProfileId, "pwsh");
  assert.equal(winRes.profiles.find((p) => p.id === "pwsh").supportsIntegration, true);
  assert.equal(winRes.profiles.find((p) => p.id === "git-bash").supportsIntegration, true);
  assert.equal(winRes.profiles.find((p) => p.id === "cmd").supportsIntegration, false);
  assert.equal(resolveProfile(winRes.profiles, "git-bash").id, "git-bash");
  assert.equal(resolveProfile(winRes.profiles, "missing").id, "pwsh");

  const macExisting = new Set(["/bin/zsh", "/bin/bash", "/opt/homebrew/bin/fish"]);
  const macRes = discoverProfiles({
    platform: "darwin",
    env: { SHELL: "/bin/zsh", PATH: "/opt/homebrew/bin:/usr/bin:/bin" },
    existsSync: (p) => macExisting.has(p),
  });
  assert.equal(macRes.profiles[0].file, "/bin/zsh");
  assert.equal(macRes.profiles.filter((p) => p.file === "/bin/zsh").length, 1);
  assert.ok(macRes.profiles.some((p) => p.id === "fish"));
});

test("TerminalWorkflows supports CRUD, Warp YAML import, and project .warp/.pi workflow discovery", () => {
  const dir = createTempDir("pi-wf-");
  const projectDir = path.join(dir, "proj");
  const warpDir = path.join(projectDir, ".warp", "workflows");
  fs.mkdirSync(warpDir, { recursive: true });
  fs.writeFileSync(
    path.join(warpDir, "deploy.yaml"),
    [
      "name: Deploy Service",
      "command: kubectl rollout restart deployment/{{service}} -n {{ns:default}}",
      "description: Restart k8s deployment",
      "tags:",
      "  - k8s",
      "arguments:",
      "  - name: service",
      "    description: Deployment name",
      "  - name: ns",
      "    default_value: production",
    ].join("\n"),
    "utf8",
  );

  try {
    const store = new TerminalWorkflows({ file: path.join(dir, "workflows.json") });
    const initial = store.list(projectDir);
    assert.ok(initial.some((w) => w.source === "builtin"));
    const projWf = initial.find((w) => w.source === "project" && w.name === "Deploy Service");
    assert.ok(projWf);
    assert.equal(projWf.arguments.length, 2);
    assert.equal(projWf.arguments[1].defaultValue, "production");

    const saved = store.save({
      name: "Run Focused Test",
      command: "node --test test/{{file:app.test.js}}",
      description: "Run single test file",
      tags: ["node", "test"],
    });
    assert.equal(saved.source, "user");
    assert.equal(extractTemplateArguments(saved.command)[0].defaultValue, "app.test.js");

    const imported = store.importYaml([
      "name: Tail Nginx",
      "command: tail -n {{lines:100}} /var/log/nginx/error.log",
      "---",
      "name: Check Disk",
      "command: df -h",
    ].join("\n"));
    assert.equal(imported.count, 2);

    const parsedMulti = parseWorkflowDocument("name: A\ncommand: echo hi\n");
    assert.equal(parsedMulti.length, 1);

    const removed = store.remove(saved.id);
    assert.equal(removed.deleted, true);
    assert.equal(store.list().some((w) => w.id === saved.id), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalAi.diagnose parses structured JSON and falls back cleanly on plain text", async () => {
  const parsed = parseDiagnosis("```json\n{\"summary\":\"缺少依赖\",\"cause\":\"未安装模块\",\"suggestedCommand\":\"$ pnpm install\",\"explanation\":\"安装后重试\"}\n```");
  assert.equal(parsed.summary, "缺少依赖");
  assert.equal(parsed.suggestedCommand, "pnpm install");

  const fallback = parseDiagnosis("端口 3000 已被占用\n请先关闭对应进程");
  assert.equal(fallback.summary, "端口 3000 已被占用");

  const ai = new TerminalAi({
    run: async ({ prompt }) => {
      assert.match(prompt, /EADDRINUSE/);
      return {
        ok: true,
        text: JSON.stringify({
          summary: "端口被占用",
          cause: "已有进程监听 3000 端口",
          suggestedCommand: "netstat -ano | findstr :3000",
          explanation: "定位 PID 后结束旧进程即可",
        }),
      };
    },
  });
  const res = await ai.diagnose("sess-1", {
    command: "pnpm dev",
    exitCode: 1,
    output: "Error: listen EADDRINUSE: address already in use :::3000",
    cwd: os.tmpdir(),
    shell: "PowerShell",
  });
  assert.equal(res.ok, true);
  assert.equal(res.diagnosis.summary, "端口被占用");
  assert.equal(res.diagnosis.suggestedCommand, "netstat -ano | findstr :3000");
});

test("TerminalManager creates workspace sessions with forced integration, remembers history and diagnoses blocks", async () => {
  const dir = createTempDir("pi-tm-");
  const spawned = [];
  const sent = [];
  const fakeSender = {
    id: 42,
    isDestroyed: () => false,
    once: () => {},
    send: (ch, payload) => sent.push({ ch, payload }),
  };
  const fakePty = {
    spawn: (file, args, opts) => {
      const proc = {
        file,
        args,
        opts,
        writes: [],
        killed: false,
        onData: (cb) => { proc._onData = cb; },
        onExit: (cb) => { proc._onExit = cb; },
        write: (d) => proc.writes.push(d),
        resize: () => {},
        kill: () => { proc.killed = true; },
      };
      spawned.push(proc);
      return proc;
    },
  };

  try {
    const integration = new ShellIntegration({
      fs,
      path,
      targetDir: path.join(dir, "si"),
      enabled: () => false, // bottom drawer disabled
    });
    const history = new TerminalHistory();
    const completion = new TerminalCompletion({ homeDir: dir, history });
    const ai = new TerminalAi({
      run: async () => ({
        ok: true,
        text: JSON.stringify({ summary: "权限不足", cause: "需要管理员权限", suggestedCommand: "", explanation: "请检查权限" }),
      }),
    });

    const manager = new TerminalManager({
      pty: fakePty,
      fs,
      path,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      homeDir: dir,
      integration,
      completion,
      ai,
      suggestMode: () => "off",
    });

    // Mock filesystem check for Windows PowerShell so create() finds it deterministically
    const origExists = fs.existsSync.bind(fs);
    manager.fs = {
      ...fs,
      existsSync: (target) => /powershell\.exe$/i.test(target) || origExists(target),
      statSync: fs.statSync.bind(fs),
      mkdirSync: fs.mkdirSync.bind(fs),
      readFileSync: fs.readFileSync.bind(fs),
      writeFileSync: fs.writeFileSync.bind(fs),
    };

    const created = manager.create(fakeSender, { cwd: dir, shellIntegration: true });
    assert.equal(created.integration, "powershell");
    assert.equal(spawned.length, 1);
    assert.ok(spawned[0].opts.env.PI_PS_INTEGRATION_SCRIPT);

    manager.remember(fakeSender, created.id, "git status");
    manager.remember(fakeSender, created.id, "pnpm run lint");
    const hist = await manager.getHistory(fakeSender, created.id, { query: "pnpm" });
    assert.equal(hist.items.length, 1);
    assert.equal(hist.items[0].command, "pnpm run lint");

    const diag = await manager.diagnoseBlock(fakeSender, created.id, {
      command: "rm -rf /protected",
      exitCode: 1,
      output: "Permission denied",
    });
    assert.equal(diag.ok, true);
    assert.equal(diag.diagnosis.summary, "权限不足");

    manager.kill(fakeSender, created.id);
    assert.equal(spawned[0].killed, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalBlocks renders ANSI safely, parses split OSC 133/6973 streams, detects alt-screen, and manages split pane layouts", () => {
  const { TerminalBlockStream, ansiToHtml, stripAnsi, layout, parseTemplateParams, fillTemplate } = TerminalBlocks;

  // ANSI + XSS + carriage return overwrite + URL linkification
  const html = ansiToHtml("\x1b[1;31m<script>alert(1)</script>\x1b[0m\nprogress 10%\r\x1b[38;2;10;20;30mDone\x1b[0m https://example.com/docs");
  assert.ok(!html.includes("<script>"));
  assert.ok(html.includes("&lt;script&gt;"));
  assert.ok(html.includes("tw-sgr-b"));
  assert.ok(html.includes("rgb(10,20,30)"));
  assert.ok(!html.includes("progress 10%"));
  assert.ok(html.includes('data-tw-url="https://example.com/docs"'));
  assert.equal(stripAnsi("\x1b[32mok\x1b[0m\r\n"), "ok\n");

  // Stream state machine across split chunks
  let clock = 1000;
  const altChanges = [];
  const metaUpdates = [];
  const stream = new TerminalBlockStream({
    cwd: "D:\\proj",
    shell: "PowerShell",
    hasIntegration: true,
    now: () => clock,
    onAltScreen: (flag) => altChanges.push(flag),
    onMeta: (m) => metaUpdates.push(m),
  });

  // Initial prompt split right inside OSC sequence
  stream.feed("\x1b]6973;Cwd;D:\\proj\x07\x1b]6973;GitBra");
  stream.feed("nch;feat/warp\x07\x1b]133;A\x07PS D:\\proj> \x1b]133;B\x07");
  assert.equal(stream.cwd, "D:\\proj");
  assert.equal(stream.gitBranch, "feat/warp");

  // Run command -> echo trimmed -> colored output -> exit 0
  clock = 2000;
  stream.beginSubmittedCommand("git status");
  stream.feed("\x1b]133;C\x07git status\r\nOn branch \x1b[32mfeat/warp\x1b[0m\r\n");
  clock = 2350;
  stream.feed("\x1b]133;D;0\x07\x1b]133;A\x07PS D:\\proj> \x1b]133;B\x07");

  assert.equal(stream.blocks.length, 1);
  assert.equal(stream.blocks[0].command, "git status");
  assert.equal(stream.blocks[0].status, "success");
  assert.equal(stream.blocks[0].exitCode, 0);
  assert.equal(stream.blocks[0].durationMs, 350);
  assert.equal(stream.blocks[0].plainOutput.trim(), "On branch feat/warp");

  // Failing command -> exit 2 (also tests ConPTY/PSReadLine multi-redraw pre-133;C echo stripping)
  clock = 3000;
  stream.beginSubmittedCommand("bad-cmd");
  stream.feed("b\x1b[1D\x1b[93mbad-cmd\x1b[0m\r\n\x1b]133;C\x07bad-cmd: not found\r\n");
  clock = 3100;
  stream.feed("\x1b]133;D;2\x07\x1b]133;A\x07PS D:\\proj> \x1b]133;B\x07");
  assert.equal(stream.blocks.length, 2);
  assert.equal(stream.blocks[1].status, "error");
  assert.equal(stream.blocks[1].exitCode, 2);
  assert.equal(stream.blocks[1].plainOutput.trim(), "bad-cmd: not found");

  // Shell without 133;C (e.g. macOS Bash 3.2) still captures command output cleanly
  clock = 4000;
  stream.beginSubmittedCommand("echo legacy");
  stream.feed("echo legacy\r\nlegacy-output\r\n\x1b]133;D;0\x07\x1b]133;A\x07$ \x1b]133;B\x07");
  assert.equal(stream.blocks.length, 3);
  assert.equal(stream.blocks[2].status, "success");
  assert.equal(stream.blocks[2].plainOutput.trim(), "legacy-output");

  // Alternate screen buffer detection (e.g. vim)
  stream.feed("\x1b[?1049hVIM SCREEN\x1b[?1049l");
  assert.deepEqual(altChanges, [true, false]);

  // OSC 6973;Cmd captures direct shell command + exit 130 maps to interrupted (matching Warp has_block_failed)
  stream.setDimensions(140, 40);
  stream.feed("\x1b]6973;Cmd;sleep 60\x07\x1b]133;C\x07^C\r\n\x1b]133;D;130\x07\x1b]133;A\x07PS > \x1b]133;B\x07");
  const lastBlk = stream.blocks[stream.blocks.length - 1];
  assert.equal(lastBlk.command, "sleep 60");
  assert.equal(lastBlk.status, "interrupted");
  assert.equal(stream.removeBlock(lastBlk.id), true);
  assert.equal(stream.blocks.some((b) => b.id === lastBlk.id), false);

  // Split pane binary tree layout
  let tree = layout.createLeaf("p1", "s1");
  tree = layout.splitLeaf(tree, "p1", "horizontal", "p2", "s2");
  tree = layout.splitLeaf(tree, "p2", "vertical", "p3", "s3");
  assert.deepEqual(layout.collectPanes(tree).map((p) => p.paneId), ["p1", "p2", "p3"]);

  tree = layout.setSplitRatio(tree, tree.id, 0.99);
  assert.equal(tree.ratio, 0.82); // clamped

  tree = layout.removeLeaf(tree, "p2");
  assert.deepEqual(layout.collectPanes(tree).map((p) => p.paneId), ["p1", "p3"]);
  assert.equal(tree.second.type, "leaf");
  assert.equal(tree.second.paneId, "p3");

  // Workflow template helpers
  const params = parseTemplateParams("docker logs -f --tail {{lines:200}} {{container}}");
  assert.deepEqual(params, [
    { name: "lines", defaultValue: "200" },
    { name: "container", defaultValue: "" },
  ]);
  assert.equal(fillTemplate("docker logs -f --tail {{lines:200}} {{container}}", { container: "web" }), "docker logs -f --tail 200 web");
});

test("TerminalBlockGrid faithfully emulates VT100/ConPTY cursor moves, spinners, OSC 8 links, and live cursor", () => {
  const { TerminalBlockGrid, detectOutputLinks, filterBlockLines } = TerminalBlocks;

  // 1. ConPTY leading CUP + CUF (cursor forward for spaces)
  const grid = new TerminalBlockGrid({ cols: 80, screenRows: 24 });
  grid.write("\x1b[15;1HName\x1b[4CSize\r\napp.js\x1b[2C12KB\r\n");
  assert.deepEqual(grid.getPlainLines(), [
    "Name    Size",
    "app.js  12KB",
  ]);

  // 2. Multi-line spinner overwrite (CUU + ED0 erase below) & backspace
  const spin = new TerminalBlockGrid({ cols: 80, screenRows: 24 });
  spin.write("Step 1/3\r\nLoading...\x1b[1A\r\x1b[JStep 2/3\r\nDone!\x08.");
  assert.deepEqual(spin.getPlainLines(), [
    "Step 2/3",
    "Done.",
  ]);

  // 3. OSC 8 hyperlinks, DECCKM app cursor mode, and live cursor rendering
  const live = new TerminalBlockGrid({ cols: 80, screenRows: 24 });
  live.write("\x1b[?1h\x1b]8;;https://warp.dev\x07Warp\x1b]8;;\x07 >>> ");
  assert.equal(live.appCursorMode, true);
  const liveHtml = live.toHtml({ showCursor: true });
  assert.ok(liveHtml.includes('data-tw-url="https://warp.dev"'));
  assert.ok(liveHtml.includes("tw-live-cursor"));
  live.write("\x1b[?1l");
  assert.equal(live.appCursorMode, false);

  // 4. URL + file:line:col link detection without overlapping URLs
  const links = detectOutputLinks("See https://example.com/src/app.js and src/main/main.js:42:10 or D:\\proj\\index.ts:8");
  assert.equal(links.length, 3);
  assert.equal(links[0].kind, "url");
  assert.equal(links[0].value, "https://example.com/src/app.js");
  assert.equal(links[1].kind, "file");
  assert.equal(links[1].value, "src/main/main.js");
  assert.equal(links[1].line, 42);
  assert.equal(links[2].kind, "file");
  assert.equal(links[2].value, "D:\\proj\\index.ts");
  assert.equal(links[2].line, 8);

  // 5. Per-block grep filter with regex, invert, context lines, and gap markers
  const sampleLines = ["info boot", "warn slow", "info ok", "info ok2", "info ok3", "ERROR crash", "stack line"];
  const filtered = filterBlockLines(sampleLines, { query: "warn|ERROR", regex: true, caseSensitive: true, contextLines: 1 });
  assert.equal(filtered.error, "");
  assert.equal(filtered.matchCount, 2);
  assert.ok(filtered.items.some((item) => item.type === "gap" && item.hiddenCount === 1));
  const inverted = filterBlockLines(sampleLines, { query: "info", invert: true });
  assert.equal(inverted.matchCount, 3);
  const badRegex = filterBlockLines(sampleLines, { query: "[unclosed", regex: true });
  assert.ok(badRegex.error.length > 0);
});

test("tokenizeShell and classifyInput accurately distinguish shell commands from natural language", () => {
  const { tokenizeShell, classifyInput, isValidCommandForErrorUnderline } = TerminalBlocks;

  const toks = tokenizeShell('NODE_ENV=prod sudo git commit -m "hello world" | grep $USER # note');
  const types = toks.map((t) => `${t.type}:${t.text}`);
  assert.ok(types.includes("env:NODE_ENV=prod"));
  assert.ok(types.includes("command:sudo"));
  assert.ok(types.includes("command:git"));
  assert.ok(types.includes("flag:-m"));
  assert.ok(types.includes('string:"hello world"'));
  assert.ok(types.includes("operator:|"));
  assert.ok(types.includes("command:grep"));
  assert.ok(types.includes("variable:$USER"));
  assert.ok(types.includes("comment:# note"));

  assert.equal(isValidCommandForErrorUnderline("unknowncmd"), true);
  assert.equal(isValidCommandForErrorUnderline("foo$bar"), false);

  // Shell commands stay shell
  assert.equal(classifyInput("git status").type, "shell");
  assert.equal(classifyInput('echo "你好世界"').type, "shell");
  assert.equal(classifyInput("find . -name '*.js'").type, "shell");
  assert.equal(classifyInput("./scripts/deploy.sh").type, "shell");
  assert.equal(classifyInput("mytool arg1 arg2", { firstCommandValid: true }).type, "shell");

  // Natural language (CJK & English) routes to AI
  assert.equal(classifyInput("帮我找出占用 3000 端口的进程").type, "ai");
  assert.equal(classifyInput("how do I find all files larger than 100mb?").type, "ai");
  assert.equal(classifyInput("show all running docker containers").type, "ai");
  assert.equal(classifyInput("# list listening ports").type, "ai");

  // Interactive CLI / Agent / REPL / TUI detection
  const { isInteractiveCommand, TerminalBlockStream } = TerminalBlocks;
  assert.equal(isInteractiveCommand("agy"), true);
  assert.equal(isInteractiveCommand("claude"), true);
  assert.equal(isInteractiveCommand("vim src/app.js"), true);
  assert.equal(isInteractiveCommand("python"), true);
  assert.equal(isInteractiveCommand("ssh root@10.0.0.1"), true);
  assert.equal(isInteractiveCommand("docker exec -it web bash"), true);
  assert.equal(isInteractiveCommand("agy --version"), false);
  assert.equal(isInteractiveCommand("python script.py"), false);
  assert.equal(isInteractiveCommand("git status"), false);
  assert.equal(isInteractiveCommand("git commit -m 'msg'"), false);
  assert.equal(isInteractiveCommand("git commit"), true);

  // clear/cls suppresses leaving behind an empty clear block
  const clrStream = new TerminalBlockStream({ cwd: "D:\\proj", shell: "PowerShell", hasIntegration: true });
  clrStream.beginSubmittedCommand("echo hi");
  clrStream.feed("\x1b]133;C\x07hi\r\n\x1b]133;D;0\x07\x1b]133;A\x07PS > \x1b]133;B\x07");
  assert.equal(clrStream.blocks.length, 1);
  clrStream.clearBlocks({ suppressNextCommand: true });
  clrStream.feed("\x1b]6973;Cmd;clear\x07\x1b]133;C\x07\x1b[H\x1b[J\x1b]133;D;0\x07\x1b]133;A\x07PS > \x1b]133;B\x07");
  assert.equal(clrStream.blocks.length, 0);
});

test("TerminalManager.validateInput and TerminalAi contextBlocks work cleanly", async () => {
  const dir = createTempDir("pi-val-");
  const sampleFile = path.join(dir, "hello.txt");
  fs.writeFileSync(sampleFile, "hi", "utf8");
  const fakeSender = { id: 9, isDestroyed: () => false, once: () => {}, send: () => {} };

  try {
    const manager = new TerminalManager({
      pty: { spawn: () => ({ onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} }) },
      fs,
      path,
      platform: process.platform,
      env: process.env,
      homeDir: dir,
    });

    const validated = manager.validateInput(fakeSender, "", {
      commands: ["cd", "echo", "Get-ChildItem", "definitely_not_a_real_cmd_99999"],
      paths: ["hello.txt", "missing-file-xyz.txt"],
      cwd: dir,
    });
    assert.equal(validated.commands.cd, true);
    assert.equal(validated.commands.echo, true);
    assert.equal(validated.commands.definitely_not_a_real_cmd_99999, false);
    assert.equal(validated.paths["hello.txt"], true);
    assert.equal(validated.paths["missing-file-xyz.txt"], false);

    let capturedPrompt = "";
    const ai = new TerminalAi({
      run: async ({ prompt }) => {
        capturedPrompt = prompt;
        return { ok: true, text: "lsof -i :3000" };
      },
    });
    const gen = await ai.generate("s1", {
      request: "帮我释放端口",
      cwd: dir,
      shell: "PowerShell",
      contextBlocks: [{ command: "pnpm dev", exitCode: 1, output: "Error: EADDRINUSE :::3000" }],
    });
    assert.equal(gen.ok, true);
    assert.equal(gen.command, "lsof -i :3000");
    assert.ok(capturedPrompt.includes("pnpm dev"));
    assert.ok(capturedPrompt.includes("EADDRINUSE"));

    // Windows Registry PATH merging expands %LOCALAPPDATA% and deduplicates case-insensitively
    const mergedWinPath = mergeWindowsPathEntries(
      "C:\\Windows\\System32;C:\\Program Files\\nodejs\\",
      "%SystemRoot%\\System32;C:\\Program Files\\Git\\cmd",
      "%LOCALAPPDATA%\\agy\\bin;C:\\Program Files\\nodejs",
      { SystemRoot: "C:\\Windows", LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
    );
    assert.equal(
      mergedWinPath,
      "C:\\Windows\\System32;C:\\Program Files\\nodejs\\;C:\\Program Files\\Git\\cmd;C:\\Users\\Alice\\AppData\\Local\\agy\\bin",
    );

    // detectRuntimeLabel detects Node project runtime version when package.json exists in cwd or parent
    assert.equal(manager.detectRuntimeLabel(dir), "");
    fs.writeFileSync(path.join(dir, "package.json"), "{}", "utf8");
    const subDir = path.join(dir, "src", "renderer");
    fs.mkdirSync(subDir, { recursive: true });
    assert.equal(manager.detectRuntimeLabel(subDir), `v${process.versions.node}`);

    // Agent command recognition & Windows relative file link detection
    assert.equal(TerminalBlocks.isAgentCommand("agy"), true);
    assert.equal(TerminalBlocks.isAgentCommand("FOO=1 claude"), true);
    assert.equal(TerminalBlocks.isAgentCommand("pnpm start"), false);
    const winLinks = TerminalBlocks.detectOutputLinks("See src\\renderer\\terminal-blocks.js:42 and src/renderer/terminal-editor.js");
    assert.equal(winLinks.length, 2);
    assert.equal(winLinks[0].value, "src\\renderer\\terminal-blocks.js");
    assert.equal(winLinks[0].line, 42);
    assert.equal(winLinks[1].value, "src/renderer/terminal-editor.js");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalManager strips foreign terminal env, reports windowsPty metadata, and integration.ps1 enables UTF-8", () => {
  const dir = createTempDir("pi-env-");
  const spawned = [];
  const fakeSender = { id: 77, isDestroyed: () => false, once: () => {}, send: () => {} };
  const fakePty = {
    spawn: (file, args, opts) => {
      const proc = {
        file,
        args,
        opts,
        onData: () => {},
        onExit: () => {},
        write: () => {},
        resize: () => {},
        kill: () => {},
      };
      spawned.push(proc);
      return proc;
    },
  };

  try {
    const cleaned = stripForeignTerminalEnv({
      USERPROFILE: "C:\\Users\\Demo",
      TERM_PROGRAM: "WarpTerminal",
      WARP_CLI_AGENT_PROTOCOL_VERSION: "1",
      WARP_IS_LOCAL_SHELL_SESSION: "1",
      WT_SESSION: "wt-123",
      ITERM_SESSION_ID: "iterm-1",
      TERMINAL_EMULATOR: "JetBrains-JediTerm",
      CUSTOM_APP_VAR: "keep-me",
    });
    assert.equal(cleaned.USERPROFILE, "C:\\Users\\Demo");
    assert.equal(cleaned.CUSTOM_APP_VAR, "keep-me");
    assert.equal(cleaned.TERM_PROGRAM, undefined);
    assert.equal(cleaned.WARP_CLI_AGENT_PROTOCOL_VERSION, undefined);
    assert.equal(cleaned.WARP_IS_LOCAL_SHELL_SESSION, undefined);
    assert.equal(cleaned.WT_SESSION, undefined);
    assert.equal(cleaned.ITERM_SESSION_ID, undefined);
    assert.equal(cleaned.TERMINAL_EMULATOR, undefined);

    assert.deepEqual(detectWindowsPtyMeta("10.0.19045"), { backend: "conpty", buildNumber: 19045 });
    assert.deepEqual(detectWindowsPtyMeta("10.0.22631"), { backend: "conpty", buildNumber: 22631 });
    assert.deepEqual(detectWindowsPtyMeta("10.0.17763"), { backend: "winpty", buildNumber: 17763 });

    const manager = new TerminalManager({
      pty: fakePty,
      fs: {
        ...fs,
        existsSync: (target) => /powershell\.exe$/i.test(target) || fs.existsSync(target),
        statSync: fs.statSync.bind(fs),
      },
      path,
      platform: "win32",
      env: {
        SystemRoot: "C:\\Windows",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        TERM_PROGRAM: "WarpTerminal",
        WARP_CLI_AGENT_PROTOCOL_VERSION: "1",
        KEEP_ME: "ok",
      },
      homeDir: dir,
      osRelease: "10.0.19045",
    });

    const created = manager.create(fakeSender, { cwd: dir });
    assert.deepEqual(created.windowsPty, { backend: "conpty", buildNumber: 19045 });
    assert.equal(spawned[0].opts.env.TERM, "xterm-256color");
    assert.equal(spawned[0].opts.env.COLORTERM, "truecolor");
    assert.equal(spawned[0].opts.env.TERM_PROGRAM, "pi-desktop");
    assert.equal(spawned[0].opts.env.WARP_CLI_AGENT_PROTOCOL_VERSION, undefined);
    assert.equal(spawned[0].opts.env.KEEP_ME, "ok");

    const ps1 = fs.readFileSync(path.join(__dirname, "..", "src", "main", "shell-integration", "powershell", "integration.ps1"), "utf8");
    assert.match(ps1, /UTF8Encoding/);
    assert.match(ps1, /chcp\.com["']?\s+65001/);
    assert.match(ps1, /133;D;[\s\S]*?\$\{e\}7\$\{e\}\[\?1049l.*1003;1004;1006.*2004l.*\?25h.*\?2026l/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalBlocks.createLiveStartGate handles split OSC 133;C, early TUI probes, and lossless timeout flush", () => {
  const { createLiveStartGate } = TerminalBlocks;

  // 1. Split OSC 133;C across chunks strips only shell echo and preserves probes after 133;C
  const splitGate = createLiveStartGate();
  assert.deepEqual(splitGate.feed("agy\r\n\x1b]6973;Cmd;agy\x07\x1b]133;"), { done: false, output: "" });
  assert.equal(splitGate.isPending(), true);
  assert.deepEqual(splitGate.feed("C\x07\x1b]11;?\x07\x1b[?2026$pReady"), { done: true, output: "\x1b]11;?\x07\x1b[?2026$pReady" });
  assert.equal(splitGate.isPending(), false);
  assert.deepEqual(splitGate.feed("next"), { done: true, output: "next" });

  // 2. Early capability probe without OSC 133;C releases immediately without dropping bytes
  const probeGate = createLiveStartGate();
  assert.deepEqual(probeGate.feed("agy\r\n"), { done: false, output: "" });
  assert.deepEqual(probeGate.feed("\x1b]11;?\x07\x1b[c"), { done: true, output: "agy\r\n\x1b]11;?\x07\x1b[c" });

  // 3. Timeout flush returns buffered plain output instead of discarding it
  const timeoutGate = createLiveStartGate();
  assert.deepEqual(timeoutGate.feed("Python 3.12\r\n>>> "), { done: false, output: "" });
  assert.equal(timeoutGate.flush(), "Python 3.12\r\n>>> ");
  assert.equal(timeoutGate.isPending(), false);
});

test("TerminalWorkspace sidebar tabs support double-click and F2 inline title renaming without DOM teardown", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for DOM double-click test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-tw-rename-");
  const rendererDir = path.resolve(__dirname, "..", "src", "renderer");
  const htmlFile = path.join(tmpDir, "harness.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<style>.hidden{display:none !important;}</style>` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `</head><body><section id="terminal-workspace-panel" class="terminal-workspace-panel"></section><script>` +
      `window.escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.LazyPanels = { loadSequential: () => Promise.resolve(), loadScript: () => Promise.resolve() };` +
      `window.Terminal = class { constructor(){ this.options={}; this.cols=120; this.rows=32; this.ta=null; this.buffer={active:{length:0,getLine:()=>null}}; }` +
      `loadAddon(){} open(el){ el.innerHTML='<div class="xterm"><textarea class="xterm-helper-textarea"></textarea></div>'; this.ta=el.querySelector("textarea"); }` +
      `write(){} clear(){} scrollToBottom(){} onData(){return{dispose(){}}} onTitleChange(){return{dispose(){}}} registerLinkProvider(){return{dispose(){}}} attachCustomKeyEventHandler(){} focus(){ this.ta?.focus(); } dispose(){} };` +
      `window.FitAddon = { FitAddon: class { fit(){} } };` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-suggest.js")).href}"></script>` +
      require("./helpers/terminal-workspace-html")() +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1000, height: 680 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    await page.evaluate(async () => {
      let seq = 0;
      let dataCb = null;
      globalThis.__emitData = (id, data) => dataCb && dataCb({ id, data });
      globalThis.__gitCalls = [];
      globalThis.__historyReplies = {};
      const api = {
        terminalProfiles: async () => ({ ok: true, profiles: [{ id: "pwsh", label: "PowerShell", supportsIntegration: true }], defaultProfileId: "pwsh" }),
        terminalCreate: async () => ({ ok: true, id: `s_${++seq}`, cwd: "D:\\proj", shell: "PowerShell", integration: "powershell" }),
        terminalWrite: async () => ({ ok: true }),
        terminalResize: async () => ({ ok: true }),
        terminalKill: async () => ({ ok: true }),
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: () => {},
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        terminalHistory: (_, { query }) => new Promise((resolve) => {
          globalThis.__historyReplies[query] = () => resolve({ ok: true, items: [{ command: query + "-result" }] });
        }),
        gitWorkspaceChanges: async (cwd) => {
          globalThis.__gitCalls.push(cwd);
          await new Promise((r) => setTimeout(r, 20));
          return { ok: true, branch: "main", root: "D:\\proj", files: [] };
        },
      };
      globalThis.TerminalWorkspace.init({ api, state: { cwd: "D:\\proj" } });
      await globalThis.TerminalWorkspace.openContext();
      await globalThis.TerminalWorkspace.createTab();
      for (const sid of ["s_1", "s_2"]) {
        globalThis.__emitData(sid, "\x1b]6973;Cwd;D:\\proj\x07\x1b]6973;GitBranch;main\x07\x1b]133;A\x07PS > \x1b]133;B\x07");
        globalThis.__emitData(sid, "\x1b]6973;Cmd;agy\x07\x1b]133;C\x07\x1b[?1049hready\r\n");
      }
      await new Promise((r) => setTimeout(r, 40));
    });

    assert.deepEqual(await page.evaluate(() => globalThis.__gitCalls), ["D:\\proj"]);
    const readTabs = () => page.evaluate(() => [...globalThis.document.querySelectorAll("#tw-tabs .tw-tab")].map((el) => ({
      active: el.classList.contains("active"),
      title: el.querySelector(".tw-tab-title")?.textContent || "",
      hasInput: !!el.querySelector(".tw-tab-rename"),
      inputVal: el.querySelector(".tw-tab-rename")?.value ?? null,
      focused: globalThis.document.activeElement === el.querySelector(".tw-tab-rename"),
    })));

    // 1. Double-click active tab: opens input prefilled with displayed title, survives background metadata updates & IME Enter
    await page.locator("#tw-tabs .tw-tab").nth(1).locator(".tw-tab-title").dblclick();
    let list = await readTabs();
    assert.equal(list[1].hasInput, true);
    assert.equal(list[1].focused, true);
    assert.equal(list[1].inputVal, "agy");

    await page.keyboard.type("前端");
    await page.evaluate(async () => {
      globalThis.__emitData("s_2", "\x1b]6973;GitBranch;feat/ui\x07\x1b[?1049l\x1b[?1049h");
      const input = globalThis.document.querySelector(".tw-tab-rename");
      input.dispatchEvent(new globalThis.KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true, cancelable: true }));
      await new Promise((r) => setTimeout(r, 40));
    });
    list = await readTabs();
    assert.equal(list[1].hasInput, true);
    assert.equal(list[1].focused, true);

    await page.keyboard.type("调试");
    await page.keyboard.press("Enter");
    list = await readTabs();
    assert.equal(list[1].hasInput, false);
    assert.equal(list[1].title, "前端调试");

    // 2. Double-click inactive tab: activates and starts rename without DOM teardown; Escape cancels cleanly
    await page.locator("#tw-tabs .tw-tab").nth(0).locator(".tw-tab-title").dblclick();
    await page.waitForTimeout(40);
    list = await readTabs();
    assert.equal(list[0].active, true);
    assert.equal(list[0].hasInput, true);
    assert.equal(list[0].focused, true);
    await page.keyboard.type("不保存");
    await page.keyboard.press("Escape");
    list = await readTabs();
    assert.equal(list[0].hasInput, false);
    assert.equal(list[0].title, "agy");

    // 3. F2 renames and clearing to empty restores dynamic title
    await page.locator("#tw-tabs .tw-tab").nth(1).click();
    await page.locator("#tw-tabs .tw-tab").nth(1).focus();
    await page.keyboard.press("F2");
    list = await readTabs();
    assert.equal(list[1].hasInput, true);
    await page.keyboard.press("Backspace");
    await page.keyboard.press("Enter");
    list = await readTabs();
    assert.equal(list[1].title, "agy");

    await page.locator("#tw-history-btn").click();
    const history = page.locator("[data-ih-input]");
    await history.fill("old");
    await history.fill("new");
    await page.evaluate(async () => {
      const replies = globalThis.__historyReplies;
      replies.new();
      await Promise.resolve();
      replies.old();
      replies[""]();
    });
    assert.equal(await page.locator("[data-ih-preview]").textContent(), "new-result");
    await history.press("Escape");
    const stable = await page.evaluate(() => {
      const doc = globalThis.document;
      const slot = doc.querySelector(".tw-leaf-slot");
      doc.querySelector(".tw-tab:not(.active) [data-tw-tab-close]").click();
      return slot === doc.querySelector(".tw-leaf-slot") && doc.activeElement.classList.contains("xterm-helper-textarea");
    });
    assert.equal(stable, true);

    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TerminalBlocks agent activity tracker distinguishes active turns from idle CLI prompts", () => {
  const { hasInitialAgentPrompt, classifyAgentViewport, createAgentActivityTracker } = TerminalBlocks;

  // 1. Initial prompt detection
  assert.equal(hasInitialAgentPrompt("agy"), false);
  assert.equal(hasInitialAgentPrompt("agy --model gemini-4 --resume"), false);
  assert.equal(hasInitialAgentPrompt("claude --resume abc123"), false);
  assert.equal(hasInitialAgentPrompt('agy "修复测试"'), true);
  assert.equal(hasInitialAgentPrompt('claude -p "explain"'), true);
  assert.equal(hasInitialAgentPrompt("pnpm dev"), false);

  // 2. Viewport classification: idle agy screenshot & markdown prose guard vs busy indicators
  const idleAgyViewport = [
    "○ Thought for 8.7s (Tests and lint checks pass)",
    "● Edited 1 file (terminal-workspace.test.js)",
    "● Ran 2 commands (node --test)",
    "- 支持检测 `esc to interrupt` 与 ● READY 状态",
    "──────────────────────────────────────────────────────────────",
    ">",
    "──────────────────────────────────────────────────────────────",
    "┌ ● READY / Gemini 4 Neon (XHigh) [accept-edits] / pi-desktop / ⎇ main ~37",
    "└ ctx ████░░░░ 36.5% (383k/1M) | 5h ↻21m",
  ];
  const idleView = classifyAgentViewport(idleAgyViewport);
  assert.equal(idleView.state, "idle");
  assert.equal(idleView.hasInputChrome, true);

  const busyFooterView = classifyAgentViewport([
    "正在分析终端状态...",
    "──────────────────────────────────────────────────────────────",
    ">",
    "──────────────────────────────────────────────────────────────",
    "┌ ● WORKING / Gemini 4 Neon (XHigh) [accept-edits] / pi-desktop",
    "└ ctx ████░░░░ 36.5%",
  ]);
  assert.equal(busyFooterView.state, "busy");

  const busyAboveView = classifyAgentViewport([
    "• Working (12s • esc to interrupt)",
    "──────────────────────────────────────────────────────────────",
    ">",
    "──────────────────────────────────────────────────────────────",
    "┌ ● READY / Gemini 4 Neon (XHigh)",
  ]);
  assert.equal(busyAboveView.state, "busy");

  const busySpinnerView = classifyAgentViewport([
    "⠋ Thinking... 3.2s",
    "──────────────────────────────────────────────────────────────",
    ">",
  ]);
  assert.equal(busySpinnerView.state, "busy");

  // 3. Full conversation lifecycle on bare `agy` with static/dynamic READY footer
  let clock = 1000;
  const changes = [];
  const tracker = createAgentActivityTracker({
    command: "agy",
    now: () => clock,
    onChange: (flag) => changes.push({ ts: clock, busy: flag }),
  });
  assert.equal(tracker.isBusy(), false);

  // Boot banner output during bootGraceMs must stay idle
  clock = 1400;
  tracker.onOutput("Welcome to agy\r\n");
  tracker.onViewportSnapshot(idleAgyViewport);
  assert.equal(tracker.isBusy(), false);

  // Typing & echo while composing must NOT trigger LIVE
  clock = 5000;
  tracker.onUserInput("修复");
  clock = 5040;
  tracker.onOutput("修复");
  clock = 5100;
  tracker.onUserInput("标签页状态");
  clock = 5140;
  tracker.onOutput("标签页状态");
  assert.equal(tracker.isBusy(), false);

  // Focus & resize repaints while idle must NOT trigger LIVE
  clock = 6000;
  tracker.onUserInput("\x1b[I");
  tracker.onResize();
  clock = 6100;
  tracker.onOutput("full screen idle repaint text exceeding 80 characters".repeat(3));
  assert.equal(tracker.isBusy(), false);

  // Pressing Enter submits the turn -> immediately LIVE
  clock = 7000;
  tracker.onUserInput("\r");
  assert.equal(tracker.isBusy(), true);

  // Streaming output + viewport busy keeps LIVE even across a 15s quiet tool pause
  clock = 7200;
  tracker.onOutput("Thinking...\r\n");
  tracker.onViewportSnapshot([
    "⠋ Running tests... 2s (esc to interrupt)",
    "──────────────────────────────────────────────────────────────",
    ">",
    "──────────────────────────────────────────────────────────────",
    "┌ ● RUNNING / Gemini 4 Neon",
  ]);
  clock = 22000;
  tracker.tick();
  assert.equal(tracker.isBusy(), true);

  // Turn completes -> returns to idle READY footer -> clears LIVE after readyIdleMs
  clock = 23000;
  tracker.onOutput("全部修复完成。\r\n");
  tracker.onViewportSnapshot([
    "全部修复完成。",
    "──────────────────────────────────────────────────────────────",
    ">",
    "──────────────────────────────────────────────────────────────",
    "┌ ● READY / Gemini 4 Neon (XHigh) [accept-edits] / pi-desktop",
    "└ ctx ████░░░░ 38.0% | 5h ↻20m",
  ]);
  assert.equal(tracker.isBusy(), true);
  clock = 24200;
  tracker.tick();
  assert.equal(tracker.isBusy(), false);

  // Periodic status bar refresh while idle (content above divider unchanged) must NOT re-trigger LIVE
  clock = 54000;
  tracker.onOutput("\x1b[2K┌ ● READY / Gemini 4 Neon (XHigh) | 5h ↻19m");
  tracker.onViewportSnapshot([
    "全部修复完成。",
    "──────────────────────────────────────────────────────────────",
    ">",
    "──────────────────────────────────────────────────────────────",
    "┌ ● READY / Gemini 4 Neon (XHigh) [accept-edits] / pi-desktop",
    "└ ctx ████░░░░ 38.0% | 5h ↻19m",
  ]);
  assert.equal(tracker.isBusy(), false);

  // Slash command like /clear must NOT falsely flash LIVE
  clock = 60000;
  tracker.onUserInput("/clear");
  clock = 60100;
  tracker.onUserInput("\r");
  clock = 60150;
  tracker.onOutput("\x1b[2J");
  assert.equal(tracker.isBusy(), false);

  // 4. OSC 9;4 progress protocol (including chunk split) & OSC 0/2 title transitions
  let t2 = 1000;
  const oscTracker = createAgentActivityTracker({ command: "claude", now: () => t2 });
  assert.equal(oscTracker.isBusy(), false);
  t2 = 2000;
  oscTracker.onOutput("\x1b]9;4;");
  assert.equal(oscTracker.isBusy(), false);
  oscTracker.onOutput("3\x07Streaming...");
  assert.equal(oscTracker.isBusy(), true);
  t2 = 4000;
  oscTracker.onOutput("\x1b]9;4;0\x07❯ ");
  assert.equal(oscTracker.isBusy(), false);
  // Trailing prompt redraw right after 9;4;0 stays idle
  t2 = 4050;
  oscTracker.onOutput("? for shortcuts");
  assert.equal(oscTracker.isBusy(), false);

  let t3 = 1000;
  const titleTracker = createAgentActivityTracker({ command: "gemini", now: () => t3 });
  t3 = 2000;
  titleTracker.onOutput("\x1b]0;✦ Working on task\x07");
  assert.equal(titleTracker.isBusy(), true);
  t3 = 5000;
  titleTracker.onOutput("\x1b]0;◇ Ready\x07");
  assert.equal(titleTracker.isBusy(), false);

  // Spinner title returning to neutral title clears busy
  t3 = 6000;
  titleTracker.onOutput("\x1b]2;⠋ Generating\x07");
  assert.equal(titleTracker.isBusy(), true);
  t3 = 8000;
  titleTracker.onOutput("\x1b]2;gemini\x07");
  assert.equal(titleTracker.isBusy(), false);

  // 5. Generic agent with no OSC/footer relies on BEL & output quiescence
  let t4 = 1000;
  const genericTracker = createAgentActivityTracker({ command: 'aider "fix bug"', now: () => t4 });
  assert.equal(genericTracker.isBusy(), true);
  t4 = 2000;
  genericTracker.onOutput("Editing app.js...\r\n");
  t4 = 2500;
  genericTracker.onOutput("Done.\x07");
  assert.equal(genericTracker.isBusy(), true);
  t4 = 3500;
  genericTracker.tick();
  assert.equal(genericTracker.isBusy(), false);

  assert.ok(changes.some((c) => c.busy === true));
  assert.equal(changes[changes.length - 1].busy, false);
});

test("TerminalWorkspace tabs only display LIVE badge when agent session or shell command is actively running", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for DOM LIVE badge test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-tw-live-");
  const rendererDir = path.resolve(__dirname, "..", "src", "renderer");
  const htmlFile = path.join(tmpDir, "harness.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<style>.hidden{display:none !important;}</style>` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `</head><body><section id="terminal-workspace-panel" class="terminal-workspace-panel"></section><script>` +
      `window.escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.LazyPanels = { loadSequential: () => Promise.resolve(), loadScript: () => Promise.resolve() };` +
      `window.__terms = [];` +
      `window.Terminal = class { constructor(){ this.options={}; this.cols=120; this.rows=32; this.lines=[]; this._onData=null;` +
      `  this.buffer={ active:{ baseY:0, get length(){ return this._lines.length; }, _lines:this.lines, getLine:(i)=>this.lines[i]!=null ? { translateToString:()=>this.lines[i] } : null } };` +
      `  window.__terms.push(this); }` +
      `loadAddon(){} open(el){ el.innerHTML='<div class="xterm"></div>'; }` +
      `write(chunk){ const plain = String(chunk||"").replace(/\\x1b\\][^\\x07]*(?:\\x07|\\x1b\\\\)|\\x1b\\[[0-9;?]*[A-Za-z]/g, ""); for (const l of plain.split(/\\r?\\n/)) { if (l.trim()) this.lines.push(l); } }` +
      `reset(){ this.lines.length = 0; } clear(){ this.lines.length = 0; } scrollToBottom(){}` +
      `onData(cb){ this._onData = cb; return { dispose(){} }; } onTitleChange(){return{dispose(){}}} registerLinkProvider(){return{dispose(){}}} attachCustomKeyEventHandler(){} focus(){} dispose(){} };` +
      `window.FitAddon = { FitAddon: class { fit(){} } };` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-suggest.js")).href}"></script>` +
      require("./helpers/terminal-workspace-html")() +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1000, height: 680 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    await page.evaluate(async () => {
      let seq = 0;
      let dataCb = null;
      globalThis.__emitData = (id, data) => dataCb && dataCb({ id, data });
      const api = {
        terminalProfiles: async () => ({ ok: true, profiles: [{ id: "pwsh", label: "PowerShell", supportsIntegration: true }], defaultProfileId: "pwsh" }),
        terminalCreate: async () => ({ ok: true, id: `s_${++seq}`, cwd: "D:\\proj", shell: "PowerShell", integration: "powershell" }),
        terminalWrite: async () => ({ ok: true }),
        terminalResize: async () => ({ ok: true }),
        terminalKill: async () => ({ ok: true }),
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: () => {},
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        gitWorkspaceChanges: async () => ({ ok: true, branch: "main", root: "D:\\proj", files: [] }),
      };
      globalThis.TerminalWorkspace.init({ api, state: { cwd: "D:\\proj" } });
      await globalThis.TerminalWorkspace.openContext();
      await globalThis.TerminalWorkspace.createTab();

      // Tab 1: bare `agy` booted to idle READY prompt
      globalThis.__emitData("s_1", "\x1b]6973;Cwd;D:\\proj\x07\x1b]6973;GitBranch;main\x07\x1b]133;A\x07PS > \x1b]133;B\x07");
      globalThis.__emitData("s_1", "\x1b]6973;Cmd;agy\x07\x1b]133;C\x07──────────────────────────\r\n>\r\n──────────────────────────\r\n┌ ● READY / Gemini 4 Neon\r\n");

      // Tab 2: ordinary running command (`npm test`)
      globalThis.__emitData("s_2", "\x1b]6973;Cwd;D:\\proj\x07\x1b]6973;GitBranch;main\x07\x1b]133;A\x07PS > \x1b]133;B\x07");
      globalThis.__emitData("s_2", "\x1b]6973;Cmd;npm test\x07\x1b]133;C\x07Running tests...\r\n");
      await new Promise((r) => setTimeout(r, 180));
    });

    const readTabStatus = () => page.evaluate(() => [...globalThis.document.querySelectorAll("#tw-tabs .tw-tab")].map((el) => ({
      title: el.querySelector(".tw-tab-title")?.textContent || "",
      isAgentIcon: el.querySelector(".tw-tab-icon")?.dataset.iconKind === "agent",
      isRunningClass: el.classList.contains("is-running"),
      dotVisible: !el.querySelector(".tw-tab-running")?.classList.contains("hidden"),
      hasLiveTag: !!el.querySelector(".tw-tab-live-tag"),
    })));

    // 1. Idle agy tab keeps agent icon + title, does NOT show LIVE or green dot; running npm test DOES show LIVE
    let tabs = await readTabStatus();
    assert.equal(tabs[0].title, "agy");
    assert.equal(tabs[0].isAgentIcon, true);
    assert.equal(tabs[0].isRunningClass, false);
    assert.equal(tabs[0].dotVisible, false);
    assert.equal(tabs[0].hasLiveTag, false);
    assert.equal(tabs[1].title, "npm test");
    assert.equal(tabs[1].isRunningClass, true);
    assert.equal(tabs[1].dotVisible, true);
    assert.equal(tabs[1].hasLiveTag, true);

    // 2. When agy receives an active turn (OSC 9;4;3), Tab 1 becomes LIVE; when npm test finishes (133;D), Tab 2 clears LIVE
    await page.evaluate(async () => {
      globalThis.__emitData("s_1", "\x1b]9;4;3\x07Thinking...\r\n");
      globalThis.__emitData("s_2", "\x1b]133;D;0\x07\x1b]133;A\x07PS > \x1b]133;B\x07");
      await new Promise((r) => setTimeout(r, 40));
    });
    tabs = await readTabStatus();
    assert.equal(tabs[0].isRunningClass, true);
    assert.equal(tabs[0].dotVisible, true);
    assert.equal(tabs[0].hasLiveTag, true);
    assert.equal(tabs[1].isRunningClass, false);
    assert.equal(tabs[1].dotVisible, false);
    assert.equal(tabs[1].hasLiveTag, false);

    // 3. When agy finishes its turn (OSC 9;4;0), Tab 1 clears LIVE while staying an agent tab
    await page.evaluate(async () => {
      globalThis.__emitData("s_1", "\x1b]9;4;0\x07Done.\r\n┌ ● READY / Gemini 4 Neon\r\n");
      await new Promise((r) => setTimeout(r, 40));
    });
    tabs = await readTabStatus();
    assert.equal(tabs[0].title, "agy");
    assert.equal(tabs[0].isAgentIcon, true);
    assert.equal(tabs[0].isRunningClass, false);
    assert.equal(tabs[0].dotVisible, false);
    assert.equal(tabs[0].hasLiveTag, false);

    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("OutputCoalescer batches burst frames while preserving zero-latency leading-edge echo and Ctrl+C priority", async () => {
  const flushed = [];
  let fakeNow = 1000;
  const coalescer = new OutputCoalescer({
    intervalMs: 12,
    maxBytes: 32 * 1024,
    now: () => fakeNow,
    onFlush: (chunk) => flushed.push(chunk),
  });

  // 1. Leading-edge flush when idle: immediate 0ms delivery
  coalescer.push("a");
  assert.deepEqual(flushed, ["a"]);

  // 2. Rapid burst within intervalMs coalesces into one IPC batch
  fakeNow = 1002;
  coalescer.push("b");
  coalescer.push("c");
  coalescer.push("d");
  assert.deepEqual(flushed, ["a"]);

  // 3. prioritizeNext() flushes pending batch immediately and allows next Ctrl+C response through at 0ms
  coalescer.prioritizeNext();
  assert.deepEqual(flushed, ["a", "bcd"]);
  coalescer.push("^C\r\n");
  assert.deepEqual(flushed, ["a", "bcd", "^C\r\n"]);

  // 4. Oversized chunk splits cleanly at maxBytes boundary
  const big = "Z".repeat(70 * 1024);
  coalescer.push(big);
  assert.equal(flushed.slice(3).join(""), big);
  assert.ok(flushed.slice(3).every((part) => part.length <= 32 * 1024));

  // 5. Timed flush fires after intervalMs
  fakeNow = 1004;
  coalescer.push("tail-1");
  coalescer.push("tail-2");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(flushed[flushed.length - 1], "tail-1tail-2");
  coalescer.dispose();
});

test("TerminalManager supports ConPTY DA1 handshake, flow control with Ctrl+C bypass, resize dedup, and pre-ready close", async () => {
  const dir = createTempDir("pi-tm-opt-");
  try {
    // 1. Modern ConPTY buildNumber boost for xterm.js reflow
    assert.deepEqual(
      detectWindowsPtyMeta("10.0.19045", { useConptyDll: true }),
      { backend: "conpty", buildNumber: CONPTY_MODERN_BUILD },
    );

    // 2. ConPTY startup DA1 interceptor handles split ESC[c once and passes later TUI queries through
    const replies = [];
    const da1 = createConptyDa1Interceptor({ writeReply: (r) => replies.push(r) });
    assert.equal(da1.process("\x1b[1t\x1b["), "\x1b[1t");
    assert.equal(da1.hasCarry(), true);
    assert.equal(da1.process("c\x1b[?1004h"), "\x1b[?1004h");
    assert.deepEqual(replies, ["\x1b[?1;2c"]);
    assert.equal(da1.isPending(), false);
    assert.equal(da1.process("\x1b[c"), "\x1b[c");
    assert.equal(replies.length, 1);

    // 3. TerminalManager flow control (pause/resume), Ctrl+C priority resume, resize dedup, exit flush & pre-ready kill
    const sent = [];
    const fakeSender = {
      id: 88,
      isDestroyed: () => false,
      once: () => {},
      send: (ch, payload) => sent.push({ ch, payload }),
    };
    const procs = [];
    const fakePty = {
      spawn: (file, args, opts) => {
        const proc = {
          file,
          args,
          opts,
          writes: [],
          resizes: [],
          paused: 0,
          resumed: 0,
          killed: false,
          _isReady: true,
          _deferreds: [],
          _agent: {
            _useConptyDll: !!opts.useConptyDll,
            _agentKilled: false,
            kill() { this._agentKilled = true; },
          },
          onData: (cb) => { proc._onData = cb; },
          onExit: (cb) => { proc._onExit = cb; },
          write: (d) => proc.writes.push(d),
          resize: (c, r) => proc.resizes.push([c, r]),
          pause: () => { proc.paused += 1; },
          resume: () => { proc.resumed += 1; },
          kill: () => { proc.killed = true; },
          _close: () => {},
        };
        procs.push(proc);
        return proc;
      },
    };

    const manager = new TerminalManager({
      pty: fakePty,
      fs,
      path,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      homeDir: dir,
      osRelease: "10.0.19045",
      useConptyDll: true,
      outputCoalesceMs: 15,
      flowHighWatermark: 10000,
      flowLowWatermark: 3000,
    });
    manager.fs = {
      ...fs,
      existsSync: (target) => /powershell\.exe$/i.test(target) || fs.existsSync(target),
      statSync: fs.statSync.bind(fs),
      promises: fs.promises,
    };

    const created = manager.create(fakeSender, { cwd: dir, cols: 120, rows: 32, flowControl: true });
    assert.equal(created.windowsPty.buildNumber, CONPTY_MODERN_BUILD);
    assert.equal(procs[0].opts.useConptyDll, true);

    // Resize deduplication skips identical dimensions
    manager.resize(fakeSender, created.id, 120, 32);
    assert.equal(procs[0].resizes.length, 0);
    manager.resize(fakeSender, created.id, 140, 40);
    assert.deepEqual(procs[0].resizes, [[140, 40]]);

    // Initial DA1 from OpenConsole is answered and stripped before reaching renderer
    procs[0]._onData("\x1b[c\x1b[?9001hhello");
    assert.deepEqual(procs[0].writes, ["\x1b[?1;2c"]);
    assert.equal(sent[0].payload.data, "\x1b[?9001hhello");

    // Exceeding high watermark pauses PTY; Ctrl+C immediately resumes PTY and writes \x03
    procs[0]._onData("X".repeat(12000));
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(procs[0].paused, 1);
    manager.write(fakeSender, created.id, "\x03");
    assert.equal(procs[0].resumed, 1);
    assert.equal(procs[0].writes[procs[0].writes.length - 1], "\x03");

    // Buffered output flushes BEFORE terminal:exit on natural exit
    procs[0]._onData("chunk-1");
    procs[0]._onData("chunk-final");
    procs[0]._onExit({ exitCode: 0, signal: 0 });
    const lastTwo = sent.slice(-2);
    assert.equal(lastTwo[0].ch, "terminal:data");
    assert.ok(lastTwo[0].payload.data.includes("chunk-final"));
    assert.equal(lastTwo[1].ch, "terminal:exit");

    // Pre-ready close forces agent.kill() even when WindowsTerminal._isReady is false
    const second = manager.create(fakeSender, { cwd: dir });
    procs[1]._isReady = false;
    procs[1]._deferreds = [{ run: () => {} }];
    manager.kill(fakeSender, second.id);
    assert.equal(procs[1].killed, true);
    assert.equal(procs[1]._agent._agentKilled, true);
    assert.equal(procs[1]._deferreds.length, 0);

    // Async validateInputAsync checks commands & paths without sync blocking
    fs.writeFileSync(path.join(dir, "sample.txt"), "ok", "utf8");
    const val = await manager.validateInputAsync(fakeSender, "", {
      commands: ["echo", "nonexistent_cmd_abc_999"],
      paths: ["sample.txt", "missing.txt"],
      cwd: dir,
    });
    assert.equal(val.commands.echo, true);
    assert.equal(val.commands.nonexistent_cmd_abc_999, false);
    assert.equal(val.paths["sample.txt"], true);
    assert.equal(val.paths["missing.txt"], false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalBlockStream supports livePassthrough, lazy plainOutput invalidation on reset, and Windows Ctrl+C exit code", () => {
  const { TerminalBlockStream } = TerminalBlocks;
  const events = [];
  const stream = new TerminalBlockStream({
    cwd: "D:\\proj",
    shell: "PowerShell",
    hasIntegration: true,
    onUpdate: (ev) => events.push(ev.type),
  });

  // 1. Live passthrough skips hidden grid work and block_output updates while preserving OSC 133/6973 lifecycle
  stream.setLivePassthrough(true);
  stream.beginSubmittedCommand("agy");
  stream.feed("\x1b]133;C\x07\x1b[32mLarge streaming output\r\n".repeat(10));
  assert.equal(stream.activeBlock.grid.hasContent, false);
  assert.equal(events.includes("block_output"), false);
  stream.feed("\x1b]6973;Cwd;D:\\proj\\sub\x07\x1b]133;D;-1073741510\x07\x1b]133;A\x07PS > \x1b]133;B\x07");
  assert.equal(stream.cwd, "D:\\proj\\sub");
  assert.equal(stream.blocks[0].status, "interrupted");
  assert.equal(stream.blocks[0].exitCode, -1073741510);

  // 2. Lazy plainOutput properly invalidates across grid.reset() + write()
  stream.setLivePassthrough(false);
  stream.beginSubmittedCommand("echo hi");
  stream.feed("\x1b]133;C\x07first\r\n");
  assert.equal(stream.activeBlock.plainOutput, "first");
  stream.activeBlock.grid.reset();
  stream.activeBlock.grid.write("second\r\n");
  assert.equal(stream.activeBlock.plainOutput, "second");
});

test("TerminalUnicode provides Unicode 11+ cell widths for emoji, VS16, ZWJ, CJK, and narrow UI symbols", () => {
  const { wcwidth, charProperties, enableUnicode11 } = TerminalUnicode;

  // Narrow UI symbols & ASCII stay width 1
  for (const ch of ["a", ">", "▸", "●", "⣿", "⚙", "⎇", "↻", "▒", "─", "┌", "└", "…", "•", "⚠"]) {
    assert.equal(wcwidth(ch.codePointAt(0)), 1, `expected narrow width 1 for ${ch}`);
  }
  // CJK & fullwidth punctuation & modern emoji presentation characters are width 2
  for (const ch of ["该", "已", "，", "：", "。", "、", "；", "📎", "✨", "⚡", "🚀", "✅", "❌"]) {
    assert.equal(wcwidth(ch.codePointAt(0)), 2, `expected wide width 2 for ${ch}`);
  }
  // Zero-width & control characters
  for (const cp of [0x00, 0x1b, 0x0301, 0x200b, 0x200d, 0xfe0f]) {
    assert.equal(wcwidth(cp), 0, `expected zero width for U+${cp.toString(16)}`);
  }

  // VS16 upgrades text-presentation pictograph (⚙ + U+FE0F -> width 2, joined into preceding cell)
  const gearProp = charProperties(0x2699, 0);
  assert.equal((gearProp >> 1) & 3, 1);
  assert.equal(gearProp & 1, 0);
  const gearEmojiProp = charProperties(0xfe0f, gearProp);
  assert.equal((gearEmojiProp >> 1) & 3, 2);
  assert.equal(gearEmojiProp & 1, 1);

  // ZWJ joins following pictograph into single 2-cell glyph
  const baseEmoji = charProperties(0x1f469, 0);
  const zwjProp = charProperties(0x200d, baseEmoji);
  assert.equal(zwjProp & 1, 1);
  const joinedEmoji = charProperties(0x1f4bb, zwjProp);
  assert.equal(joinedEmoji & 1, 1);
  assert.equal((joinedEmoji >> 1) & 3, 2);

  // enableUnicode11 registers version "11" once and activates it cleanly
  const registered = [];
  const fakeTerm = {
    unicode: {
      versions: ["6"],
      activeVersion: "6",
      register(provider) {
        registered.push(provider);
        this.versions.push(provider.version);
      },
    },
  };
  assert.equal(enableUnicode11(fakeTerm), true);
  assert.equal(fakeTerm.unicode.activeVersion, "11");
  assert.equal(registered.length, 1);
  assert.equal(enableUnicode11(fakeTerm), true);
  assert.equal(registered.length, 1);
  assert.equal(enableUnicode11(null), false);
});

test("TerminalManager falls back from useConptyDll when spawn fails, honors PI_DESKTOP_CONPTY_DLL=0, and OutputCoalescer preserves UTF-16 surrogate pairs", () => {
  const dir = createTempDir("pi-conpty-fb-");
  try {
    const fakeSender = { id: 91, isDestroyed: () => false, once: () => {}, send: () => {} };
    const spawnCalls = [];
    const fakePty = {
      fork: () => {},
      spawn: (file, args, opts) => {
        spawnCalls.push(opts);
        if (opts.useConptyDll) throw new Error("Cannot launch conpty.dll");
        return {
          onData: () => {},
          onExit: () => {},
          write: () => {},
          resize: () => {},
          kill: () => {},
        };
      },
    };

    // 1. Spawn failure with useConptyDll: true automatically falls back to system ConPTY and reports OS buildNumber
    const manager = new TerminalManager({
      pty: fakePty,
      fs: {
        ...fs,
        existsSync: (target) => /powershell\.exe$/i.test(target) || fs.existsSync(target),
        statSync: fs.statSync.bind(fs),
      },
      path,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      homeDir: dir,
      osRelease: "10.0.19045",
      useConptyDll: true,
    });
    const res = manager.create(fakeSender, { cwd: dir });
    assert.equal(spawnCalls.length, 2);
    assert.equal(spawnCalls[0].useConptyDll, true);
    assert.equal(spawnCalls[1].useConptyDll, undefined);
    assert.deepEqual(res.windowsPty, { backend: "conpty", buildNumber: 19045 });
    manager.kill(fakeSender, res.id);

    // 2. PI_DESKTOP_CONPTY_DLL=0 disables bundled conpty.dll auto-selection
    const optOutManager = new TerminalManager({
      pty: fakePty,
      fs,
      path,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", PI_DESKTOP_CONPTY_DLL: "0" },
      homeDir: dir,
      osRelease: "10.0.19045",
    });
    assert.equal(optOutManager.useConptyDll, false);

    // 3. OutputCoalescer never splits a UTF-16 surrogate pair (e.g. 📎) across maxBytes chunk boundaries
    const chunks = [];
    const coalescer = new OutputCoalescer({
      maxBytes: 1024,
      onFlush: (c) => chunks.push(c),
    });
    const payload = `${"A".repeat(1023)}📎${"B".repeat(20)}`;
    coalescer.push(payload);
    assert.equal(chunks.length, 2);
    assert.equal(chunks.join(""), payload);
    assert.equal(chunks[0].endsWith("📎"), true);
    assert.equal(chunks[1].startsWith("B"), true);
    coalescer.dispose();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("Real @xterm/xterm with TerminalUnicode + .tw-xterm-host CSS computes accurate emoji widths, FitAddon bounds, and single-line LIVE header", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for xterm Unicode/FitAddon DOM test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-xterm-u11-");
  const rootDir = path.resolve(__dirname, "..");
  const rendererDir = path.join(rootDir, "src", "renderer");
  const htmlFile = path.join(tmpDir, "xterm-check.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "css", "xterm.css")).href}" />` +
      `<style>body{margin:0;width:900px;height:500px;}.wrap{display:flex;flex-direction:column;width:900px;height:500px;}</style>` +
      `</head><body><div class="tw-shell wrap" data-tw-theme="follow-app"><div class="tw-live-block-head" id="hdr">` +
      `<div class="tw-live-hdr-main"><div class="tw-live-hdr-meta">` +
      `<span class="tw-hdr-rt">v24.18.0</span><span class="tw-hdr-cwd">D:\\Very\\Long\\Workspace\\Directory\\Path\\pi-desktop\\sub\\project</span>` +
      `<span class="tw-hdr-git">git:(<strong>main</strong>)</span><span class="tw-hdr-stats">48 • <em class="add">+2090</em> <em class="del">-169</em></span>` +
      `<span class="tw-hdr-dur">(19m 38.09s)</span></div><div class="tw-live-hdr-cmd"><code>agy</code></div></div>` +
      `</div><div class="tw-xterm-host" id="host"></div></div>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-unicode.js")).href}"></script>` +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 920, height: 540 } });
    await page.goto(pathToFileURL(htmlFile).href);

    const result = await page.evaluate(() => new Promise((resolve) => {
      const host = globalThis.document.getElementById("host");
      const hdr = globalThis.document.getElementById("hdr");
      const term = new globalThis.Terminal({
        fontSize: 13,
        lineHeight: 1.42,
        scrollback: 1000,
        allowProposedApi: true,
        theme: { background: "#ffffff", foreground: "#18181b" },
      });
      const fitAddon = new globalThis.FitAddon.FitAddon();
      term.loadAddon(fitAddon);
      const unicodeEnabled = globalThis.TerminalUnicode.enableUnicode11(term);
      term.open(host);
      fitAddon.fit();

      const hostRect = host.getBoundingClientRect();
      const screenRect = host.querySelector(".xterm-screen").getBoundingClientRect();
      const hostBg = globalThis.getComputedStyle(host).backgroundColor;
      const xtermBg = globalThis.getComputedStyle(host.querySelector(".xterm")).backgroundColor;
      const viewportStyle = globalThis.getComputedStyle(host.querySelector(".xterm-viewport"));
      const viewportBg = viewportStyle.backgroundColor;
      const viewportOverflowY = viewportStyle.overflowY;
      const hdrHeight1 = hdr.getBoundingClientRect().height;
      hdr.querySelector(".tw-hdr-dur").textContent = "(120m 59.99s)";
      const hdrHeight2 = hdr.getBoundingClientRect().height;

      const probes = ["▸", "📎", "✨", "⚡", "该", "⚙", "⚙\uFE0F", "⚠\uFE0F"];
      const widths = {};
      let idx = 0;
      const step = () => {
        if (idx >= probes.length) {
          const activeVersion = term.unicode.activeVersion;
          term.dispose();
          resolve({
            unicodeEnabled,
            activeVersion,
            widths,
            screenFitsInHostWidth: screenRect.right <= hostRect.right + 1,
            screenFitsInHostHeight: screenRect.bottom <= hostRect.bottom + 1,
            hostBg,
            xtermBg,
            viewportBg,
            viewportOverflowY,
            hdrHeightStable: hdrHeight1 === hdrHeight2,
            hdrHeight1,
          });
          return;
        }
        const ch = probes[idx++];
        term.write(`\r\x1b[2K${ch}`, () => {
          widths[ch] = term.buffer.active.cursorX;
          step();
        });
      };
      step();
    }));

    assert.equal(result.unicodeEnabled, true);
    assert.equal(result.activeVersion, "11");

    assert.equal(result.widths["▸"], 1);
    assert.equal(result.widths["📎"], 2);
    assert.equal(result.widths["✨"], 2);
    assert.equal(result.widths["⚡"], 2);
    assert.equal(result.widths["该"], 2);
    assert.equal(result.widths["⚙"], 1);
    assert.equal(result.widths["⚙\uFE0F"], 2);
    assert.equal(result.widths["⚠\uFE0F"], 2);
    assert.equal(result.screenFitsInHostWidth, true);
    assert.equal(result.screenFitsInHostHeight, true);
    assert.equal(result.hostBg, "rgb(255, 255, 255)");
    assert.equal(result.xtermBg, "rgb(255, 255, 255)");
    assert.equal(result.viewportBg, "rgba(0, 0, 0, 0)");
    assert.equal(result.viewportOverflowY, "hidden");
    assert.equal(result.hdrHeightStable, true);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Sidebar toggle, sidebar border click/drag, and inner drawer use atomic xterm+PTY resize with zero split-brain duplication", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for sidebar/terminal atomic resize DOM test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-xterm-resize-");
  const rootDir = path.resolve(__dirname, "..");
  const rendererDir = path.join(rootDir, "src", "renderer");
  const htmlFile = path.join(tmpDir, "sidebar-resize-check.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "css", "xterm.css")).href}" />` +
      `<style>body{margin:0;width:1160px;height:680px;overflow:hidden;}#app{display:flex;width:1160px;height:680px;}#main{flex:1;min-width:0;position:relative;}</style>` +
      `</head><body data-view="terminal">` +
      `<div id="app">` +
      `  <aside id="sidebar" style="width:280px"><button id="btn-sidebar" type="button"></button><nav class="sidebar-nav"><button id="btn-sidebar-tools"></button></nav></aside>` +
      `  <div id="sidebar-resizer"></div>` +
      `  <main id="main"><section id="terminal-workspace-panel" class="terminal-workspace-panel"></section></main>` +
      `</div>` +
      `<script>` +
      `window.escapeHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.PiTooltip = { setText() {} };` +
      `window.PiResizer = { bind() {} };` +
      `window.Shortcuts = { register() {}, groups: () => [] };` +
      `window.PiMemoryCache = { LruCache: class { get() {} set() {} delete() {} keys() { return []; } }, textFingerprint: (s) => String(s || "").length };` +
      `window.state = { sidebarCollapsed: false, inspectorOpen: false, cwd: "D:\\\\proj", activeMsgCount: 0 };` +
      `window.els = {` +
      `  sidebar: document.getElementById("sidebar"),` +
      `  btnSidebar: document.getElementById("btn-sidebar"),` +
      `  sidebarResizer: document.getElementById("sidebar-resizer"),` +
      `  shortcutsOverlay: document.createElement("div"),` +
      `  shortcutsModal: document.createElement("div"),` +
      `  appModalOverlay: Object.assign(document.createElement("div"), { className: "hidden" }),` +
      `  modalOverlay: Object.assign(document.createElement("div"), { className: "hidden" }),` +
      `};` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-unicode.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-suggest.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "sidebar-layout.js")).href}"></script>` +
      require("./helpers/terminal-workspace-html")() +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1180, height: 700 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    const report = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      await new Promise((r) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(r)))); // wait past initSidebar's 2-rAF no-anim class removal
      const sidebar = globalThis.document.getElementById("sidebar");
      const btnSidebar = globalThis.document.getElementById("btn-sidebar");
      const resizer = globalThis.document.getElementById("sidebar-resizer");

      const terminalViewTransition = globalThis.getComputedStyle(sidebar).transitionDuration;
      globalThis.document.body.dataset.view = "session";
      const sessionViewTransition = globalThis.getComputedStyle(sidebar).transitionDuration;
      globalThis.document.body.dataset.view = "terminal";

      let dataCb = null;
      const resizeEvents = [];
      let ptyCols = 120;
      let xtermCols = 120;
      let prevDynamicLines = 0;
      let tick = 0;
      let splitBrainSamples = 0;

      const origResize = globalThis.Terminal.prototype.resize;
      globalThis.Terminal.prototype.resize = function wrappedResize(cols, rows) {
        xtermCols = cols;
        return origResize.call(this, cols, rows);
      };

      const eraseLines = (n) => {
        if (n <= 0) return "";
        let s = "";
        for (let i = 0; i < n; i += 1) s += `\x1b[2K${i < n - 1 ? "\x1b[1A" : ""}`;
        return `${s}\x1b[G`;
      };
      const dynamicFrame = (cols) => {
        const line = `Spinner tick=${tick} ${"W".repeat(86)}`;
        const rows = Math.max(1, Math.ceil(line.length / Math.max(20, cols)));
        return { text: `${line}\r\n> prompt`, rows: rows + 1 };
      };
      const bannerText = "   AA    Antigravity CLI 1.5.25\r\n  AAAA   D:/Projects/pi-desktop\r\n\r\n";
      const emitDynamic = () => {
        const f = dynamicFrame(ptyCols);
        dataCb?.({ id: "s_1", data: eraseLines(prevDynamicLines) + f.text });
        prevDynamicLines = f.rows;
      };
      const emitFullRedraw = () => {
        const f = dynamicFrame(ptyCols);
        dataCb?.({ id: "s_1", data: `\x1b[2J\x1b[3J\x1b[H${bannerText}${f.text}` });
        prevDynamicLines = f.rows;
      };

      const api = {
        terminalProfiles: async () => ({ ok: true, profiles: [{ id: "pwsh", label: "PowerShell", supportsIntegration: true }], defaultProfileId: "pwsh" }),
        terminalCreate: async (opts) => {
          ptyCols = opts?.cols || 120;
          return {
            ok: true,
            id: "s_1",
            cwd: "D:\\proj",
            shell: "PowerShell",
            integration: "powershell",
            windowsPty: { backend: "conpty", buildNumber: 22621 },
          };
        },
        terminalWrite: async () => ({ ok: true }),
        terminalAck: () => {},
        terminalResize: async (_id, cols, rows) => {
          ptyCols = cols;
          resizeEvents.push({ cols, rows, t: Math.round(performance.now()) });
          emitFullRedraw();
          return { ok: true };
        },
        terminalKill: async () => ({ ok: true }),
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: () => {},
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        gitWorkspaceChanges: async () => ({ ok: true, branch: "main", root: "D:\\proj", files: [] }),
      };

      // Force classic xterm canvas so xterm is immediately visible and active
      globalThis.localStorage.setItem("piDesktop.tw.viewMode", "classic");
      globalThis.TerminalWorkspace.init({ api, state: globalThis.state });
      await globalThis.TerminalWorkspace.openContext();
      await wait(120);

      // Start simulated inline Ink/agy session with banner + ticking dynamic footer
      dataCb?.({ id: "s_1", data: bannerText });
      emitDynamic();
      await wait(60);

      const initialResizes = resizeEvents.length;
      const tickIv = setInterval(() => {
        tick += 1;
        if (xtermCols !== ptyCols) splitBrainSamples += 1;
        emitDynamic();
      }, 40);

      // 1. Click left project sidebar toggle to collapse (280 -> 56)
      btnSidebar.click();
      await wait(380);
      const afterCollapseCount = resizeEvents.length - initialResizes;
      const colsAfterCollapse = ptyCols;

      // 2. Click left project sidebar toggle again to expand (56 -> 280)
      btnSidebar.click();
      await wait(380);
      const afterExpandCount = resizeEvents.length - initialResizes - afterCollapseCount;
      const colsAfterExpand = ptyCols;

      // Stub setPointerCapture for synthetic PointerEvent dispatch in headless DOM
      resizer.setPointerCapture = () => {};
      // 3. Plain click on sidebar border (#sidebar-resizer) without dragging must cause 0 resizes
      const beforeBorderClick = resizeEvents.length;
      resizer.dispatchEvent(new globalThis.PointerEvent("pointerdown", { button: 0, clientX: 280, pointerId: 1, bubbles: true }));
      resizer.dispatchEvent(new globalThis.PointerEvent("pointerup", { button: 0, clientX: 280, pointerId: 1, bubbles: true }));
      await wait(200);
      const resizesOnBorderClick = resizeEvents.length - beforeBorderClick;

      // 4. Dragging #sidebar-resizer freezes intermediate resizes and commits once on pointerup
      const beforeBorderDrag = resizeEvents.length;
      resizer.dispatchEvent(new globalThis.PointerEvent("pointerdown", { button: 0, clientX: 280, pointerId: 2, bubbles: true }));
      for (const x of [310, 340, 370, 400]) {
        resizer.dispatchEvent(new globalThis.PointerEvent("pointermove", { button: 0, clientX: x, pointerId: 2, bubbles: true }));
        await wait(25);
      }
      const resizesDuringDrag = resizeEvents.length - beforeBorderDrag;
      resizer.dispatchEvent(new globalThis.PointerEvent("pointerup", { button: 0, clientX: 400, pointerId: 2, bubbles: true }));
      await wait(200);
      const resizesAfterDragUp = resizeEvents.length - beforeBorderDrag;

      // 5. Toggling inner terminal sidebar (#tw-sidebar-btn) commits atomically with 1 resize
      const beforeInnerToggle = resizeEvents.length;
      globalThis.document.getElementById("tw-sidebar-btn").click();
      await wait(200);
      const resizesOnInnerToggle = resizeEvents.length - beforeInnerToggle;

      clearInterval(tickIv);
      await wait(40);

      // Inspect rendered xterm rows for banner integrity (must appear exactly once, never duplicated or eaten)
      const renderedRows = [...globalThis.document.querySelectorAll(".tw-xterm-host .xterm-rows > div")]
        .map((el) => el.textContent || "")
        .filter((s) => s.trim().length > 0);
      const bannerHits = renderedRows.filter((s) => s.includes("Antigravity CLI 1.5.25")).length;
      const spinnerHits = renderedRows.filter((s) => s.includes("Spinner tick=")).length;

      return {
        terminalViewTransition,
        sessionViewTransition,
        afterCollapseCount,
        afterExpandCount,
        colsAfterCollapse,
        colsAfterExpand,
        resizesOnBorderClick,
        resizesDuringDrag,
        resizesAfterDragUp,
        resizesOnInnerToggle,
        bannerHits,
        spinnerHits,
        splitBrainSamples,
      };
    });

    assert.deepEqual(errors, []);
    assert.equal(report.terminalViewTransition, "0s");
    assert.equal(report.sessionViewTransition, "0.18s"); // 普通会话跟随 --motion-layout，终端仍禁用宽度过渡。
    assert.equal(report.afterCollapseCount, 1);
    assert.equal(report.afterExpandCount, 1);
    assert.ok(report.colsAfterCollapse > report.colsAfterExpand);
    assert.equal(report.resizesOnBorderClick, 0);
    assert.equal(report.resizesDuringDrag, 0);
    assert.equal(report.resizesAfterDragUp, 1);
    assert.equal(report.resizesOnInnerToggle, 1);
    assert.equal(report.splitBrainSamples, 0);
    assert.equal(report.bannerHits, 1);
    assert.equal(report.spinnerHits, 1);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TerminalWorkspace xterm supports Ctrl+C copy-on-selection, Ctrl+V text paste with image fallback, and right-click context menu", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for xterm copy/paste DOM test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-xterm-clip-");
  const rootDir = path.resolve(__dirname, "..");
  const rendererDir = path.join(rootDir, "src", "renderer");
  const htmlFile = path.join(tmpDir, "xterm-clipboard-check.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "css", "xterm.css")).href}" />` +
      `<style>body{margin:0;width:1000px;height:620px;overflow:hidden;}#terminal-workspace-panel{width:1000px;height:620px;position:relative;}</style>` +
      `</head><body data-view="terminal">` +
      `<section id="terminal-workspace-panel" class="terminal-workspace-panel"></section>` +
      `<script>` +
      `window.PiPlatform = { isMac: false, isWindows: true, shortcut: (s) => s };` +
      `window.escapeHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.PiTooltip = { setText() {} };` +
      `window.PiResizer = { bind() {} };` +
      `window.state = { cwd: "D:\\\\proj" };` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-unicode.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-suggest.js")).href}"></script>` +
      require("./helpers/terminal-workspace-html")() +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1020, height: 640 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    const report = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let dataCb = null;
      const ptyWrites = [];
      let clipboardText = "hello from clipboard";
      const clipboardWrites = [];
      let capturedTerm = null;
      const origOpen = globalThis.Terminal.prototype.open;
      globalThis.Terminal.prototype.open = function wrappedOpen(parent) {
        capturedTerm = this;
        return origOpen.call(this, parent);
      };

      const api = {
        terminalProfiles: async () => ({ ok: true, profiles: [{ id: "pwsh", label: "PowerShell", supportsIntegration: true }], defaultProfileId: "pwsh" }),
        terminalCreate: async () => ({
          ok: true,
          id: "s_clip",
          cwd: "D:\\proj",
          shell: "PowerShell",
          integration: "powershell",
          windowsPty: { backend: "conpty", buildNumber: 22621 },
        }),
        terminalWrite: async (_id, data) => { ptyWrites.push(data); return { ok: true }; },
        terminalAck: () => {},
        terminalResize: async () => ({ ok: true }),
        terminalKill: async () => ({ ok: true }),
        writeClipboardText: async (text) => { clipboardWrites.push(text); clipboardText = text; return { ok: true }; },
        readClipboardText: async () => ({ ok: true, text: clipboardText }),
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: () => {},
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        gitWorkspaceChanges: async () => ({ ok: true, branch: "main", root: "D:\\proj", files: [] }),
      };

      globalThis.localStorage.setItem("piDesktop.tw.viewMode", "classic");
      globalThis.TerminalWorkspace.init({ api, state: globalThis.state });
      await globalThis.TerminalWorkspace.openContext();
      await wait(80);

      // Simulate agy enabling bracketed paste mode (?2004h) and printing sample output
      dataCb?.({ id: "s_clip", data: "\x1b[?2004hCopyTargetLine\r\n> " });
      await wait(60);

      const ta = globalThis.document.querySelector(".tw-xterm-host .xterm-helper-textarea");
      ta.focus();
      const sendKey = (type, init) => {
        const ev = new globalThis.KeyboardEvent(type, { bubbles: true, cancelable: true, ...init });
        ta.dispatchEvent(ev);
        return ev.defaultPrevented;
      };

      // 1. Ctrl+V with text in clipboard pastes via bracketed paste, never sends raw \x16
      const ctrlVPrevented = sendKey("keydown", { key: "v", code: "KeyV", keyCode: 86, ctrlKey: true });
      await wait(40);
      const afterTextPaste = ptyWrites.slice();

      // 2. Ctrl+V when clipboard has no text (e.g. screenshot/image) falls back to raw \x16 for agy image paste
      ptyWrites.length = 0;
      clipboardText = "";
      sendKey("keydown", { key: "v", code: "KeyV", keyCode: 86, ctrlKey: true });
      await wait(40);
      const afterEmptyCtrlV = ptyWrites.slice();

      // 3. Ctrl+Shift+V with empty clipboard must NOT send stray \x16
      ptyWrites.length = 0;
      const ctrlShiftVPrevented = sendKey("keydown", { key: "V", code: "KeyV", keyCode: 86, ctrlKey: true, shiftKey: true });
      await wait(40);
      const afterEmptyCtrlShiftV = ptyWrites.slice();

      // 4. Ctrl+C with active xterm selection copies text, clears selection, suppresses repeat, and does not send \x03
      ptyWrites.length = 0;
      capturedTerm.select(0, 0, 14);
      const selBeforeCtrlC = capturedTerm.getSelection();
      const ctrlCCopyPrevented = sendKey("keydown", { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true });
      await wait(30);
      const selAfterCtrlC = capturedTerm.hasSelection();
      const repeatCtrlCPrevented = sendKey("keydown", { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true, repeat: true });
      await wait(20);
      const writesDuringCopyAndRepeat = ptyWrites.slice();

      // 5. After keyup, plain Ctrl+C with no selection sends \x03 (SIGINT)
      sendKey("keyup", { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true });
      sendKey("keydown", { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true });
      await wait(20);
      const writesAfterSigint = ptyWrites.slice();

      // 6. Right-click context menu on xterm exposes Copy (when selected) & Paste
      const host = globalThis.document.querySelector(".tw-xterm-host");
      const rect = host.getBoundingClientRect();
      capturedTerm.select(0, 0, 10);
      host.dispatchEvent(new globalThis.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 40, clientY: rect.top + 40 }));
      await wait(20);
      const menu = globalThis.document.getElementById("tw-ctx-menu");
      const menuVisible = !menu.classList.contains("hidden");
      const copyBtn = menu.querySelector('[data-ctx-act="xterm-copy"]');
      const copyBtnDisabledWithSel = copyBtn ? copyBtn.disabled : true;
      copyBtn?.click();
      await wait(30);
      const afterMenuCopyWrites = clipboardWrites.slice();

      // Right-click with no selection disables Copy and Paste inserts clipboard text
      ptyWrites.length = 0;
      clipboardText = "pasted via menu";
      host.dispatchEvent(new globalThis.MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: rect.left + 40, clientY: rect.top + 40 }));
      await wait(20);
      const copyBtnDisabledNoSel = menu.querySelector('[data-ctx-act="xterm-copy"]')?.disabled;
      menu.querySelector('[data-ctx-act="xterm-paste"]')?.click();
      await wait(30);
      const afterMenuPaste = ptyWrites.slice();

      return {
        ctrlVPrevented,
        afterTextPaste,
        afterEmptyCtrlV,
        ctrlShiftVPrevented,
        afterEmptyCtrlShiftV,
        selBeforeCtrlC,
        ctrlCCopyPrevented,
        selAfterCtrlC,
        repeatCtrlCPrevented,
        writesDuringCopyAndRepeat,
        writesAfterSigint,
        menuVisible,
        copyBtnDisabledWithSel,
        afterMenuCopyWrites,
        copyBtnDisabledNoSel,
        afterMenuPaste,
      };
    });

    assert.deepEqual(errors, []);
    assert.equal(report.ctrlVPrevented, true);
    assert.deepEqual(report.afterTextPaste, ["\x1b[200~hello from clipboard\x1b[201~"]);
    assert.deepEqual(report.afterEmptyCtrlV, ["\x16"]);
    assert.equal(report.ctrlShiftVPrevented, true);
    assert.deepEqual(report.afterEmptyCtrlShiftV, []);
    assert.equal(report.selBeforeCtrlC, "CopyTargetLine");
    assert.equal(report.ctrlCCopyPrevented, true);
    assert.equal(report.selAfterCtrlC, false);
    assert.equal(report.repeatCtrlCPrevented, true);
    assert.deepEqual(report.writesDuringCopyAndRepeat, []);
    assert.deepEqual(report.writesAfterSigint, ["\x03"]);
    assert.equal(report.menuVisible, true);
    assert.equal(report.copyBtnDisabledWithSel, false);
    assert.deepEqual(report.afterMenuCopyWrites, ["CopyTargetLine", "CopyTarget"]);
    assert.equal(report.copyBtnDisabledNoSel, true);
    assert.deepEqual(report.afterMenuPaste, ["\x1b[200~pasted via menu\x1b[201~"]);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TerminalBlocks detects file:// URIs, forward-slash Windows paths, CJK paths, OSC 8 file links, and wrapped agy output/image paths", () => {
  const { TerminalBlockGrid, detectOutputLinks, extractOutputPaths, extractImagePaths, isImageFilePath } = TerminalBlocks;

  // 1. file:// URI + Windows forward/backslash + CJK + #L line anchor
  const text = [
    "Generated: file:///C:/Users/SampleUser/.gemini/antigravity-cli/brain/abc/cat.png",
    "Windows slash: C:/Users/Admin/桌面/预览图.webp",
    "Windows backslash: C:\\Users\\Admin\\shot.jpg",
    "Doc ref: docs/设计方案.md#L12-L20",
  ].join("\n");
  const links = detectOutputLinks(text);
  const fileLinks = links.filter((l) => l.kind === "file");
  assert.equal(fileLinks.length, 4);
  assert.equal(fileLinks[0].value, "file:///C:/Users/SampleUser/.gemini/antigravity-cli/brain/abc/cat.png");
  assert.equal(fileLinks[1].value, "C:/Users/Admin/桌面/预览图.webp");
  assert.equal(fileLinks[2].value, "C:\\Users\\Admin\\shot.jpg");
  assert.equal(fileLinks[3].value, "docs/设计方案.md");
  assert.equal(fileLinks[3].line, 12);

  // 2. OSC 8 file:// hyperlink renders as tw-file-link rather than external URL
  const grid = new TerminalBlockGrid({ cols: 120, screenRows: 10 });
  grid.write("\x1b]8;;file:///C:/Users/Admin/cat.png\x1b\\cat.png\x1b]8;;\x1b\\ and \x1b]8;;https://example.com\x1b\\web\x1b]8;;\x1b\\");
  const html = grid.toHtml();
  assert.match(html, /class="tw-file-link"[^>]*data-tw-file="file:\/\/\/C:\/Users\/Admin\/cat\.png"/);
  assert.match(html, /class="tw-link"[^>]*data-tw-url="https:\/\/example\.com"/);

  // 3. extractImagePaths recovers TUI bordered hard-wrapped long paths & OSC 8 file:// images
  const tuiWrapped = [
    "\x1b]8;;file:///C:/Users/Admin/osc_img.png\x1b\\view\x1b]8;;\x1b\\",
    "│ 已生成图片：C:\\Users\\SampleUser\\.gemini\\antigravity-cli\\brain\\12345678- │",
    "│ 1234-4000-8000-000000000000\\cyberpunk_cat.png                             │",
    "│ 普通源码：src/renderer/terminal-workspace.js                               │",
  ].join("\r\n");
  const allPaths = extractOutputPaths(tuiWrapped);
  const imgs = extractImagePaths(tuiWrapped);
  assert.equal(isImageFilePath("cyberpunk_cat.png"), true);
  assert.equal(isImageFilePath("terminal-workspace.js"), false);
  assert.ok(allPaths.includes("src/renderer/terminal-workspace.js"));
  assert.ok(imgs.includes("file:///C:/Users/Admin/osc_img.png"));
  assert.ok(imgs.includes("C:\\Users\\SampleUser\\.gemini\\antigravity-cli\\brain\\12345678-1234-4000-8000-000000000000\\cyberpunk_cat.png"));
  assert.equal(imgs.some((p) => p.endsWith(".js")), false);
});

test("TerminalWorkspace previews agy-generated images live and edits/auto-refreshes files in right drawer", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
      "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
      "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
      "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for terminal file preview DOM test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-tw-preview-");
  const rootDir = path.resolve(__dirname, "..");
  const rendererDir = path.join(rootDir, "src", "renderer");
  const htmlFile = path.join(tmpDir, "terminal-preview-check.html");
  const samplePngDataUrl = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-file-preview.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "css", "xterm.css")).href}" />` +
      `<style>body{margin:0;width:1180px;height:660px;overflow:hidden;}#terminal-workspace-panel{width:1180px;height:660px;position:relative;}</style>` +
      `</head><body data-view="terminal">` +
      `<section id="terminal-workspace-panel" class="terminal-workspace-panel"></section>` +
      `<script>` +
      `window.PiPlatform = { isMac: false, isWindows: true, shortcut: (s) => s };` +
      `window.escapeHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.PiTooltip = { setText() {} };` +
      `window.PiResizer = { bind() {} };` +
      `window.Markdown = { render: (s) => '<p>' + window.escapeHtml(s) + '</p>' };` +
      `window.LazyPanels = { loadSequential: async () => {} };` +
      `window.state = { cwd: "D:\\\\proj" };` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "assets", "editor", "pi-editor.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "editor-document.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-unicode.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-suggest.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-file-preview.js")).href}"></script>` +
      require("./helpers/terminal-workspace-html")() +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1200, height: 680 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    const report = await page.evaluate(async (pngUrl) => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let dataCb = null;
      const externalOpens = [];
      const files = new Map([
        ["c:\\users\\admin\\.gemini\\brain\\cat.png", {
          token: "tok_img_1",
          resolved: "C:\\Users\\Admin\\.gemini\\brain\\cat.png",
          name: "cat.png",
          kind: "image",
          ext: "png",
          url: pngUrl,
          size: 68,
          mtimeMs: 1000,
        }],
        ["d:\\proj\\src\\demo.js", {
          token: "tok_js_1",
          resolved: "D:\\proj\\src\\demo.js",
          name: "demo.js",
          kind: "text",
          ext: "js",
          text: "const x = 1;\n",
          url: "pi-preview://tok_js_1/demo.js",
          size: 13,
          mtimeMs: 2000,
        }],
        ["d:\\proj\\output\\report.md", {
          token: "tok_md_1",
          resolved: "D:\\proj\\output\\report.md",
          name: "report.md",
          kind: "markdown",
          ext: "md",
          text: "# Report\n",
          url: "pi-preview://tok_md_1/report.md",
          size: 9,
          mtimeMs: 2100,
        }],
      ]);
      const byToken = new Map([...files.values()].map((f) => [f.token, f]));
      const writes = [];

      const api = {
        terminalProfiles: async () => ({ ok: true, profiles: [{ id: "pwsh", label: "PowerShell", supportsIntegration: true }], defaultProfileId: "pwsh" }),
        terminalCreate: async () => ({ ok: true, id: "s_prev", cwd: "D:\\proj", shell: "PowerShell", integration: "powershell" }),
        terminalWrite: async () => ({ ok: true }),
        terminalAck: () => {},
        terminalResize: async () => ({ ok: true }),
        terminalKill: async () => ({ ok: true }),
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: () => {},
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        gitWorkspaceChanges: async () => ({
          ok: true,
          branch: "main",
          root: "D:\\proj",
          files: [{ path: "output/report.md", status: "?", untracked: true, add: 1, del: 0 }],
        }),
        openExternal: (u) => externalOpens.push(u),
        listDir: async () => ({ ok: true, entries: [{ name: "demo.js", kind: "file", path: "D:\\proj\\src\\demo.js" }] }),
        previewFile: async (p) => {
          const norm = String(p || "").replace(/^file:\/\/\//i, "").replace(/\//g, "\\").toLowerCase();
          const entry = files.get(norm);
          if (!entry) return { ok: false, exists: false, error: "not found" };
          return { ok: true, ...entry };
        },
        previewRead: async (token) => {
          const entry = byToken.get(token);
          return entry ? { ok: true, ...entry } : { ok: false, error: "gone" };
        },
        previewStat: async (token) => {
          const entry = byToken.get(token);
          return entry ? { ok: true, exists: true, mtimeMs: entry.mtimeMs, size: entry.size } : { ok: true, exists: false };
        },
        previewBase: async () => ({ ok: true, base: null }),
        previewWrite: async (token, text, expectedMtime) => {
          const entry = byToken.get(token);
          if (!entry) return { ok: false, error: "gone" };
          if (expectedMtime !== entry.mtimeMs) return { ok: false, conflict: true, error: "conflict" };
          entry.text = text;
          entry.mtimeMs += 100;
          entry.size = text.length;
          writes.push({ token, text });
          return { ok: true, mtimeMs: entry.mtimeMs, size: entry.size };
        },
        previewRelease: async () => ({ ok: true }),
      };

      globalThis.localStorage.setItem("piDesktop.tw.viewMode", "classic");
      globalThis.TerminalWorkspace.init({ api, state: globalThis.state });
      await globalThis.TerminalWorkspace.openContext();
      await wait(80);

      // 1. Emit wrapped agy image path + file path -> media strip & Outputs drawer both collect them
      dataCb?.({
        id: "s_prev",
        data: "│ Saved: C:\\Users\\Admin\\.gemini\\brain\\ │\r\n│ cat.png │\r\n│ Updated D:\\proj\\src\\demo.js │\r\n",
      });
      await wait(450);
      const mediaChips = globalThis.document.querySelectorAll(".tw-media-chip").length;

      // 1b. Open dedicated 产物 (outputs) drawer via footer button -> flat list shows image + terminal file + git new file
      globalThis.document.querySelector('[data-pane-action="toggle-outputs"]')?.click();
      await wait(80);
      const outImgCardsAll = globalThis.document.querySelectorAll("#tw-right-drawer .tw-out-img-card").length;
      const outFileRowsAll = globalThis.document.querySelectorAll("#tw-right-drawer .tw-out-file-row").length;
      globalThis.document.querySelector('#tw-right-drawer [data-out-filter="image"]')?.click();
      await wait(30);
      const outFileRowsWhenImageFilter = globalThis.document.querySelectorAll("#tw-right-drawer .tw-out-file-row").length;
      globalThis.document.querySelector('#tw-right-drawer [data-out-filter="all"]')?.click();
      await wait(30);

      // 2. Close drawer and click bottom 图片产物 chip -> opens under 产物 tab (not 文件), with pixel-based zoom in-place & token recovery on reload
      globalThis.document.querySelector("[data-drawer-close]")?.click();
      await wait(30);
      globalThis.document.querySelector(".tw-media-chip")?.click();
      await wait(100);
      const activeTabAfterMediaClick = globalThis.document.querySelector("#tw-right-drawer .tw-drawer-tab.active")?.dataset.drawerTab || "";
      const backLabelInOutputs = globalThis.document.querySelector("#tw-right-drawer [data-tfp-back]")?.getAttribute("aria-label") || "";
      const previewImg = globalThis.document.querySelector("#tw-right-drawer .fp-image img");
      const previewImgSrc = previewImg?.getAttribute("src") || "";

      // Single-click toggles zoom to natural pixel width (1px for 1x1 PNG) WITHOUT replacing DOM node so dblclick works
      previewImg?.click();
      await wait(20);
      const sameImgNodeAfterZoom = globalThis.document.querySelector("#tw-right-drawer .fp-image img") === previewImg;
      const zoomedImgStyleWidth = previewImg?.style.width || "";

      // Expire image token on backend and click reload -> automatically re-registers fresh token via previewFile
      const catEntry = files.get("c:\\users\\admin\\.gemini\\brain\\cat.png");
      byToken.delete(catEntry.token);
      catEntry.token = "tok_img_reopened";
      byToken.set(catEntry.token, catEntry);
      globalThis.document.querySelector("#tw-right-drawer [data-tfp-act='reload']")?.click();
      await wait(80);
      const recoveredImgSrc = globalThis.document.querySelector("#tw-right-drawer .fp-image img")?.getAttribute("src") || "";

      // Check footer left & right never overlap when drawer is open
      const fLeft = globalThis.document.querySelector(".tw-footer-left")?.getBoundingClientRect();
      const fRight = globalThis.document.querySelector(".tw-footer-right")?.getBoundingClientRect();
      const footerNoOverlap = !!(fLeft && fRight && fLeft.right <= fRight.left + 1);

      // 3. Click back -> returns to 产物 flat list with resume pill, then open demo.js directly -> CodeMirror 6 editor
      globalThis.document.querySelector("[data-tfp-back]")?.click();
      await wait(40);
      const resumeVisible = !!globalThis.document.querySelector("[data-exp-resume-preview]");
      globalThis.document.querySelector("#tw-right-drawer .tw-out-file-row")?.click();
      await wait(220);
      const hasCmEditor = !!globalThis.document.querySelector("#tw-right-drawer .cm-editor");
      const cmContent = globalThis.document.querySelector("#tw-right-drawer .cm-content");
      const initialEditorText = cmContent?.textContent || "";

      // Simulate external disk update -> polling auto-refreshes editor doc live!
      const jsFile = byToken.get("tok_js_1");
      jsFile.text = "const x = 42;\n";
      jsFile.mtimeMs = 3000;
      jsFile.size = jsFile.text.length;
      await wait(1250);
      const refreshedEditorText = globalThis.document.querySelector("#tw-right-drawer .cm-content")?.textContent || "";

      // Edit inside CodeMirror and click Save -> previewWrite persists changes
      const viewEl = globalThis.document.querySelector("#tw-right-drawer .cm-content");
      viewEl.focus();
      await wait(20);
      // Dispatch input via CM6 DOM selection / execCommand or keyboard
      globalThis.document.execCommand("insertText", false, "// edited\n");
      await wait(80);
      const saveBtnVisible = !!globalThis.document.querySelector("#tw-right-drawer [data-tfp-act='save']");
      globalThis.document.querySelector("#tw-right-drawer [data-tfp-act='save']")?.click();
      await wait(80);

      return {
        mediaChips,
        outImgCardsAll,
        outFileRowsAll,
        outFileRowsWhenImageFilter,
        activeTabAfterMediaClick,
        backLabelInOutputs,
        previewImgSrc,
        sameImgNodeAfterZoom,
        zoomedImgStyleWidth,
        recoveredImgSrc,
        footerNoOverlap,
        resumeVisible,
        hasCmEditor,
        initialEditorText,
        refreshedEditorText,
        saveBtnVisible,
        writes,
        externalOpens,
      };
    }, samplePngDataUrl);

    assert.deepEqual(errors, []);
    assert.equal(report.mediaChips, 1);
    assert.equal(report.outImgCardsAll, 1);
    assert.equal(report.outFileRowsAll, 2);
    assert.equal(report.outFileRowsWhenImageFilter, 0);
    assert.equal(report.activeTabAfterMediaClick, "outputs");
    assert.match(report.backLabelInOutputs, /产物/);
    assert.ok(report.previewImgSrc.startsWith("data:image/png;base64,"));
    assert.equal(report.sameImgNodeAfterZoom, true);
    assert.equal(report.zoomedImgStyleWidth, "1px");
    assert.ok(report.recoveredImgSrc.startsWith("data:image/png;base64,"));
    assert.equal(report.footerNoOverlap, true);
    assert.equal(report.resumeVisible, true);
    assert.equal(report.hasCmEditor, true);
    assert.match(report.initialEditorText, /const x = 1;/);
    assert.match(report.refreshedEditorText, /const x = 42;/);
    assert.equal(report.saveBtnVisible, true);
    assert.equal(report.writes.length, 1);
    assert.match(report.writes[0].text, /\/\/ edited/);
    assert.deepEqual(report.externalOpens, []);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("OutputCoalescer preserves clear/sync/cursor-hide/incomplete-escape frame boundaries and TerminalManager flushes before resize", async () => {
  // 1. Bare screen clear (\x1b[2J\x1b[H) defers leading-edge and merges with following redraw body
  const clearFlushed = [];
  let fakeNow = 2000;
  const c1 = new OutputCoalescer({
    intervalMs: 12,
    syncMaxWaitMs: 40,
    now: () => fakeNow,
    onFlush: (chunk) => clearFlushed.push(chunk),
  });
  c1.push("\x1b[2J\x1b[H");
  assert.equal(clearFlushed.length, 0);
  c1.push("\r\x1b[AAntigravity CLI 1.5.27\r\n");
  assert.equal(clearFlushed.length, 0);
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(clearFlushed, ["\x1b[2J\x1b[H\r\x1b[AAntigravity CLI 1.5.27\r\n"]);

  // 2. DEC 2026 synchronized output holds past intervalMs and flushes immediately once \x1b[?2026l closes
  fakeNow = 2100;
  c1.push("\x1b[?2026hpart-1-");
  assert.equal(clearFlushed.length, 1);
  await new Promise((r) => setTimeout(r, 18));
  assert.equal(clearFlushed.length, 1);
  c1.push("part-2\x1b[?2026l");
  assert.equal(clearFlushed.length, 2);
  assert.equal(clearFlushed[1], "\x1b[?2026hpart-1-part-2\x1b[?2026l");

  // 3. Unclosed DEC 2026 still times out cleanly at syncMaxWaitMs
  fakeNow = 2200;
  c1.push("\x1b[?2026hunterminated");
  assert.equal(clearFlushed.length, 2);
  await new Promise((r) => setTimeout(r, 65));
  assert.equal(clearFlushed.length, 3);
  assert.equal(clearFlushed[2], "\x1b[?2026hunterminated");

  // 4. Unclosed cursor-hide repaint & truncated trailing CSI defer leading-edge and merge
  fakeNow = 2300;
  c1.push("\x1b[?25l\r\x1b[8A\x1b[J");
  assert.equal(clearFlushed.length, 3);
  c1.push("Banner\x1b[?25h");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(clearFlushed[3], "\x1b[?25l\r\x1b[8A\x1b[JBanner\x1b[?25h");

  fakeNow = 2400;
  c1.push("hi\x1b[38;2;");
  assert.equal(clearFlushed.length, 4);
  c1.push("255;0;0m!");
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(clearFlushed[4], "hi\x1b[38;2;255;0;0m!");
  c1.dispose();

  // 5. TerminalManager.resize() flushes buffered pre-resize output strictly BEFORE calling pty.resize()
  const dir = createTempDir("pi-tm-resize-flush-");
  try {
    const timeline = [];
    const fakeSender = {
      id: 95,
      isDestroyed: () => false,
      once: () => {},
      send: (ch, payload) => timeline.push({ kind: "send", ch, data: payload.data }),
    };
    let proc = null;
    const fakePty = {
      spawn: (_file, _args, _opts) => {
        proc = {
          onData: (cb) => { proc._onData = cb; },
          onExit: (cb) => { proc._onExit = cb; },
          write: () => {},
          resize: (cols, rows) => timeline.push({ kind: "pty-resize", cols, rows }),
          kill: () => {},
        };
        return proc;
      },
    };
    const manager = new TerminalManager({
      pty: fakePty,
      fs: {
        ...fs,
        existsSync: (target) => /powershell\.exe$/i.test(target) || fs.existsSync(target),
        statSync: fs.statSync.bind(fs),
      },
      path,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      homeDir: dir,
      osRelease: "10.0.19045",
      useConptyDll: false,
      outputCoalesceMs: 50,
    });
    const created = manager.create(fakeSender, { cwd: dir, cols: 120, rows: 30 });
    // First idle echo flushes immediately, second chunk stays buffered in coalescer
    proc._onData("prompt> ");
    proc._onData("old-width-frame");
    assert.equal(timeline.length, 1);
    manager.resize(fakeSender, created.id, 150, 30);
    assert.equal(timeline.length, 3);
    assert.deepEqual(timeline[1], { kind: "send", ch: "terminal:data", data: "old-width-frame" });
    assert.deepEqual(timeline[2], { kind: "pty-resize", cols: 150, rows: 30 });
    manager.kill(fakeSender, created.id);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalWorkspace shields ConPTY transitional resize garble until TUI clear-redraw and flushes immediately on user input", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for ConPTY resize shield DOM test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-conpty-shield-");
  const rootDir = path.resolve(__dirname, "..");
  const rendererDir = path.join(rootDir, "src", "renderer");
  const htmlFile = path.join(tmpDir, "conpty-shield.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "css", "xterm.css")).href}" />` +
      `<style>body{margin:0;width:1200px;height:680px;overflow:hidden;}#app{display:flex;width:1200px;height:680px;}#main{flex:1;min-width:0;position:relative;}</style>` +
      `</head><body data-view="terminal">` +
      `<div id="app"><main id="main"><section id="terminal-workspace-panel" class="terminal-workspace-panel"></section></main></div>` +
      `<script>` +
      `window.escapeHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.PiTooltip = { setText() {} };` +
      `window.state = { cwd: "D:\\\\proj" };` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-unicode.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
      require("./helpers/terminal-workspace-html")() +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1220, height: 700 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    const report = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let dataCb = null;
      let initTerminalCols = 0;
      let initCreateCols = 0;
      const writes = [];
      let testPhase = 0;
      let phase1Cols = 0;
      let phase1Done = null;
      let phase2Done = null;
      const redrawSizes = [];

      const OrigTerminal = globalThis.Terminal;
      globalThis.Terminal = class TrackedTerminal extends OrigTerminal {
        constructor(opts) {
          super(opts);
          initTerminalCols = opts?.cols || 0;
          globalThis.__trackedTerm = this;
        }
      };

      const renderFrame = (cols) => {
        const rule = "─".repeat(cols);
        return (
          "      ▄▀▀▄        Antigravity CLI 1.5.27\r\n" +
          "     ▀▀▀▀▀▀       user@example.invalid (Google AI Ultra)\r\n" +
          "    ▀▀▀▀▀▀▀▀      Gemini 4 Neon (XHigh)\r\n" +
          "   ▄▀▀    ▀▀▄     D:/Projects/pi-desktop\r\n\r\n" +
          `${rule}\r\n` +
          "> prompt\r\n" +
          `${rule}\r\n` +
          "╭─ ● READY ╱ Gemini 4 Neon (XHigh) ╱ pi-desktop ╱ ⎇ main ✓\r\n" +
          "╰─ ctx ·········· 0.0% (0/1M)"
        );
      };

      const api = {
        terminalProfiles: async () => ({ ok: true, profiles: [{ id: "pwsh", label: "PowerShell", supportsIntegration: true }], defaultProfileId: "pwsh" }),
        terminalCreate: async (opts) => {
          initCreateCols = opts?.cols || 0;
          return {
            ok: true,
            id: "s_conpty",
            cwd: "D:\\proj",
            shell: "PowerShell",
            integration: "powershell",
            windowsPty: { backend: "conpty", buildNumber: 22621 },
          };
        },
        terminalWrite: (id, data) => { writes.push({ id, data }); },
        terminalAck: () => {},
        terminalResize: async (_id, cols, _rows) => {
          const phase = testPhase;
          if (phase === 1) {
            phase1Cols = cols;
            // Simulate real ConPTY +10ms garbled relative-cursor repaint that wipes Banner
            setTimeout(() => {
              dataCb?.({ id: "s_conpty", data: "\x1b[?25l\x1b[0 q\r\x1b[12A\x1b[J╭─ ● GARBLED_INTERMEDIATE" });
              phase1Done?.();
            }, 10);
          } else if (phase === 2) {
            // Second resize: simulate non-clearing output that must flush immediately on user input
            setTimeout(() => {
              dataCb?.({ id: "s_conpty", data: "\r\nheld-before-input" });
              phase2Done?.();
            }, 10);
          } else if (phase === 3) {
            redrawSizes.push([cols, _rows]);
            const frame = _rows === globalThis.__trackedTerm.rows ? renderFrame(cols) : "TEMP_ROW";
            dataCb({ id: "s_conpty", data: `\x1b[?2026h\x1b[H\x1b[2J${frame}\x1b[?2026l` });
          }
          return { ok: true };
        },
        terminalKill: async () => ({ ok: true }),
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: () => {},
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        gitWorkspaceChanges: async () => ({ ok: true, branch: "main", root: "D:\\proj", files: [] }),
      };

      globalThis.TerminalWorkspace.init({ api, state: globalThis.state });
      await globalThis.TerminalWorkspace.openContext();
      await wait(80);

      const cols1 = globalThis.__trackedTerm.cols;
      dataCb?.({ id: "s_conpty", data: `PS D:\\proj> agy\r\n\r\n${renderFrame(cols1)}` });
      await wait(60);

      const snapshotText = () => [...globalThis.document.querySelectorAll(".tw-xterm-host .xterm-rows > div")]
        .map((el) => el.textContent || "")
        .join("\n");

      // 1. Toggle inner sidebar to trigger a real ConPTY resize
      testPhase = 1;
      const p1 = new Promise((r) => { phase1Done = r; });
      globalThis.document.getElementById("tw-sidebar-btn").click();
      await p1;
      await wait(35);
      const midText = snapshotText();
      const garbledVisibleMidway = midText.includes("GARBLED_INTERMEDIATE");
      const bannerIntactMidway = (midText.match(/Antigravity CLI 1\.5\.27/g) || []).length === 1;

      // Now emit agy's clean \x1b[2J\x1b[H full redraw -> must flush immediately and atomically
      dataCb?.({ id: "s_conpty", data: `\x1b[2J\x1b[H${renderFrame(phase1Cols)}` });
      await wait(60);
      const finalText = snapshotText();
      const garbledVisibleFinal = finalText.includes("GARBLED_INTERMEDIATE");
      const bannerCountFinal = (finalText.match(/Antigravity CLI 1\.5\.27/g) || []).length;
      const cols2 = globalThis.__trackedTerm.cols;
      const fullRulePresentFinal = finalText.includes("─".repeat(cols2));

      // 2. Toggle inner sidebar back -> buffered output flushes immediately when user types
      testPhase = 2;
      const p2 = new Promise((r) => { phase2Done = r; });
      globalThis.document.getElementById("tw-sidebar-btn").click();
      await p2;
      await wait(25);
      const heldBeforeTyping = !snapshotText().includes("held-before-input");
      globalThis.__trackedTerm.input("x", true);
      await wait(45);
      const flushedOnTyping = snapshotText().includes("held-before-input");

      // Full-screen agy: a normal synced scroll must not trigger recovery. A child writing
      // outside the frame does, without exposing the intermediate height or sending keys.
      testPhase = 3;
      const term = globalThis.__trackedTerm;
      const output = (data) => dataCb({ id: "s_conpty", data });
      let exposedTemporary = false;
      term.onRender(() => { if (snapshotText().includes("TEMP_ROW")) exposedTemporary = true; });
      output("\x1b]6973;Cmd;agy.exe\x07\x1b]133;C\x07\x1b[?1049h\x1b[?1003h\x1b[?1006h\x1b[?2004h");
      output(`\x1b[H\x1b[2J\x1b[${term.rows};1H> prompt`);
      writes.length = 0;
      const mouse = "\x1b[<35;58;25M";
      // Even before DEC 2026 negotiation, a child can push the prompt off screen.
      output("child log\r\n".repeat(8));
      await wait(480);
      const restored = snapshotText().includes("> prompt") && !snapshotText().includes("child log");
      const beforeSyncedScroll = redrawSizes.length;
      output(`\x1b[?2026h\x1b[${term.rows};1H\r\n> prompt\x1b[?2026l`);
      await wait(260);
      const syncedCount = redrawSizes.length - beforeSyncedScroll;
      term.input(mouse, false);
      // Crash before another repair. OSC 133 D is split, and OpenConsole re-enables focus.
      output(`\x1b[${term.rows};1Hchild log\r\n`);
      await wait(30);
      output("\x1b]133;");
      output("D;1\x07\x1b7\x1b[?1049l\x1b[?1000;1002;1003;1004;1006;1016;2004l\x1b[?1004h\x1b[?25h\x1b[0m\x1b[?2026l\x1b]133;A\x07PS> \x1b]133;B\x07");
      term.input(mouse, false);
      term.input("\x1b[I", false);
      term.input("\x1b[O", false);
      term.input("\x1b[1;2R", false);
      term.input("echo normal", true);
      await wait(250);
      const recovered = { syncedCount, redrawSizes, cols: term.cols, rows: term.rows, restored, exposedTemporary,
        screen: term.buffer.active.type, mouse: term.modes.mouseTrackingMode, paste: term.modes.bracketedPasteMode,
        inputs: writes.map(w => w.data) };

      return {
        recovered,
        initTerminalCols,
        initCreateCols,
        cols1,
        cols2,
        garbledVisibleMidway,
        bannerIntactMidway,
        garbledVisibleFinal,
        bannerCountFinal,
        fullRulePresentFinal,
        heldBeforeTyping,
        flushedOnTyping,
      };
    });

    assert.deepEqual(errors, []);
    assert.equal(report.initTerminalCols, report.initCreateCols);
    assert.ok(report.cols2 > report.cols1);
    assert.equal(report.garbledVisibleMidway, false);
    assert.equal(report.bannerIntactMidway, true);
    assert.equal(report.garbledVisibleFinal, false);
    assert.equal(report.bannerCountFinal, 1);
    assert.equal(report.fullRulePresentFinal, true);
    assert.equal(report.heldBeforeTyping, true);
    assert.equal(report.flushedOnTyping, true);
    const { cols, rows } = report.recovered;
    assert.deepEqual(report.recovered, {
      syncedCount: 0, redrawSizes: [[cols, rows - 1], [cols, rows]], cols, rows, restored: true,
      exposedTemporary: false, screen: "normal", mouse: "none", paste: false,
      inputs: ["\x1b[<35;58;25M", "\x1b[1;2R", "echo normal"],
    });
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TerminalXterm helpers: auto-reply detection, split clear inspection, and ConPTY resize hold state machine", async () => {
  // 1. Terminal auto-replies must never be misclassified as user typing
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[I"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[O"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[<0;12;34M"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[1;1R"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[?1;2c"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[>0;276;0c"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1bP>|xterm.js(6.0.0)\x1b\\"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[?2026;2$y"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b]11;rgb:ffff/ffff/ffff\x1b\\"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[?0u"), true);
  assert.equal(TerminalXterm.isTerminalAutoReply("/new\r"), false);
  assert.equal(TerminalXterm.isTerminalAutoReply("a"), false);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[A"), false);
  assert.equal(TerminalXterm.isTerminalAutoReply("\x1b[13u"), false);
  assert.equal(TerminalXterm.isTerminalAutoReply(""), false);

  // 2. stripControlForVisibility & inspectResizeClearRedraw
  assert.equal(TerminalXterm.stripControlForVisibility("\x1b]0;title\x07\x1b[?25l\x1b[32mhello\x1b[0m"), "hello");
  assert.equal(TerminalXterm.stripControlForVisibility("\x1b]0;only-osc\x07\x1b[?2026l"), "");
  // Pre-resize clear living entirely inside tailCarry (prevTailLen=4) must NOT trigger sawClear
  assert.deepEqual(
    TerminalXterm.inspectResizeClearRedraw("\x1b[2Jhello", "hello", false, 4),
    { sawClear: false, hasRedrawBody: false, isNewClear: false },
  );
  // Split clear across tailCarry + chunk ("\x1b[" + "2Jbody") MUST trigger new clear + redraw body
  assert.deepEqual(
    TerminalXterm.inspectResizeClearRedraw("\x1b[2Jbody", "2Jbody", false, 2),
    { sawClear: true, hasRedrawBody: true, isNewClear: true },
  );
  // Clear followed only by OSC/CSI has no visible redraw body yet
  assert.deepEqual(
    TerminalXterm.inspectResizeClearRedraw("\x1b[H\x1b[0J\x1b]0;title\x07", "\x1b[H\x1b[0J\x1b]0;title\x07", false, 0),
    { sawClear: true, hasRedrawBody: false, isNewClear: true },
  );

  // 3. ConPTY resize hold: strips inner 2026h/l when wrapping atomically, ignores pre-resize clear,
  //    waits for closing 2026l on open sync block, and respects external passthrough 2026h.
  const written = [];
  const acks = [];
  const hold = TerminalXterm.createConptyResizeHold({
    write: (data, ack) => { written.push({ data, ack }); },
    onAck: (n) => { acks.push(n); },
    holdMs: 80,
    clearSettleMs: 18,
    syncSettleMs: 45,
    maxBytes: 1024,
  });

  // Pre-resize clear in passthrough must NOT cause first resize chunk to flush prematurely
  hold.observePassthrough("before\x1b[2J");
  hold.begin();
  assert.equal(hold.isActive(), true);
  hold.push("garbled-intermediate", 20);
  assert.equal(written.length, 0);

  // Split clear + inner sync block + body -> stays held while 2026h is open
  hold.push("\x1b[?2026h\x1b[", 10);
  hold.push("2J\x1b[Hclean-frame", 16);
  assert.equal(written.length, 0);
  // Closing bare 2026l -> flushes immediately and atomically wrapped in a single outer 2026h..2026l
  hold.push("\x1b[?2026l", 8);
  assert.equal(written.length, 1);
  assert.equal(hold.isActive(), false);
  assert.equal(written[0].ack, 54);
  assert.ok(written[0].data.startsWith("\x1b[?2026h"));
  assert.ok(written[0].data.endsWith("\x1b[?2026l"));
  // No nested 2026h/2026l inside the wrapped body
  const inner = written[0].data.slice("\x1b[?2026h".length, -"\x1b[?2026l".length);
  assert.equal(inner.includes("\x1b[?2026h"), false);
  assert.equal(inner.includes("\x1b[?2026l"), false);
  assert.ok(inner.includes("clean-frame"));

  // Second clear inside hold resets sawRedrawBody so an empty clear + 2026l does NOT flush before body
  written.length = 0;
  hold.begin();
  hold.push("\x1b[?2026h\x1b[2Jfirst-body", 22);
  assert.equal(written.length, 0);
  hold.push("\x1b[2J\x1b[?2026l", 12);
  assert.equal(written.length, 0, "second clear without body must wait clearSettleMs instead of flushing blank screen");
  hold.push("second-body", 11);
  assert.equal(written.length, 1);
  assert.ok(written[0].data.includes("second-body"));

  // External open 2026h before begin(): flush must NOT wrap with outer 2026h/2026l
  written.length = 0;
  hold.observePassthrough("\x1b[?2026houter-start");
  hold.begin();
  hold.push("\x1b[2Jinside-outer", 16);
  assert.equal(hold.flush(), true);
  assert.equal(written.length, 1);
  assert.equal(written[0].data, "\x1b[2Jinside-outer");
  assert.equal(hold.flush(), false);

  // maxBytes triggers immediate flush
  written.length = 0;
  hold.observePassthrough("\x1b[?2026l");
  hold.begin();
  hold.push("x".repeat(1024), 1024);
  assert.equal(written.length, 1);
  hold.dispose();
  assert.equal(acks.length, 0);

  // 4. attachScrollGuard unit test (CSI 3 J, CSI 2 J within submit window, RIS, onResize, clearTerminal, dispose)
  let csiHandler = null;
  let escHandler = null;
  let writeParsedCb = null;
  let resizeCb = null;
  let clearedCount = 0;
  let scrolledToBottomCount = 0;
  let syncedLines = [];
  let disposedCount = 0;
  let fakeNow = 1000;
  const mockTerm = {
    buffer: { active: { type: "normal", baseY: 30, viewportY: 4 } },
    _core: {
      _bufferService: { isUserScrolling: true },
      _viewport: {
        _latestYDisp: 4,
        _sync(y) { syncedLines.push(y); },
      },
    },
    parser: {
      registerCsiHandler(_id, fn) { csiHandler = fn; return { dispose() { disposedCount += 1; } }; },
      registerEscHandler(_id, fn) { escHandler = fn; return { dispose() { disposedCount += 1; } }; },
    },
    onWriteParsed(fn) { writeParsedCb = fn; return { dispose() { disposedCount += 1; } }; },
    onResize(fn) { resizeCb = fn; return { dispose() { disposedCount += 1; } }; },
    scrollToBottom() { scrolledToBottomCount += 1; this.buffer.active.viewportY = this.buffer.active.baseY; },
    clear() { clearedCount += 1; this.buffer.active.baseY = 0; this.buffer.active.viewportY = 0; this._core._bufferService.isUserScrolling = true; },
  };
  const guard = TerminalXterm.attachScrollGuard(mockTerm, { now: () => fakeNow, submitClearWindowMs: 3000 });
  // Auto-reply must NOT snap to bottom
  guard.noteUserInput("\x1b[I");
  assert.equal(scrolledToBottomCount, 0);
  // Real user input + Enter snaps to bottom and arms submit window
  guard.noteUserInput("/new\r");
  assert.equal(scrolledToBottomCount, 1);
  assert.equal(mockTerm._core._bufferService.isUserScrolling, false);
  // CSI 3 J resets stuck isUserScrolling immediately AND syncs viewport on writeParsed
  mockTerm._core._bufferService.isUserScrolling = true;
  mockTerm.buffer.active.baseY = 0;
  mockTerm.buffer.active.viewportY = 0;
  assert.equal(csiHandler([3]), false);
  assert.equal(mockTerm._core._bufferService.isUserScrolling, false);
  writeParsedCb();
  assert.equal(syncedLines.at(-1), 0);
  // CSI 2 J within submit window snaps even if scrolled up
  mockTerm.buffer.active.baseY = 20;
  mockTerm.buffer.active.viewportY = 5;
  mockTerm._core._bufferService.isUserScrolling = true;
  fakeNow = 2500;
  assert.equal(csiHandler([2]), false);
  writeParsedCb();
  assert.equal(mockTerm.buffer.active.viewportY, 20);
  assert.equal(mockTerm._core._bufferService.isUserScrolling, false);
  // ESC c (RIS) resets scroll lock
  mockTerm._core._bufferService.isUserScrolling = true;
  assert.equal(escHandler(), false);
  assert.equal(mockTerm._core._bufferService.isUserScrolling, false);
  writeParsedCb();
  // onResize clears stuck isUserScrolling when at bottom
  mockTerm._core._bufferService.isUserScrolling = true;
  resizeCb();
  assert.equal(mockTerm._core._bufferService.isUserScrolling, false);
  // clearTerminal wraps terminal.clear() and fixes xterm 6.0 stuck isUserScrolling
  guard.clearTerminal();
  assert.equal(clearedCount, 1);
  assert.equal(mockTerm._core._bufferService.isUserScrolling, false);
  guard.syncViewport();
  guard.dispose();
  assert.equal(disposedCount, 4);
  // Null-safe guard fallback
  const noopGuard = TerminalXterm.attachScrollGuard(null);
  noopGuard.noteUserInput("x");
  noopGuard.clearTerminal();
  noopGuard.snapToBottom();
  noopGuard.syncViewport();
  noopGuard.dispose();
});

test("OutputCoalescer preserves DEC 2026 across maxBytes, detects split sequences, and handles OSC/DCS tails", async () => {
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  // Helper checks
  assert.equal(hasIncompleteTrailingEscape("\x1b]0;" + "a".repeat(200)), true);
  assert.equal(hasIncompleteTrailingEscape("\x1b]0;" + "a".repeat(200) + "\x07"), false);
  assert.equal(hasIncompleteTrailingEscape("\x1bP>|xterm"), true);
  assert.equal(hasIncompleteTrailingEscape("\x1b("), true);
  assert.equal(hasIncompleteTrailingEscape("\x1b(B"), false);
  assert.equal(endsWithScreenClear("\x1b[2J\x1b]0;title\x07\x1b[?25l"), true);
  assert.equal(endsWithScreenClear("\x1bc"), true);
  assert.equal(endsWithScreenClear("\x1b[?1049h"), true);
  assert.equal(endsWithScreenClear("\x1b[2Jvisible"), false);

  // 1. maxBytes flush (both buffered accumulation and single oversized chunk) inside open 2026h
  //    keeps inSyncOutput=true so closing 2026l still flushes immediately
  const flushed1 = [];
  const c1 = new OutputCoalescer({
    intervalMs: 12,
    syncMaxWaitMs: 60,
    maxBytes: 1024,
    onFlush: (d) => flushed1.push(d),
  });
  c1.push("\x1b[?2026h" + "A".repeat(600));
  c1.push("B".repeat(600)); // buffered >= 1024 -> immediate flush while still inSyncOutput
  assert.equal(flushed1.length, 1);
  c1.push("C".repeat(1100)); // oversized single chunk >= 1024 -> direct emit while preserving inSyncOutput
  assert.equal(flushed1.length, 3);
  c1.push("tail\x1b[?2026l"); // closes the sync block -> must flush immediately!
  assert.equal(flushed1.length, 4);
  assert.equal(flushed1[3], "tail\x1b[?2026l");
  c1.dispose();

  // 2. Split \x1b[?2026h across chunks is recognized via tailCarry
  const flushed2 = [];
  const c2 = new OutputCoalescer({
    intervalMs: 10,
    syncMaxWaitMs: 65,
    onFlush: (d) => flushed2.push(d),
  });
  c2.push("\x1b[?20");
  c2.push("26hFRAME");
  await wait(24);
  assert.equal(flushed2.length, 0, "split 2026h must still hold up to syncMaxWaitMs");
  c2.push("\x1b[?2026l");
  assert.equal(flushed2.length, 1);
  assert.equal(flushed2[0], "\x1b[?2026hFRAME\x1b[?2026l");
  c2.dispose();

  // 3. Closing 2026l followed by clear tail downgrades timer from syncMaxWaitMs back to intervalMs
  const flushed3 = [];
  const c3 = new OutputCoalescer({
    intervalMs: 10,
    syncMaxWaitMs: 90,
    onFlush: (d) => flushed3.push(d),
  });
  c3.push("\x1b[?2026hstep1");
  c3.push("\x1b[?2026l\x1b[2J");
  await wait(35);
  assert.equal(flushed3.length, 1, "after 2026l closes, clear-tail should settle at intervalMs instead of syncMaxWaitMs");
  c3.dispose();
});

test("TerminalManager.resize keeps cached dimensions unchanged on error; stripAnsi resolves backspaces; Yijing hexagram width=1", () => {
  // 1. TerminalManager.resize failure must not corrupt session.cols/rows
  let failOnce = true;
  const calls = [];
  const sender = { id: 42 };
  const mgr = new TerminalManager({
    pty: { spawn: () => { throw new Error("unused"); } },
    shellIntegration: { prepare: () => ({ kind: "" }) },
  });
  mgr.sessions.set("s1", {
    id: "s1",
    ownerId: sender.id,
    closed: false,
    cols: 80,
    rows: 24,
    terminal: {
      resize(c, r) {
        calls.push([c, r]);
        if (failOnce) {
          failOnce = false;
          throw new Error("ConPTY busy");
        }
      },
    },
  });
  assert.throws(() => mgr.resize(sender, "s1", 100, 30), /ConPTY busy/);
  assert.equal(mgr.sessions.get("s1").cols, 80);
  assert.equal(mgr.sessions.get("s1").rows, 24);
  mgr.resize(sender, "s1", 100, 30);
  assert.deepEqual(calls, [[100, 30], [100, 30]]);
  assert.equal(mgr.sessions.get("s1").cols, 100);
  assert.equal(mgr.sessions.get("s1").rows, 30);

  // 2. stripAnsi backspace resolution without crossing line boundaries
  assert.equal(TerminalBlocks.stripAnsi("agx\b \by"), "agy");
  assert.equal(TerminalBlocks.stripAnsi("keep\n\b\bnext\b!"), "keep\nnex!");

  // 3. Yijing hexagrams (U+4DC0..U+4DFF) are East Asian Neutral (width 1)
  assert.equal(TerminalUnicode.wcwidth(0x4dc0), 1);
  assert.equal(TerminalUnicode.wcwidth(0x4dff), 1);
  assert.equal(TerminalUnicode.wcwidth(0x4e00), 2);
});

test("Playwright xterm 6.0 regression: /new CSI 3 J scroll-lock fix, CJK find, shortcut non-leak, Rich Input & early exit", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for xterm 6.0 regression test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-xterm6-reg-");
  const rootDir = path.resolve(__dirname, "..");
  const rendererDir = path.join(rootDir, "src", "renderer");
  const htmlFile = path.join(tmpDir, "xterm6-reg.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "css", "xterm.css")).href}" />` +
      `<style>body{margin:0;width:1200px;height:680px;overflow:hidden;}#app{display:flex;width:1200px;height:680px;}#main{flex:1;min-width:0;position:relative;}</style>` +
      `</head><body data-view="terminal">` +
      `<div id="app"><main id="main"><section id="terminal-workspace-panel" class="terminal-workspace-panel"></section></main></div>` +
      `<script>` +
      `window.escapeHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.PiTooltip = { setText() {} };` +
      `window.state = { cwd: "D:\\\\proj" };` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-unicode.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
      require("./helpers/terminal-workspace-html")() +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1220, height: 700 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    const report = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const nextFrame = () => new Promise((r) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(r)));
      let dataCb = null;
      let exitCb = null;
      let createCount = 0;
      const writes = [];
      const terms = [];

      const OrigTerminal = globalThis.Terminal;
      globalThis.Terminal = class TrackedTerminal extends OrigTerminal {
        constructor(opts) {
          super(opts);
          terms.push(this);
        }
      };

      const api = {
        terminalProfiles: async () => ({ ok: true, profiles: [{ id: "pwsh", label: "PowerShell", supportsIntegration: true }], defaultProfileId: "pwsh" }),
        terminalCreate: async () => {
          createCount += 1;
          const id = `s_${createCount}`;
          if (createCount === 3) {
            // Simulate early exit event arriving BEFORE terminalCreate promise resolves
            setTimeout(() => exitCb?.({ id, exitCode: 7 }), 10);
            await wait(35);
          }
          return { ok: true, id, cwd: "D:\\proj", shell: "PowerShell", integration: "powershell" };
        },
        terminalWrite: (id, data) => { writes.push({ id, data }); },
        terminalAck: () => {},
        terminalResize: async () => ({ ok: true }),
        terminalKill: async () => ({ ok: true }),
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: (cb) => { exitCb = cb; },
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        gitWorkspaceChanges: async () => ({ ok: true, branch: "main", root: "D:\\proj", files: [] }),
      };

      globalThis.TerminalWorkspace.init({ api, state: globalThis.state });
      await globalThis.TerminalWorkspace.openContext();
      await wait(80);
      const term = terms[0];
      const buf = () => term.buffer.active;
      const isUserScrolling = () => !!term._core?._bufferService?.isUserScrolling;
      const doc = globalThis.document;
      const panel = doc.querySelector("#terminal-workspace-panel");
      const panelAnimation = globalThis.getComputedStyle(panel).animationName;
      doc.documentElement.dataset.theme = "dark";
      await nextFrame();
      const darkBackground = (selector) => globalThis.getComputedStyle(panel.querySelector(selector)).backgroundColor;
      const matchingBackground = darkBackground(".tw-shell") === darkBackground(".xterm-scrollable-element");
      doc.documentElement.dataset.theme = "light";
      await nextFrame();

      // 1. Reproduce /new scenario: push 60 lines, scroll up (isUserScrolling=true),
      //    verify focus auto-reply does NOT jump viewport, then send CSI 3 J + /new output.
      dataCb?.({ id: "s_1", data: Array.from({ length: 60 }, (_, i) => `old-turn-line-${i + 1}`).join("\r\n") + "\r\n" });
      await wait(60);
      await nextFrame();
      term.scrollToLine(2);
      await wait(30);
      const scrolledUpY = buf().viewportY;
      const scrolledUpFlag = isUserScrolling();

      // Terminal focus auto-reply via onData must NOT yank user away from scrollback
      term._core.coreService.triggerDataEvent("\x1b[I", false);
      await wait(20);
      const stayedAfterAutoReply = buf().viewportY === scrolledUpY;

      // Now /new runs: CSI 3 J + CSI 2 J + CSI H, then 50 new lines push into scrollback
      dataCb?.({ id: "s_1", data: "\x1b[3J\x1b[2J\x1b[H" });
      await wait(50);
      await nextFrame();
      const afterCsi3JUserScrolling = isUserScrolling();
      dataCb?.({ id: "s_1", data: Array.from({ length: 50 }, (_, i) => `new-session-line-${i + 1}`).join("\r\n") + "\r\n> READY" });
      await wait(60);
      await nextFrame();
      const afterNewBaseY = buf().baseY;
      const afterNewViewportY = buf().viewportY;
      const afterNewUserScrolling = isUserScrolling();

      // 2. Ctrl+F on CJK + Emoji line selects exact substring (cell-width accurate)
      dataCb?.({ id: "s_1", data: "\r\n\x1b[3J\x1b[2J\x1b[H谷歌订阅支持第三方agent了，🚀 target_word 结尾\r\n" });
      await wait(60);
      await nextFrame();

      // Test shortcut non-leakage from xterm helper textarea: Ctrl+F opens find and writes 0 bytes
      writes.length = 0;
      const helperTa = globalThis.document.querySelector(".tw-xterm-host textarea.xterm-helper-textarea");
      helperTa.focus();
      const dispatchKey = (target, opts) => {
        target.dispatchEvent(new globalThis.KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...opts }));
      };
      dispatchKey(helperTa, { key: "f", code: "KeyF", ctrlKey: true });
      await wait(30);
      const findOpenAfterCtrlF = !globalThis.document.querySelector("[data-pane-search-bar]").classList.contains("hidden");
      const findInput = globalThis.document.querySelector("[data-pane-search-input]");
      findInput.value = "target_word";
      findInput.dispatchEvent(new globalThis.Event("input", { bubbles: true }));
      await wait(30);
      const cjkSelection = term.getSelection();
      const lines = Array.from({ length: 2100 }, (_, i) => `hit_${i}`).join("\r\n");
      await new Promise((done) => term.write(`\r\n${lines}`, done));
      findInput.value = "hit_";
      findInput.dispatchEvent(new globalThis.Event("input", { bubbles: true }));
      const latest = buf().getLine(term.getSelectionPosition().start.y).translateToString(true);
      await new Promise((done) => term.write("\r\n\x1b[3J\x1b[2J\x1b[H新 hit_after_clear target_word", done));
      await nextFrame();
      dispatchKey(findInput, { key: "Enter" });
      const afterClear = term.getSelection();
      // Close find bar
      dispatchKey(findInput, { key: "Escape", code: "Escape" });
      await wait(20);

      // Alt+Shift+E splits pane vertically without leaking \x1bE to PTY
      helperTa.focus();
      dispatchKey(helperTa, { key: "E", code: "KeyE", altKey: true, shiftKey: true });
      await wait(40);
      const splitCreated = createCount === 2;
      const leakedAfterShortcuts = writes.filter((w) => /[\x06\x17]|\x1b[DE]/.test(w.data)).length;
      // Refocus first pane for Rich Input check
      helperTa.closest(".tw-pane")?.dispatchEvent(new globalThis.MouseEvent("mousedown", { bubbles: true }));
      helperTa.focus();

      // 3. Rich Input: Ctrl+K inside textarea must NOT clear terminal; multiline bracketed paste strips embedded markers & delays \r
      const beforeRichCount = buf().length;
      dispatchKey(helperTa, { key: "g", code: "KeyG", ctrlKey: true });
      await wait(30);
      const richTa = globalThis.document.querySelector("[data-pane-rich-textarea]");
      richTa.focus();
      dispatchKey(richTa, { key: "k", code: "KeyK", ctrlKey: true });
      await wait(20);
      const keptAfterRichCtrlK = buf().getLine(0)?.translateToString(true)?.includes("target_word") || buf().length >= beforeRichCount;

      // Enable bracketedPasteMode on xterm so sendRichInput uses bracketed paste
      dataCb?.({ id: "s_1", data: "\x1b[?2004h" });
      await wait(40);
      writes.length = 0;
      richTa.value = "line1\x1b[201~inject\nline2";
      globalThis.document.querySelector('[data-pane-action="rich-send"]').click();
      await wait(50);
      const richWrites = writes.map((w) => w.data);

      // 4. Early exit event before terminalCreate resolves marks new tab pane as exited
      globalThis.document.querySelector("#tw-new-tab")?.click();
      await wait(120);
      const exitedText = [...globalThis.document.querySelectorAll(".tw-pane-status")]
        .map((el) => el.textContent || "")
        .join(" ");

      return {
        panelAnimation,
        matchingBackground,
        scrolledUpY,
        scrolledUpFlag,
        stayedAfterAutoReply,
        afterCsi3JUserScrolling,
        afterNewBaseY,
        afterNewViewportY,
        afterNewUserScrolling,
        findOpenAfterCtrlF,
        cjkSelection,
        latest,
        afterClear,
        splitCreated,
        leakedAfterShortcuts,
        keptAfterRichCtrlK,
        richWrites,
        exitedText,
      };
    });

    assert.deepEqual(errors, []);
    assert.equal(report.panelAnimation, "none");
    assert.equal(report.matchingBackground, true);
    assert.equal(report.scrolledUpY, 2);
    assert.equal(report.scrolledUpFlag, true);
    assert.equal(report.stayedAfterAutoReply, true);
    assert.equal(report.afterCsi3JUserScrolling, false);
    assert.ok(report.afterNewBaseY > 10);
    assert.equal(report.afterNewViewportY, report.afterNewBaseY);
    assert.equal(report.afterNewUserScrolling, false);
    assert.equal(report.findOpenAfterCtrlF, true);
    assert.equal(report.cjkSelection, "target_word");
    assert.equal(report.latest, "hit_2099");
    assert.equal(report.afterClear, "hit_");
    assert.equal(report.splitCreated, true);
    assert.equal(report.leakedAfterShortcuts, 0);
    assert.equal(report.keptAfterRichCtrlK, true);
    assert.equal(report.richWrites.length, 2);
    assert.equal(report.richWrites[0], "\x1b[200~line1inject\nline2\x1b[201~");
    assert.equal(report.richWrites[1], "\r");
    assert.ok(report.exitedText.includes("7"));
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Playwright TerminalPanel & SshWorkspace: ignore foreign session output (no memory leak) and keep xterm 6.0 scroll unblocked", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
        "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
        "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
      ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for TerminalPanel/SshWorkspace regression test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-panel-ssh-reg-");
  const rootDir = path.resolve(__dirname, "..");
  const rendererDir = path.join(rootDir, "src", "renderer");
  const htmlFile = path.join(tmpDir, "panel-ssh-reg.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal.css")).href}" />` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "css", "xterm.css")).href}" />` +
      `<style>body{margin:0;width:1000px;height:600px;}#main{width:1000px;height:600px;display:flex;flex-direction:column;}#terminal-panel{width:1000px;height:360px;display:flex;flex-direction:column;}#terminal-stage{flex:1;min-height:0;position:relative;}</style>` +
      `</head><body><main id="main">` +
      `<div id="terminal-resizer"></div>` +
      `<section id="terminal-panel"><div class="terminal-panel-head"><div id="terminal-tabs"></div><button id="terminal-new"></button><button id="terminal-minimize"></button><button id="terminal-maximize"></button><button id="terminal-hide"></button></div><div id="terminal-stage"><div id="terminal-empty"></div></div></section>` +
      `</main><script>` +
      `window.escapeHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.PiTooltip = { setText() {} };` +
      `window.PiResizer = { bind() {} };` +
      `window.state = { cwd: "D:\\\\proj" };` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-unicode.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-xterm.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-panel.js")).href}"></script>` +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1020, height: 620 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    const report = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      const nextFrame = () => new Promise((r) => globalThis.requestAnimationFrame(() => globalThis.requestAnimationFrame(r)));
      let dataCb = null;
      const terms = [];
      const OrigTerminal = globalThis.Terminal;
      globalThis.Terminal = class TrackedTerminal extends OrigTerminal {
        constructor(opts) {
          super(opts);
          terms.push(this);
        }
      };

      const api = {
        terminalCreate: async () => ({ ok: true, id: "panel_1", cwd: "D:\\proj", shell: "PowerShell" }),
        terminalWrite: () => {},
        terminalAck: () => {},
        terminalResize: async () => ({ ok: true }),
        terminalKill: async () => ({ ok: true }),
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: () => {},
      };

      globalThis.TerminalPanel.init({ api, state: globalThis.state });
      // Blast foreign session output while TerminalPanel is NOT creating any session -> must be ignored
      for (let i = 0; i < 40; i += 1) {
        dataCb?.({ id: "foreign_workspace_session", data: "FOREIGN_DATA_SHOULD_NOT_BUFFER\r\n" });
      }
      // Even if a future session accidentally reused that ID, nothing buffered should appear
      const origCreate = api.terminalCreate;
      api.terminalCreate = async () => ({ ok: true, id: "foreign_workspace_session", cwd: "D:\\proj", shell: "PowerShell" });
      await globalThis.TerminalPanel.createTerminal();
      api.terminalCreate = origCreate;
      await wait(60);

      const term = terms[0];
      const foreignBuffered = (term.buffer.active.getLine(0)?.translateToString(true) || "").includes("FOREIGN_DATA");

      // Scroll up, then receive CSI 3 J + 50 lines -> must stay unblocked at bottom
      dataCb?.({ id: "foreign_workspace_session", data: Array.from({ length: 50 }, (_, i) => `old-${i}`).join("\r\n") + "\r\n" });
      await wait(50);
      await nextFrame();
      term.scrollToLine(1);
      await wait(25);
      dataCb?.({ id: "foreign_workspace_session", data: "\x1b[3J\x1b[2J\x1b[H" + Array.from({ length: 45 }, (_, i) => `fresh-${i}`).join("\r\n") + "\r\n" });
      await wait(60);
      await nextFrame();
      const vpOverflowY = globalThis.getComputedStyle(globalThis.document.querySelector(".xterm-viewport")).overflowY;

      return {
        foreignBuffered,
        isUserScrolling: !!term._core?._bufferService?.isUserScrolling,
        baseY: term.buffer.active.baseY,
        viewportY: term.buffer.active.viewportY,
        vpOverflowY,
      };
    });

    assert.deepEqual(errors, []);
    assert.equal(report.foreignBuffered, false);
    assert.equal(report.isUserScrolling, false);
    assert.ok(report.baseY > 10);
    assert.equal(report.viewportY, report.baseY);
    assert.equal(report.vpOverflowY, "hidden");
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TerminalXterm detects Chinese quotes/parens filenames, glued Windows drives, hard-wrapped paths, and Ctrl/Cmd direct-open", () => {
  const { resolveChatPath } = require("../src/main/chat-files");
  const expectedPath = "D:/Projects/Demo_Document_Archive/示例文档/03_设计组_“示例应用+”典型应用案例汇编（附系统实景图）_示例市展览中心.docx";

  // 1. Single-line detection: glued right after ".docx" and followed immediately by "（共 15" / "（共15页）"
  const screenshotLine = `成品文档：示例应用+”典型应用案例汇编（附系统实景图）_示例市展览中心.docx${expectedPath}（共 15 页）`;
  const links1 = TerminalBlocks.detectOutputLinks(screenshotLine);
  const fileLinks1 = links1.filter((l) => l.kind === "file");
  assert.equal(fileLinks1.length, 1);
  assert.equal(fileLinks1[0].value, expectedPath);

  // 2. file:/// URI with Chinese quotes/parens and immediate trailing Chinese parenthetical note (no space)
  const fileUriLine = `成品：file:///${expectedPath}（共15页）`;
  const links2 = TerminalXterm.detectOutputLinks(fileUriLine);
  assert.equal(links2.length, 1);
  assert.equal(links2[0].kind, "file");
  assert.equal(links2[0].value, `file:///${expectedPath}`);

  // 3. Adjacent Chinese-quoted/parenthesized paths must stay separate, not bridge across prose
  const twoPaths = TerminalXterm.detectOutputLinks("生成了（/tmp/“一”（初稿）.docx）和（/tmp/“二”（终稿）.docx），以及“/tmp/a.pdf”和“/tmp/b.pdf”");
  assert.deepEqual(
    twoPaths.filter((l) => l.kind === "file").map((l) => l.value),
    ["/tmp/“一”（初稿）.docx", "/tmp/“二”（终稿）.docx", "/tmp/a.pdf", "/tmp/b.pdf"],
  );

  // 4. Hard-wrapped multi-line xterm buffer (split mid-filename) + Ctrl/Cmd direct-open routing
  const makeBufferLine = (str, isWrapped = false) => {
    const cells = [];
    for (const ch of str) {
      const wide = /[\u2e80-\uffff]/.test(ch);
      cells.push({ getWidth: () => (wide ? 2 : 1), getChars: () => ch });
      if (wide) cells.push({ getWidth: () => 0, getChars: () => "" });
    }
    return {
      isWrapped,
      length: cells.length,
      getCell: (x) => cells[x] || null,
    };
  };
  const row1 = "成品文档：示例应用+”典型应用案例汇编（附系统实景图）_示例市展览中心.docxD:/Projects/Demo_Document_Archive/示例文档/03_设计组_“示例应用+”典型应";
  const row2 = "用案例汇编（附系统实景图）_示例市展览中心.docx（共 15";
  const rows = [makeBufferLine(row1, false), makeBufferLine(row2, false)];
  let hasSelection = false;
  const fakeTerm = {
    buffer: { active: { length: rows.length, getLine: (y) => rows[y] || null } },
    hasSelection: () => hasSelection,
  };

  const openedWin = [];
  const winLinks = TerminalXterm.findBufferLinks(fakeTerm, 1, {
    isMac: false,
    getCwd: () => "D:/Projects/Demo_Document_Archive",
    onOpenFile: (filePath, line, cwd, opts) => openedWin.push({ filePath, line, cwd, external: !!opts.external }),
  });
  assert.equal(winLinks.length, 1);
  assert.equal(winLinks[0].range.start.y, 1);
  assert.equal(winLinks[0].range.end.y, 2);

  // Windows/Linux: Ctrl+Click -> direct external open; plain click -> drawer preview; right-click -> ignored
  winLinks[0].activate({ button: 0, ctrlKey: true, metaKey: false });
  winLinks[0].activate({ button: 0, ctrlKey: false, metaKey: false });
  winLinks[0].activate({ button: 2, ctrlKey: true, metaKey: false });
  hasSelection = true;
  winLinks[0].activate({ button: 0, ctrlKey: false, metaKey: false }); // skipped while selecting
  winLinks[0].activate({ button: 0, ctrlKey: true, metaKey: false }); // Ctrl+Click still opens
  hasSelection = false;
  assert.deepEqual(openedWin.map((x) => [x.filePath, x.external]), [
    [expectedPath, true],
    [expectedPath, false],
    [expectedPath, true],
  ]);

  // macOS: Command+Click (metaKey) -> direct external open; Ctrl+Click -> preview only
  const openedMac = [];
  const macLinks = TerminalXterm.findBufferLinks(fakeTerm, 2, {
    isMac: true,
    getCwd: () => "/Users/alice/project",
    onOpenFile: (filePath, line, cwd, opts) => openedMac.push({ filePath, external: !!opts.external }),
  });
  assert.equal(macLinks.length, 1);
  macLinks[0].activate({ button: 0, metaKey: true, ctrlKey: false });
  macLinks[0].activate({ button: 0, metaKey: false, ctrlKey: true });
  assert.deepEqual(openedMac.map((x) => [x.filePath, x.external]), [
    [expectedPath, true],
    [expectedPath, false],
  ]);

  // 5. OSC 8 linkHandler enables allowNonHttpProtocols, opens file:// directly on Ctrl/Cmd+Click, rejects unsafe schemes
  const oscCalls = [];
  const oscWin = TerminalXterm.createOscLinkHandler({
    isMac: false,
    getTerminal: () => fakeTerm,
    getCwd: () => "D:/work",
    onOpenUrl: (url) => oscCalls.push({ kind: "url", url }),
    onOpenFile: (filePath, line, cwd, opts) => oscCalls.push({ kind: "file", filePath, line, external: !!opts.external }),
  });
  assert.equal(oscWin.allowNonHttpProtocols, true);
  oscWin.activate({ button: 0, ctrlKey: true, metaKey: false }, `file:///${expectedPath}`);
  oscWin.activate({ button: 0, ctrlKey: false, metaKey: false }, "https://example.com/docs");
  oscWin.activate({ button: 0, ctrlKey: true, metaKey: false }, "javascript:alert(1)");
  oscWin.activate({ button: 0, ctrlKey: true, metaKey: false }, "ms-msdt:/id");
  assert.deepEqual(oscCalls, [
    { kind: "file", filePath: `file:///${expectedPath}`, line: null, external: true },
    { kind: "url", url: "https://example.com/docs" },
  ]);

  // 6. Tilde path expansion in resolveChatPath
  const expandedHome = resolveChatPath("~/Desktop/report.docx", process.cwd());
  assert.equal(expandedHome, path.normalize(path.join(os.homedir(), "Desktop", "report.docx")));
});

test("OSC 8 truncated/malformed file URIs fall back to stitched buffer path and chat-files normalizes /D:/ & double-encoded URIs", async () => {
  const { resolveChatPath, resolveChatFile } = require("../src/main/chat-files");
  const expectedPath = "D:/Projects/Demo_Document_Archive/示例文档/01_编辑组_2026年“示例应用+文档”应用案例申报书_示例市展览中心.docx";
  const rows = [
    "示例应用+文档”应用案例申报书_示例市展览中心.docxD:/Projects/Demo_Document_Archive/示例文档/01_编辑组_2026年“示例应用+文档”应用案例申报书_示例市",
    "展览中心.docx：已删除第三节（四）中的“由运营",
  ];
  const makeBufferLine = (text) => ({
    isWrapped: false,
    length: text.length,
    getCell: (x) => ({ getWidth: () => 1, getChars: () => text[x] || "" }),
  });
  const fakeTerm = {
    hasSelection: () => false,
    buffer: { active: { length: rows.length, getLine: (y) => (rows[y] ? makeBufferLine(rows[y]) : null) } },
  };

  // 1. Truncated OSC 8 URI (cut at Chinese left quote) supplies stitched full path in fallbacks and hover
  const oscCalls = [];
  const hoverShown = [];
  const oscHandler = TerminalXterm.createOscLinkHandler({
    isMac: false,
    getTerminal: () => fakeTerm,
    getCwd: () => "D:\\Projects\\pi-desktop",
    onOpenFile: (filePath, line, cwd, opts) => oscCalls.push({ filePath, line, cwd, fallbacks: opts.fallbacks || [] }),
    hover: {
      show: (_ev, kind, target) => hoverShown.push({ kind, target }),
      hide: () => {},
    },
  });
  const truncatedUri = "file:///D:/Projects/Demo_Document_Archive/示例文档/01_编辑组_2026年";
  const blueRange = { start: { x: 29, y: 1 }, end: { x: rows[0].length, y: 1 } };
  oscHandler.hover({ clientX: 10, clientY: 10 }, truncatedUri, blueRange);
  assert.deepEqual(hoverShown, [{ kind: "file", target: expectedPath }]);

  oscHandler.activate({ button: 0, ctrlKey: false, metaKey: false }, truncatedUri, blueRange);
  assert.equal(oscCalls.length, 1);
  assert.equal(oscCalls[0].filePath, truncatedUri);
  assert.deepEqual(oscCalls[0].fallbacks, [{ path: expectedPath, line: null }]);

  // 2. Clicking leaked black label with relative/unclassifiable OSC 8 URI falls back directly to adjacent full path
  const blackRange = { start: { x: 1, y: 1 }, end: { x: 28, y: 1 } };
  oscHandler.activate({ button: 0, ctrlKey: false, metaKey: false }, "01_编辑组_2026年", blackRange);
  assert.equal(oscCalls.length, 2);
  assert.equal(oscCalls[1].filePath, expectedPath);

  // 3. Leading-slash Windows drive path (/D:/...) and double-encoded file:// URI resolve cleanly
  assert.equal(
    resolveChatPath("/D:/Projects/Demo_Document_Archive/示例文档/report.docx", process.cwd()),
    path.win32.normalize("D:/Projects/Demo_Document_Archive/示例文档/report.docx"),
  );
  const tmpDir = createTempDir("pi-chat-uri-");
  try {
    const cnFile = path.join(tmpDir, "01_编辑组_“测试”报告.docx");
    fs.writeFileSync(cnFile, "PK", "utf8");
    const slashPrefixed = `/${cnFile.replace(/\\/g, "/")}`;
    const resSlash = await resolveChatFile(slashPrefixed, process.cwd(), "");
    assert.equal(resSlash.exists, true);
    assert.equal(resSlash.resolved, path.normalize(cnFile));

    const doubleEncoded = `file:///${encodeURIComponent(encodeURI(cnFile.replace(/\\/g, "/"))).replace(/%252F/gi, "/").replace(/%253A/gi, ":").replace(/%2F/gi, "/").replace(/%3A/gi, ":")}`;
    const resDouble = await resolveChatFile(doubleEncoded, process.cwd(), "");
    assert.equal(resDouble.exists, true);
    assert.equal(resDouble.resolved, path.normalize(cnFile));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("discoverProfiles promotes installed agy CLI to default profile and TerminalManager launches it cleanly", () => {
  const winAgy = "C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\bin\\agy.exe";
  const winExisting = new Set([
    winAgy,
    "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe",
    "C:\\Windows\\System32\\cmd.exe",
  ]);
  assert.equal(
    findAgyBinary({
      platform: "win32",
      env: { LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local" },
      homeDir: "C:\\Users\\Alice",
      existsSync: (p) => winExisting.has(p),
    }),
    winAgy,
  );

  const winRes = discoverProfiles({
    platform: "win32",
    env: {
      SystemRoot: "C:\\Windows",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
    },
    homeDir: "C:\\Users\\Alice",
    existsSync: (p) => winExisting.has(p),
  });
  assert.equal(winRes.defaultProfileId, "agy");
  assert.equal(winRes.profiles[0].id, "agy");
  assert.equal(winRes.profiles[0].kind, "agent");
  assert.equal(winRes.profiles[0].icon, "agent");
  assert.equal(winRes.profiles[0].command, "agy");
  assert.equal(winRes.profiles[0].isDefault, true);
  assert.equal(winRes.profiles[0].supportsIntegration, true);

  // Explicit PI_DESKTOP_TERMINAL_SHELL still takes slot 0 while agy stays directly below it
  const customShell = "C:\\Custom\\mysh.exe";
  const customExisting = new Set([...winExisting, customShell]);
  const customRes = discoverProfiles({
    platform: "win32",
    env: {
      SystemRoot: "C:\\Windows",
      LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
      ComSpec: "C:\\Windows\\System32\\cmd.exe",
      PI_DESKTOP_TERMINAL_SHELL: customShell,
    },
    homeDir: "C:\\Users\\Alice",
    existsSync: (p) => customExisting.has(p),
  });
  assert.equal(customRes.profiles[0].id, "custom");
  assert.equal(customRes.profiles[1].id, "agy");

  // Unix discovery finds /opt/homebrew/bin/agy and sets it as default
  const macExisting = new Set(["/opt/homebrew/bin/agy", "/bin/zsh", "/bin/bash"]);
  const macRes = discoverProfiles({
    platform: "darwin",
    env: { SHELL: "/bin/zsh", PATH: "/usr/bin:/bin" },
    homeDir: "/Users/alice",
    existsSync: (p) => macExisting.has(p),
  });
  assert.equal(macRes.defaultProfileId, "agy");
  assert.equal(macRes.profiles[0].file, "/opt/homebrew/bin/agy");

  // TerminalManager spawns agy via host shell integration + PI_TERMINAL_STARTUP_BIN, with direct fallback
  const dir = createTempDir("pi-agy-profile-");
  const spawned = [];
  const fakeSender = { id: 61, isDestroyed: () => false, once: () => {}, send: () => {} };
  const fakePty = {
    spawn: (file, args, opts) => {
      const proc = { file, args, opts, onData: () => {}, onExit: () => {}, write: () => {}, resize: () => {}, kill: () => {} };
      spawned.push(proc);
      return proc;
    },
  };
  try {
    const inTempDir = (target) => typeof target === "string" && (target === dir || target.startsWith(dir + path.sep));
    const integration = new ShellIntegration({ fs, path, targetDir: path.join(dir, "si"), enabled: () => true });
    const manager = new TerminalManager({
      pty: fakePty,
      fs: {
        ...fs,
        existsSync: (target) => winExisting.has(target) || (inTempDir(target) && fs.existsSync(target)),
        statSync: fs.statSync.bind(fs),
        mkdirSync: fs.mkdirSync.bind(fs),
        readFileSync: fs.readFileSync.bind(fs),
        writeFileSync: fs.writeFileSync.bind(fs),
      },
      path,
      platform: "win32",
      env: {
        SystemRoot: "C:\\Windows",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
        PATH: "C:\\Windows\\System32",
      },
      homeDir: dir,
      integration,
    });
    const created = manager.create(fakeSender, { cwd: dir, profileId: "agy", shellIntegration: true });
    assert.equal(created.profileId, "agy");
    assert.equal(created.initialCommand, "agy");
    assert.equal(created.integration, "powershell");
    assert.equal(spawned[0].file, "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");
    assert.equal(spawned[0].opts.env.PI_TERMINAL_STARTUP_BIN, winAgy);
    assert.equal(spawned[0].opts.env.PI_TERMINAL_STARTUP_CMD, "agy");
    assert.ok(spawned[0].opts.env.PATH.includes("C:\\Users\\Alice\\AppData\\Local\\Programs\\Antigravity\\bin"));
    manager.kill(fakeSender, created.id);

    // Without ShellIntegration, falls back to spawning agy directly
    const directMgr = new TerminalManager({
      pty: fakePty,
      fs: {
        ...fs,
        existsSync: (target) => target === winAgy || target === "C:\\Windows\\System32\\cmd.exe" || (inTempDir(target) && fs.existsSync(target)),
        statSync: fs.statSync.bind(fs),
      },
      path,
      platform: "win32",
      env: {
        SystemRoot: "C:\\Windows",
        LOCALAPPDATA: "C:\\Users\\Alice\\AppData\\Local",
        ComSpec: "C:\\Windows\\System32\\cmd.exe",
      },
      homeDir: dir,
      integration: null,
    });
    const directCreated = directMgr.create(fakeSender, { cwd: dir, profileId: "agy" });
    assert.equal(directCreated.profileId, "agy");
    assert.equal(directCreated.initialCommand, "agy");
    assert.equal(directCreated.integration, "");
    assert.equal(spawned[1].file, winAgy);
    directMgr.kill(fakeSender, directCreated.id);

    for (const rel of [
      ["powershell", "integration.ps1"],
      ["bash", "integration.bash"],
      ["zsh", "integration.zsh"],
    ]) {
      const script = fs.readFileSync(path.join(__dirname, "..", "src", "main", "shell-integration", ...rel), "utf8");
      assert.match(script, /PI_TERMINAL_STARTUP_BIN/);
      assert.match(script, /6973;Cmd;/);
      assert.match(script, /133;C/);
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("TerminalWorkspace + button defaults to agy, shows agy at top of profile menu, and switches default on shell pick", async (t) => {
  const chromeCandidates = process.platform === "win32"
    ? [
      "C:/Program Files/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
      "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
      "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    ]
    : process.platform === "darwin"
      ? ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"]
      : ["/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome"];
  const executablePath = chromeCandidates.find((p) => fs.existsSync(p));
  if (!executablePath) {
    t.skip("No local Chromium/Edge binary available for agy profile menu DOM test");
    return;
  }

  const { chromium } = require("playwright-core");
  const { pathToFileURL } = require("node:url");
  const tmpDir = createTempDir("pi-tw-agy-menu-");
  const rendererDir = path.resolve(__dirname, "..", "src", "renderer");
  const htmlFile = path.join(tmpDir, "agy-menu.html");
  let browser;
  try {
    fs.writeFileSync(
      htmlFile,
      `<!doctype html><html data-theme="light"><head><meta charset="utf-8" />` +
      `<style>.hidden{display:none !important;}</style>` +
      `<link rel="stylesheet" href="${pathToFileURL(path.join(rendererDir, "styles-terminal-workspace.css")).href}" />` +
      `</head><body><section id="terminal-workspace-panel" class="terminal-workspace-panel"></section><script>` +
      `window.escapeHtml = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));` +
      `window.toast = () => {}; window.showErrorToast = () => {};` +
      `window.LazyPanels = { loadSequential: () => Promise.resolve(), loadScript: () => Promise.resolve() };` +
      `window.Terminal = class { constructor(){ this.options={}; this.cols=120; this.rows=32; this.buffer={active:{length:0,getLine:()=>null}}; }` +
      `loadAddon(){} open(el){ el.innerHTML='<div class="xterm"></div>'; }` +
      `write(){} clear(){} scrollToBottom(){} onData(){return{dispose(){}}} onTitleChange(){return{dispose(){}}} registerLinkProvider(){return{dispose(){}}} attachCustomKeyEventHandler(){} focus(){} dispose(){} };` +
      `window.FitAddon = { FitAddon: class { fit(){} } };` +
      `</script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
      `<script src="${pathToFileURL(path.join(rendererDir, "terminal-suggest.js")).href}"></script>` +
      require("./helpers/terminal-workspace-html")() +
      `</body></html>`,
      "utf8",
    );

    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1000, height: 680 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href);

    const report = await page.evaluate(async () => {
      let seq = 0;
      const createdProfiles = [];
      const api = {
        terminalProfiles: async () => ({
          ok: true,
          profiles: [
            { id: "agy", label: "Antigravity CLI (agy)", kind: "agent", icon: "agent", command: "agy", description: "反重力 CLI 终端", supportsIntegration: true, isDefault: true },
            { id: "powershell", label: "Windows PowerShell", kind: "shell", icon: "powershell", supportsIntegration: true, isDefault: false },
          ],
          defaultProfileId: "agy",
        }),
        terminalCreate: async (opts) => {
          createdProfiles.push(opts?.profileId || "");
          const isAgy = opts?.profileId === "agy";
          return {
            ok: true,
            id: `s_${++seq}`,
            cwd: "D:\\proj",
            shell: isAgy ? "Antigravity CLI (agy)" : "Windows PowerShell",
            profileId: opts?.profileId || "agy",
            integration: "powershell",
            ...(isAgy ? { initialCommand: "agy" } : {}),
          };
        },
        terminalWrite: async () => ({ ok: true }),
        terminalResize: async () => ({ ok: true }),
        terminalKill: async () => ({ ok: true }),
        onTerminalData: () => {},
        onTerminalExit: () => {},
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        gitWorkspaceChanges: async () => ({ ok: true, branch: "main", root: "D:\\proj", files: [] }),
      };

      // Even if a pre-agy legacy defaultProfile existed, first load with agy upgrades default to agy
      globalThis.localStorage.setItem("piDesktop.tw.defaultProfile", "powershell");
      globalThis.TerminalWorkspace.init({ api, state: { cwd: "D:\\proj" } });
      await globalThis.TerminalWorkspace.openContext();

      // Clicking + opens agy directly
      globalThis.document.querySelector("#tw-new-tab").click();
      await new Promise((r) => setTimeout(r, 30));

      const firstTab = globalThis.document.querySelector("#tw-tabs .tw-tab");
      const firstTabIcon = firstTab?.querySelector(".tw-tab-icon")?.dataset.iconKind || "";
      const firstTabTitle = firstTab?.querySelector(".tw-tab-title")?.textContent || "";
      const plusTipAgy = globalThis.document.querySelector("#tw-new-tab")?.getAttribute("data-tip") || "";

      // Open dropdown menu: agy is first with 默认 badge
      globalThis.document.querySelector("#tw-profile-btn").click();
      await new Promise((r) => setTimeout(r, 30));
      const menuItems1 = [...globalThis.document.querySelectorAll("#tw-profile-menu [data-tw-profile]")].map((el) => ({
        id: el.dataset.twProfile,
        active: el.classList.contains("active"),
        badge: el.querySelector(".tw-menu-badge")?.textContent || "",
      }));

      // Pick Windows PowerShell -> switches default; subsequent + click opens powershell
      globalThis.document.querySelector('#tw-profile-menu [data-tw-profile="powershell"]').click();
      await new Promise((r) => setTimeout(r, 30));
      globalThis.document.querySelector("#tw-new-tab").click();
      await new Promise((r) => setTimeout(r, 30));
      const plusTipPs = globalThis.document.querySelector("#tw-new-tab")?.getAttribute("data-tip") || "";

      globalThis.document.querySelector("#tw-profile-btn").click();
      await new Promise((r) => setTimeout(r, 30));
      const menuItems2 = [...globalThis.document.querySelectorAll("#tw-profile-menu [data-tw-profile]")].map((el) => ({
        id: el.dataset.twProfile,
        active: el.classList.contains("active"),
        badge: el.querySelector(".tw-menu-badge")?.textContent || "",
      }));

      return { createdProfiles, firstTabIcon, firstTabTitle, plusTipAgy, plusTipPs, menuItems1, menuItems2 };
    });

    assert.deepEqual(errors, []);
    assert.deepEqual(report.createdProfiles, ["agy", "agy", "powershell", "powershell"]);
    assert.equal(report.firstTabIcon, "agent");
    assert.equal(report.firstTabTitle, "agy");
    assert.match(report.plusTipAgy, /Antigravity CLI \(agy\)/);
    assert.match(report.plusTipPs, /Windows PowerShell/);
    assert.deepEqual(report.menuItems1, [
      { id: "agy", active: true, badge: "默认" },
      { id: "powershell", active: false, badge: "" },
    ]);
    assert.deepEqual(report.menuItems2, [
      { id: "agy", active: false, badge: "CLI" },
      { id: "powershell", active: true, badge: "默认" },
    ]);
  } finally {
    if (browser) await browser.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("TerminalManager.shutdown drains ConPTY native exit callbacks and workers immediately", async () => {
  const dir = createTempDir("pi-tm-shutdown-");
  try {
    const fakeSender = { id: 91, isDestroyed: () => false, once: () => {}, send: () => {} };
    const procs = [];
    const fakePty = {
      spawn: (_file, _args, opts) => {
        const events = [];
        let exitCode;
        const agent = {
          _useConptyDll: !!opts.useConptyDll,
          _outSocket: { on: () => {}, destroy: () => events.push("out:destroy") },
          _inSocket: { on: () => {}, destroy: () => events.push("in:destroy") },
          _conoutSocketWorker: {
            _worker: {
              terminate: () => new Promise((resolve) => {
                events.push("worker:terminate:start");
                setTimeout(() => { events.push("worker:terminate:done"); resolve(); }, 15);
              }),
            },
            dispose: () => events.push("worker:dispose"),
          },
          get exitCode() { return exitCode; },
          _$onProcessExit(code) {
            exitCode = code;
            events.push(`native:exit:${code}`);
          },
          kill() {
            events.push("agent:kill");
            setTimeout(() => agent._$onProcessExit(1), 20);
          },
        };
        const proc = {
          _isReady: true,
          _deferreds: [],
          _agent: agent,
          events,
          onData: () => {},
          onExit: () => {},
          write: () => {},
          resize: () => {},
          _close: () => events.push("term:close"),
          kill() {
            events.push("term:kill");
            if (proc._isReady) agent.kill();
          },
        };
        procs.push(proc);
        return proc;
      },
    };

    const manager = new TerminalManager({
      pty: fakePty,
      fs: {
        ...fs,
        existsSync: (target) => /powershell\.exe$/i.test(target) || fs.existsSync(target),
        statSync: fs.statSync.bind(fs),
      },
      path,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      homeDir: dir,
      osRelease: "10.0.22631",
      useConptyDll: true,
    });

    const s1 = manager.create(fakeSender, { cwd: dir });
    const s2 = manager.create(fakeSender, { cwd: dir });
    procs[1]._isReady = false;
    // Close s1 right before shutdown so its delayed cleanup must be accelerated by shutdown().
    manager.kill(fakeSender, s1.id);
    assert.equal(procs[0].events.includes("worker:terminate:start"), false);

    const start = Date.now();
    await manager.shutdown({ timeoutMs: 400 });
    assert.ok(Date.now() - start < 250);
    assert.equal(manager.sessions.size, 0);
    assert.equal(manager.pendingCleanups.size, 0);
    assert.equal(procs[0].events.includes("worker:terminate:done"), true);
    assert.equal(procs[0].events.includes("native:exit:1"), true);
    assert.equal(procs[1].events.includes("agent:kill"), true);
    assert.equal(procs[1].events.includes("worker:terminate:done"), true);
    assert.equal(procs[1].events.includes("native:exit:1"), true);
    assert.ok(s2.id);

    // Bounded timeout when native exit never fires
    const stuckManager = new TerminalManager({
      pty: {
        spawn: () => ({
          _isReady: true,
          _agent: {
            _useConptyDll: true,
            exitCode: undefined,
            _$onProcessExit() {},
            kill() {},
          },
          onData: () => {},
          onExit: () => {},
          kill() {},
        }),
      },
      fs: {
        ...fs,
        existsSync: (target) => /powershell\.exe$/i.test(target) || fs.existsSync(target),
        statSync: fs.statSync.bind(fs),
      },
      path,
      platform: "win32",
      env: { SystemRoot: "C:\\Windows", ComSpec: "C:\\Windows\\System32\\cmd.exe" },
      homeDir: dir,
      useConptyDll: true,
    });
    stuckManager.create(fakeSender, { cwd: dir });
    const t0 = Date.now();
    await stuckManager.shutdown({ timeoutMs: 80 });
    assert.ok(Date.now() - t0 < 250);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

if (process.platform === "win32") {
  test("real node-pty ConPTY concurrent shutdown exits without conpty.cc assertion", async () => {
    const dir = createTempDir("pi-tm-real-conpty-");
    const fakeSender = { id: 92, isDestroyed: () => false, once: () => {}, send: () => {} };
    const manager = new TerminalManager({
      pty: () => require("node-pty"),
      fs,
      path,
      platform: "win32",
      env: { ...process.env, PI_DESKTOP_TERMINAL_SHELL: process.env.ComSpec || "C:\\Windows\\System32\\cmd.exe" },
      homeDir: dir,
      useConptyDll: true,
    });
    try {
      for (let i = 0; i < 4; i += 1) {
        manager.create(fakeSender, { cwd: dir, cols: 80, rows: 24 });
      }
      await new Promise((resolve) => setTimeout(resolve, 350));
      await manager.shutdown({ timeoutMs: 1500 });
      assert.equal(manager.sessions.size, 0);
      assert.equal(manager.pendingCleanups.size, 0);
    } finally {
      await manager.shutdown({ timeoutMs: 500 });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
}
