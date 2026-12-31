"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { registerFileIpc } = require("../src/main/files-ipc");
const { createFileAccess } = require("../src/main/file-access");
const TerminalClipboard = require("../src/renderer/terminal-clipboard");

function createTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFileIpcHarness(overrides = {}) {
  const handlers = new Map();
  const ipcMain = { handle: (ch, fn) => handlers.set(ch, fn) };
  const platform = overrides.platform || "win32";
  const fileAccess = createFileAccess({ path, platform });
  const clipboard = overrides.clipboard || {
    availableFormats: () => [],
    has: () => false,
    read: () => "",
    readHTML: () => "",
    readBuffer: () => Buffer.alloc(0),
    readImage: () => ({ isEmpty: () => true }),
    writeBuffer: () => {},
    writeText: () => {},
  };
  registerFileIpc({
    ipcMain,
    shell: { openExternal: () => {}, showItemInFolder: () => {}, openPath: async () => "" },
    path,
    resolveChatFile: overrides.resolveChatFile || (async () => ({ exists: false })),
    clipboard,
    fs,
    dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
    BrowserWindow: { fromWebContents: () => null },
    getWindow: () => null,
    getCurrentCwd: () => process.cwd(),
    fileAccess,
    spawn: overrides.spawn,
    platform,
    readWindowsClipboardFiles: overrides.readWindowsClipboardFiles,
    writeWindowsClipboardFiles: overrides.writeWindowsClipboardFiles,
    readMacClipboardFiles: overrides.readMacClipboardFiles,
  });
  return {
    invoke: (channel, event, ...args) => handlers.get(channel)(event, ...args),
    fileAccess,
  };
}

test("Windows Electron 43: CF_HDROP 返回空缓冲时通过 Win32 回退读出多文件、中文路径与文件夹并授权", async (t) => {
  const dir = createTempDir("pi-clip-win-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const ofdFile = path.join(dir, "测试报告+2026.ofd");
  const subDir = path.join(dir, "项目资料夹");
  const missingFile = path.join(dir, "not-exists.pdf");
  fs.writeFileSync(ofdFile, Buffer.from([0x50, 0x4b, 0x03, 0x04]));
  fs.mkdirSync(subDir);

  let winFallbackCalls = 0;
  const harness = makeFileIpcHarness({
    platform: "win32",
    clipboard: {
      availableFormats: () => ["text/uri-list"],
      has: (name) => name === "FileNameW" || name === "Preferred DropEffect",
      read: () => "",
      readBuffer: () => Buffer.alloc(0),
      readImage: () => ({ isEmpty: () => true }),
    },
    readWindowsClipboardFiles: async () => {
      winFallbackCalls += 1;
      return [ofdFile, subDir, ofdFile.toUpperCase(), missingFile];
    },
  });

  const event = { sender: { id: 42 } };
  const files = await harness.invoke("clipboard:readFiles", event);
  assert.equal(winFallbackCalls, 1);
  assert.deepEqual(files, [ofdFile, subDir]);

  const fileStat = await harness.invoke("files:stat", event, ofdFile);
  assert.deepEqual(fileStat, { size: 4, name: "测试报告+2026.ofd", isDir: false });

  const dirStat = await harness.invoke("files:stat", event, subDir);
  assert.deepEqual(dirStat, { size: 0, name: "项目资料夹", isDir: true });

  const unauthorizedStat = await harness.invoke("files:stat", { sender: { id: 99 } }, ofdFile);
  assert.equal(unauthorizedStat, null, "未授权窗口不能读取 files:stat");
});

test("Windows 纯文本剪贴板无文件信号时不触发 Win32 进程开销", async () => {
  let winFallbackCalls = 0;
  const harness = makeFileIpcHarness({
    platform: "win32",
    clipboard: {
      availableFormats: () => ["text/plain", "text/html"],
      has: () => false,
      read: () => "",
      readBuffer: () => Buffer.alloc(0),
    },
    readWindowsClipboardFiles: async () => {
      winFallbackCalls += 1;
      return [];
    },
  });

  const files = await harness.invoke("clipboard:readFiles", { sender: { id: 1 } });
  assert.deepEqual(files, []);
  assert.equal(winFallbackCalls, 0);
});

test("Windows FileNameW 与 CF_HDROP 二进制格式解析正常", async (t) => {
  const dir = createTempDir("pi-clip-hdrop-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const a = path.join(dir, "a.txt");
  const b = path.join(dir, "b.bin");
  fs.writeFileSync(a, "hello");
  fs.writeFileSync(b, Buffer.from([1, 2, 3]));

  const header = Buffer.alloc(20);
  header.writeUInt32LE(20, 0);
  header.writeUInt32LE(1, 16);
  const hdrop = Buffer.concat([
    header,
    Buffer.from(`${a}\0`, "utf16le"),
    Buffer.from(`${b}\0`, "utf16le"),
    Buffer.from([0, 0]),
  ]);

  const h1 = makeFileIpcHarness({
    platform: "win32",
    clipboard: {
      availableFormats: () => ["CF_HDROP"],
      has: (n) => n === "CF_HDROP",
      readBuffer: (n) => (n === "CF_HDROP" ? hdrop : Buffer.alloc(0)),
      read: () => "",
    },
  });
  assert.deepEqual(await h1.invoke("clipboard:readFiles", { sender: { id: 1 } }), [a, b]);

  const h2 = makeFileIpcHarness({
    platform: "win32",
    clipboard: {
      availableFormats: () => [],
      has: (n) => n === "FileNameW",
      readBuffer: (n) => (n === "FileNameW" ? Buffer.from(`${a}\0`, "utf16le") : Buffer.alloc(0)),
      read: () => "",
    },
  });
  assert.deepEqual(await h2.invoke("clipboard:readFiles", { sender: { id: 1 } }), [a]);
});

test("macOS 与 Linux 剪贴板文件读取（含实体解码与 gnome-copied-files）", async (t) => {
  const dir = createTempDir("pi-clip-posix-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sample = path.join(dir, "a&b.docx");
  fs.writeFileSync(sample, "doc");

  const darwin = makeFileIpcHarness({
    platform: "darwin",
    clipboard: {
      availableFormats: () => [],
      has: (n) => n === "NSFilenamesPboardType",
      read: (n) => (n === "NSFilenamesPboardType"
        ? `<plist><array><string>${sample.replace(/&/g, "&amp;")}</string></array></plist>`
        : ""),
    },
  });
  assert.deepEqual(await darwin.invoke("clipboard:readFiles", { sender: { id: 1 } }), [sample]);

  const linux = makeFileIpcHarness({
    platform: "linux",
    clipboard: {
      availableFormats: () => ["x-special/gnome-copied-files"],
      has: (n) => n === "x-special/gnome-copied-files",
      read: () => `copy\n${pathToFileURL(sample).href}\n`,
    },
  });
  assert.deepEqual(await linux.invoke("clipboard:readFiles", { sender: { id: 1 } }), [sample]);
});

test("clipboard:saveFileTemp 支持任意类型文件落盘、清理非法文件名并授权读取", async (t) => {
  const harness = makeFileIpcHarness({ platform: "win32" });
  const event = { sender: { id: 7 } };
  const payload = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

  const saved = await harness.invoke("clipboard:saveFileTemp", event, {
    name: "../../evil:name?.pdf",
    data: payload,
  });
  t.after(() => {
    if (saved && saved.path) fs.rmSync(path.dirname(saved.path), { recursive: true, force: true });
  });

  assert.equal(saved.ok, true);
  assert.equal(saved.size, payload.length);
  assert.equal(saved.name, "evil_name_.pdf");
  assert.ok(fs.existsSync(saved.path));
  assert.deepEqual(fs.readFileSync(saved.path), Buffer.from(payload));

  const stat = await harness.invoke("files:stat", event, saved.path);
  assert.deepEqual(stat, { size: payload.length, name: "evil_name_.pdf", isDir: false });

  const invalid = await harness.invoke("clipboard:saveFileTemp", event, { name: "x.bin", data: null });
  assert.equal(invalid.ok, false);
});

test("files:copyFile 在 Windows 上优先调用 Win32 FileDropList 写入", async (t) => {
  const dir = createTempDir("pi-clip-copy-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const target = path.join(dir, "sample.xlsx");
  fs.writeFileSync(target, "xlsx");

  let written = null;
  const harness = makeFileIpcHarness({
    platform: "win32",
    resolveChatFile: async () => ({ exists: true, resolved: target, isDir: false }),
    writeWindowsClipboardFiles: async (files) => {
      written = files;
      return true;
    },
  });

  const res = await harness.invoke("files:copyFile", { sender: { id: 1 } }, { path: target });
  assert.equal(res.ok, true);
  assert.deepEqual(written, [target]);
});

test("Composer 粘贴支持所有类型文件、文件夹、无路径虚拟文件、非光栅图片降级与全局粘贴", async (t) => {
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
    t.skip("No local Chromium/Edge binary available for composer paste DOM test");
    return;
  }

  const { chromium } = require("playwright-core");
  const tmpDir = createTempDir("pi-composer-paste-");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const rendererDir = path.resolve(__dirname, "..", "src", "renderer");
  const htmlFile = path.join(tmpDir, "composer-paste.html");
  fs.writeFileSync(
    htmlFile,
    `<!doctype html><html><head><meta charset="utf-8" /></head><body>
      <div id="messages">chat body</div>
      <input id="other-input" type="text" />
      <div id="drop-overlay" class="hidden"></div>
      <div id="attach-tray" class="hidden"></div>
      <div id="input" contenteditable="true"></div>
      <button id="btn-attach"></button>
      <button id="btn-compose-add"></button>
      <div id="compose-add-menu" class="hidden"></div>
      <button id="btn-db-ref"></button>
      <div id="db-ref-popover" class="hidden"><input class="db-ref-search"><div class="db-ref-list"></div></div>
      <div id="context-ref-popup" class="hidden"></div>
      <div id="slash-popup" class="hidden"></div>
      <button id="btn-send"></button>
      <button id="btn-stop" class="hidden"></button>
      <script>
        window.PiPlatform = { isMac: false, isWindows: true, isModKey: (e) => !!e.ctrlKey, shortcut: (s) => s };
        window.escapeHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));
        window.PiTooltip = { setText() {} };
        window.UiMenu = { bind() {} };
        window.Shortcuts = { dialogOpen: () => false };
        window.Markdown = { render: (s) => "<p>" + window.escapeHtml(s) + "</p>" };
        window.toasts = [];
        window.toast = (msg, level) => window.toasts.push({ msg, level });
        window.state = {
          cwd: "D:\\\\workspace",
          activeFile: "session-1",
          session: { model: { input: ["text", "image"] } },
          pendingAttachments: [],
          commands: [],
          isStreaming: false,
          request: { status: "idle" },
          projectConnecting: false,
          sessionPreparing: false,
        };
        window.els = {
          input: document.getElementById("input"),
          attachTray: document.getElementById("attach-tray"),
          dropOverlay: document.getElementById("drop-overlay"),
          btnAttach: document.getElementById("btn-attach"),
          btnComposeAdd: document.getElementById("btn-compose-add"),
          composeAddMenu: document.getElementById("compose-add-menu"),
          btnDbRef: document.getElementById("btn-db-ref"),
          dbRefPopover: document.getElementById("db-ref-popover"),
          contextRefPopup: document.getElementById("context-ref-popup"),
          slashPopup: document.getElementById("slash-popup"),
          btnSend: document.getElementById("btn-send"),
          btnStop: document.getElementById("btn-stop"),
        };
        window.autogrow = () => {};
        window.updateSendButtonTip = () => {};
        window.abortCurrentRun = () => {};
        window.steerAllQueued = () => false;
        window.ensureConversationReady = async () => true;
        window.savedTempFiles = [];
        window.mockClipFiles = [];
        window.mockClipImage = null;
        window.mockStats = {
          "D:\\\\docs\\\\report.ofd": { size: 12345, name: "report.ofd", isDir: false },
          "D:\\\\docs\\\\folderA": { size: 0, name: "folderA", isDir: true },
          "D:\\\\docs\\\\README": { size: 42, name: "README", isDir: false },
          "D:\\\\docs\\\\vector.svg": { size: 512, name: "vector.svg", isDir: false },
          "D:\\\\docs\\\\broken.png": { size: 16, name: "broken.png", isDir: false },
        };
        window.api = {
          readClipboardFiles: async () => window.mockClipFiles.slice(),
          readClipboardImage: async () => window.mockClipImage,
          readClipboardText: async () => ({ ok: true, text: "" }),
          saveClipboardFileTemp: async ({ name, data }) => {
            const bytes = data ? data.length : 0;
            const fakePath = "C:\\\\Temp\\\\pi-clipboard-files\\\\" + name;
            window.savedTempFiles.push({ name, bytes, fakePath });
            window.mockStats[fakePath] = { size: bytes, name, isDir: false };
            return { ok: true, path: fakePath, size: bytes, name };
          },
          fileStat: async (p) => window.mockStats[p] || null,
          readFileBase64: async (p) => {
            if (p.endsWith("broken.png")) return { ok: true, data: "bm90LWEtcG5n", size: 16 };
            return { ok: false, error: "not image" };
          },
          getPathForFile: (file) => file.__osPath || "",
          pickFiles: async () => [],
        };
      </script>
      <script src="${pathToFileURL(path.join(rendererDir, "composer-drafts.js")).href}"></script>
      <script src="${pathToFileURL(path.join(rendererDir, "composer.js")).href}"></script>
    </body></html>`
  );

  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage();
    await page.goto(pathToFileURL(htmlFile).href, { waitUntil: "load" });

    /* global window, document, DataTransfer, ClipboardEvent, state, els, renderAttachTray, composerOwner */
    const result = await page.evaluate(async () => {
      const waitIdle = async () => {
        for (let i = 0; i < 40; i++) {
          await new Promise((r) => setTimeout(r, 20));
          if (!composerOwner || composerOwner.pending === 0) break;
        }
      };
      const reset = () => {
        state.pendingAttachments = [];
        renderAttachTray();
        els.input.value = "";
        window.toasts = [];
        window.mockClipFiles = [];
        window.mockClipImage = null;
      };

      // 1. 纯文本同步粘贴快路径
      reset();
      els.input.focus();
      const plainData = new DataTransfer();
      plainData.setData("text/plain", "hello world");
      els.input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: plainData }));
      const syncPlainValue = els.input.value;

      // 2. 系统剪贴板多类型文件 + 文件夹 + 无扩展名 + SVG + 损坏 PNG（同时剪贴板自带冗余文件名文本）
      reset();
      window.mockClipFiles = [
        "D:\\docs\\report.ofd",
        "D:\\docs\\folderA",
        "D:\\docs\\README",
        "D:\\docs\\vector.svg",
        "D:\\docs\\broken.png",
      ];
      const mixedData = new DataTransfer();
      mixedData.setData("text/plain", "report.ofd\nfolderA\nREADME\nvector.svg\nbroken.png");
      Object.defineProperty(mixedData, "types", { value: ["text/plain", "Files"] });
      els.input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: mixedData }));
      await waitIdle();
      const caseMulti = {
        inputValue: els.input.value,
        toasts: window.toasts.slice(),
        attachments: state.pendingAttachments.map((a) => ({
          kind: a.kind, name: a.name, isDir: !!a.isDir, typeLabel: a.typeLabel, kindCls: a.kindCls, path: a.path,
        })),
        trayHtml: els.attachTray.innerHTML,
      };

      // 3. 无本地路径的内存/虚拟文件（例如微信/浏览器/压缩包流复制的 PDF 和 TIFF）
      reset();
      const virtualData = new DataTransfer();
      virtualData.items.add(new File([new Uint8Array([1, 2, 3, 4])], "合同草案.pdf", { type: "application/pdf" }));
      virtualData.items.add(new File([new Uint8Array([9, 8, 7])], "scan.tiff", { type: "image/tiff" }));
      els.input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: virtualData }));
      await waitIdle();
      const caseVirtual = {
        toasts: window.toasts.slice(),
        savedTempFiles: window.savedTempFiles.slice(),
        attachments: state.pendingAttachments.map((a) => ({
          kind: a.kind, name: a.name, typeLabel: a.typeLabel, path: a.path, size: a.size,
        })),
      };

      // 4. 焦点不在输入框（在聊天区 #messages）时全局粘贴文件生效
      reset();
      window.mockClipFiles = ["D:\\docs\\report.ofd"];
      const msgEl = document.getElementById("messages");
      const emptyData = new DataTransfer();
      msgEl.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: emptyData }));
      await waitIdle();
      const caseGlobalChat = {
        activeId: document.activeElement && document.activeElement.id,
        count: state.pendingAttachments.length,
        first: state.pendingAttachments[0] ? state.pendingAttachments[0].name : null,
      };

      // 5. 焦点在其他 <input> 时，不劫持其粘贴
      reset();
      window.mockClipFiles = ["D:\\docs\\report.ofd"];
      const otherInput = document.getElementById("other-input");
      otherInput.focus();
      otherInput.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: new DataTransfer() }));
      await waitIdle();
      const caseOtherInput = {
        count: state.pendingAttachments.length,
      };

      // 6. 同一张截图在 items 和 files 中可能是不同的 File 实例。
      reset();
      const png = await new Promise((resolve) => document.createElement("canvas").toBlob(resolve));
      const screenshot = () => new File([png], "image.png", { type: png.type });
      const imageCounts = [];
      for (let i = 0; i < 2; i++) {
        const data = new DataTransfer();
        data.items.add(screenshot());
        Object.defineProperty(data, "files", { value: [screenshot()] });
        els.input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }));
        await waitIdle();
        imageCounts.push(state.pendingAttachments.filter((a) => a.kind === "image").length);
      }

      return { syncPlainValue, caseMulti, caseVirtual, caseGlobalChat, caseOtherInput, imageCounts };
    });

    assert.equal(result.syncPlainValue, "hello world", "纯文本粘贴应保持同步即时插入");

    assert.equal(result.caseMulti.inputValue, "", "随文件附带的冗余文件名不应重复插入输入框");
    assert.equal(result.caseMulti.toasts.length, 0, "所有文件与损坏图片降级都不应弹错");
    assert.equal(result.caseMulti.attachments.length, 5);
    assert.deepEqual(
      result.caseMulti.attachments.map((a) => [a.name, a.isDir, a.typeLabel]),
      [
        ["report.ofd", false, "文档"],
        ["folderA", true, "文件夹"],
        ["README", false, "文件"],
        ["vector.svg", false, "图片"],
        ["broken.png", false, "图片"],
      ]
    );
    assert.match(result.caseMulti.trayHtml, /attach-badge folder/);

    assert.equal(result.caseVirtual.toasts.length, 0);
    assert.equal(result.caseVirtual.attachments.length, 2);
    assert.deepEqual(
      result.caseVirtual.attachments.map((a) => [a.name, a.typeLabel, a.size]),
      [
        ["合同草案.pdf", "PDF", 4],
        ["scan.tiff", "图片", 3],
      ]
    );

    assert.equal(result.caseGlobalChat.activeId, "input");
    assert.equal(result.caseGlobalChat.count, 1);
    assert.equal(result.caseGlobalChat.first, "report.ofd");

    assert.equal(result.caseOtherInput.count, 0, "不能劫持其他输入框的粘贴事件");
    assert.deepEqual(result.imageCounts, [1, 2], "每次主动粘贴同一张截图应只新增一张图片");
  } finally {
    if (browser) await browser.close();
  }
});

test("macOS 剪贴板在 file:///.file/id= 与二进制 plist 时触发 JXA 回退，纯文本不触发子进程", async (t) => {
  const dir = createTempDir("pi-clip-mac-");
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const sampleFile = path.join(dir, "测试报告.ofd");
  const sampleDir = path.join(dir, "设计素材");
  fs.writeFileSync(sampleFile, "ofd");
  fs.mkdirSync(sampleDir);

  let macFallbackCalls = 0;
  const hRefUrl = makeFileIpcHarness({
    platform: "darwin",
    clipboard: {
      availableFormats: () => [],
      has: (n) => n === "public.file-url",
      read: (n) => (n === "public.file-url" ? "file:///.file/id=6571367.123456" : ""),
      readHTML: () => '<img src="https://example.com/a.png">',
    },
    readMacClipboardFiles: async () => {
      macFallbackCalls += 1;
      return [sampleFile, sampleDir, sampleFile];
    },
  });
  const event = { sender: { id: 88 } };
  const files = await hRefUrl.invoke("clipboard:readFiles", event);
  assert.equal(macFallbackCalls, 1);
  assert.deepEqual(files, [sampleFile, sampleDir]);
  assert.equal(await hRefUrl.invoke("clipboard:readHtml", event), '<img src="https://example.com/a.png">');

  let binaryFallbackCalls = 0;
  const hBinPlist = makeFileIpcHarness({
    platform: "darwin",
    clipboard: {
      availableFormats: () => [],
      has: (n) => n === "NSFilenamesPboardType",
      read: (n) => (n === "NSFilenamesPboardType" ? "bplist00binarydata" : ""),
    },
    readMacClipboardFiles: async () => {
      binaryFallbackCalls += 1;
      return [sampleFile];
    },
  });
  assert.deepEqual(await hBinPlist.invoke("clipboard:readFiles", event), [sampleFile]);
  assert.equal(binaryFallbackCalls, 1);

  let textFallbackCalls = 0;
  const hPlain = makeFileIpcHarness({
    platform: "darwin",
    clipboard: {
      availableFormats: () => ["text/plain"],
      has: () => false,
      read: () => "",
    },
    readMacClipboardFiles: async () => {
      textFallbackCalls += 1;
      return [sampleFile];
    },
  });
  assert.deepEqual(await hPlain.invoke("clipboard:readFiles", event), []);
  assert.equal(textFallbackCalls, 0);
});

test("TerminalClipboard 双端（Windows / macOS）支持文件、文件夹、虚拟文件、纯图复制与图文混合粘贴", async () => {
  const savedCalls = [];
  const makeApi = ({ files = [], html = "", hasImg = false, tempImgPath = "", tempDir = "/tmp/pi" } = {}) => ({
    readClipboardFiles: async () => files,
    readClipboardHtml: async () => html,
    hasClipboardImage: async () => hasImg,
    saveClipboardImageTemp: async () => (tempImgPath ? { ok: true, path: tempImgPath } : { ok: false, empty: true }),
    saveClipboardFileTemp: async ({ name, data }) => {
      const savedPath = `${tempDir}/${name}`;
      savedCalls.push({ name, len: typeof data === "string" ? data.length : data.length, savedPath });
      return { ok: true, path: savedPath };
    },
  });

  // 1. macOS Finder 多文件 + 文件夹（含空格与单引号）：优先路径而非纯文件名
  const macFiles = await TerminalClipboard.resolveTerminalPastePayload({
    api: makeApi({ files: ["/Users/alice/my docs/a'b.ofd", "/Users/alice/项目目录"] }),
    readText: async () => "a'b.ofd\n项目目录",
    isLocal: true,
    isWindows: false,
    imageStrategy: "ctrl-v",
  });
  assert.equal(macFiles.kind, "files");
  assert.equal(macFiles.text, "'/Users/alice/my docs/a'\\''b.ofd' '/Users/alice/项目目录'");

  // 2. Windows 资源管理器多文件 + 文件夹：双引号安全包裹
  const winFiles = await TerminalClipboard.resolveTerminalPastePayload({
    api: makeApi({ files: ["D:\\docs\\测试 报告.ofd", "D:\\docs\\资料夹"] }),
    readText: async () => "",
    isLocal: true,
    isWindows: true,
    imageStrategy: "ctrl-v",
  });
  assert.equal(winFiles.kind, "files");
  assert.equal(winFiles.text, '"D:\\docs\\测试 报告.ofd" "D:\\docs\\资料夹"');

  // 3. 浏览器/微信“复制图片”（同时附带 <img> HTML 与冗余文件名/URL 文本）：
  //    PTY 模式透传 \x16，Rich Input 模式落盘临时 PNG 路径
  const copyImgApi = makeApi({
    html: '<html><body><img src="https://cdn.example.com/pic.png" alt="pic.png"></body></html>',
    hasImg: true,
    tempImgPath: "/tmp/pi-clipboard-images/paste-1.png",
  });
  const ptyCopyImg = await TerminalClipboard.resolveTerminalPastePayload({
    api: copyImgApi,
    readText: async () => "https://cdn.example.com/pic.png",
    isLocal: true,
    isWindows: false,
    imageStrategy: "ctrl-v",
  });
  assert.equal(ptyCopyImg.kind, "ctrl-v");

  const richCopyImg = await TerminalClipboard.resolveTerminalPastePayload({
    api: copyImgApi,
    readText: async () => "pic.png",
    isLocal: true,
    isWindows: false,
    imageStrategy: "save-path",
  });
  assert.equal(richCopyImg.kind, "image-path");
  assert.equal(richCopyImg.text, "/tmp/pi-clipboard-images/paste-1.png");

  // 4. 图文混合（正文 + data:image/* 内嵌图）：正文与落盘图片路径一起粘贴
  const tinyPngB64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
  const mixed = await TerminalClipboard.resolveTerminalPastePayload({
    api: makeApi({
      html: `<div>请帮我分析这张图</div><img src="data:image/png;base64,${tinyPngB64}">`,
      tempDir: "/tmp/pi-files",
    }),
    readText: async () => "请帮我分析这张图",
    isLocal: true,
    isWindows: false,
    imageStrategy: "ctrl-v",
  });
  assert.equal(mixed.kind, "text");
  assert.match(mixed.text, /^请帮我分析这张图 \/tmp\/pi-files\/paste-img-\d+-1\.png$/);

  // 5. DOM paste 中的无路径虚拟文件（如微信/浏览器 PDF 与 TIFF）：自动落盘为临时文件并转义路径
  const fakePdf = {
    name: "需求 评审.pdf",
    type: "application/pdf",
    arrayBuffer: async () => new Uint8Array([0x25, 0x50, 0x44, 0x46]).buffer,
  };
  const virtualPaste = await TerminalClipboard.resolveTerminalPastePayload({
    api: makeApi({ tempDir: "/tmp/pi-virtual" }),
    readText: async () => "需求 评审.pdf",
    clipboardSnapshot: { text: "需求 评审.pdf", html: "", files: [{ file: fakePdf, osPath: "" }] },
    isLocal: true,
    isWindows: false,
    imageStrategy: "ctrl-v",
  });
  assert.equal(virtualPaste.kind, "files");
  assert.equal(virtualPaste.text, "'/tmp/pi-virtual/需求 评审.pdf'");

  // 6. SSH 远程终端（isLocal: false）：绝不泄露本地路径，仅粘贴纯文本
  const sshPaste = await TerminalClipboard.resolveTerminalPastePayload({
    api: makeApi({ files: ["/Users/alice/secret.pdf"], html: `<img src="data:image/png;base64,${tinyPngB64}">` }),
    readText: async () => "remote command",
    isLocal: false,
    isWindows: false,
    imageStrategy: "ctrl-v",
  });
  assert.deepEqual(sshPaste, { kind: "text", text: "remote command" });
  assert.ok(savedCalls.length >= 2);
});

test("TerminalWorkspace (macOS) 端到端粘贴：Cmd+V、顶栏 Edit->Paste、Rich Input 与虚拟文件拖拽", async (t) => {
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
    t.skip("No local Chromium/Edge binary available for macOS terminal paste DOM test");
    return;
  }

  const { chromium } = require("playwright-core");
  const tmpDir = createTempDir("pi-term-mac-paste-");
  const rootDir = path.resolve(__dirname, "..");
  const rendererDir = path.join(rootDir, "src", "renderer");
  const htmlFile = path.join(tmpDir, "mac-term-paste.html");
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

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
    `window.PiPlatform = { isMac: true, isWindows: false, isModKey: (e) => !!e.metaKey, shortcut: (s) => s };` +
    `window.escapeHtml = (s) => String(s || "").replace(/[&<>"]/g, (c) => ({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;"}[c]));` +
    `window.toast = () => {}; window.showErrorToast = () => {};` +
    `window.PiTooltip = { setText() {} };` +
    `window.PiResizer = { bind() {} };` +
    `window.state = { cwd: "/Users/alice/proj" };` +
    `</script>` +
    `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "xterm", "lib", "xterm.js")).href}"></script>` +
    `<script src="${pathToFileURL(path.join(rootDir, "node_modules", "@xterm", "addon-fit", "lib", "addon-fit.js")).href}"></script>` +
    `<script src="${pathToFileURL(path.join(rendererDir, "terminal-unicode.js")).href}"></script>` +
    `<script src="${pathToFileURL(path.join(rendererDir, "terminal-xterm.js")).href}"></script>` +
    `<script src="${pathToFileURL(path.join(rendererDir, "terminal-clipboard.js")).href}"></script>` +
    `<script src="${pathToFileURL(path.join(rendererDir, "terminal-agent-activity.js")).href}"></script><script src="${pathToFileURL(path.join(rendererDir, "terminal-blocks.js")).href}"></script>` +
    require("./helpers/terminal-workspace-html")() +
    `</body></html>`,
    "utf8",
  );

  let browser;
  try {
    browser = await chromium.launch({ executablePath, headless: true });
    const page = await browser.newPage({ viewport: { width: 1020, height: 640 } });
    const errors = [];
    page.on("pageerror", (err) => errors.push(err.message));
    await page.goto(pathToFileURL(htmlFile).href, { waitUntil: "load" });

    const report = await page.evaluate(async () => {
      const wait = (ms) => new Promise((r) => setTimeout(r, ms));
      let dataCb = null;
      const ptyWrites = [];
      let clipFiles = [];
      let clipText = "";
      let clipHtml = "";
      let clipHasImg = false;

      const api = {
        terminalProfiles: async () => ({ ok: true, profiles: [{ id: "zsh", label: "zsh", supportsIntegration: true }], defaultProfileId: "zsh" }),
        terminalCreate: async () => ({ ok: true, id: "s_mac", cwd: "/Users/alice/proj", shell: "zsh", integration: "zsh" }),
        terminalWrite: async (_id, data) => { ptyWrites.push(data); return { ok: true }; },
        terminalAck: () => {},
        terminalResize: async () => ({ ok: true }),
        terminalKill: async () => ({ ok: true }),
        readClipboardFiles: async () => clipFiles.slice(),
        readClipboardText: async () => ({ ok: true, text: clipText }),
        readClipboardHtml: async () => clipHtml,
        hasClipboardImage: async () => clipHasImg,
        saveClipboardImageTemp: async () => (clipHasImg ? { ok: true, path: "/tmp/pi-clipboard-images/mac-shot.png" } : { ok: false, empty: true }),
        saveClipboardFileTemp: async ({ name }) => ({ ok: true, path: `/tmp/pi-clipboard-files/${name}` }),
        getPathForFile: (file) => file.__osPath || "",
        onTerminalData: (cb) => { dataCb = cb; },
        onTerminalExit: () => {},
        onSshShellData: () => {},
        onSshShellExit: () => {},
        onSshChanged: () => {},
        sshList: async () => ({ ok: true, connections: [] }),
        terminalWorkflowsList: async () => ({ ok: true, items: [] }),
        gitWorkspaceChanges: async () => ({ ok: true, branch: "main", root: "/Users/alice/proj", files: [] }),
      };

      globalThis.TerminalWorkspace.init({ api, state: globalThis.state });
      await globalThis.TerminalWorkspace.openContext();
      await wait(80);
      dataCb?.({ id: "s_mac", data: "\x1b[?2004hagy> " });
      await wait(40);

      const ta = document.querySelector(".tw-xterm-host .xterm-helper-textarea");
      ta.focus();

      // 1. macOS Cmd+V 粘贴 Finder 文件（剪贴板同时带纯文件名文本）
      clipFiles = ["/Users/alice/My Docs/报告.ofd", "/Users/alice/素材目录"];
      clipText = "报告.ofd\n素材目录";
      ptyWrites.length = 0;
      ta.dispatchEvent(new globalThis.KeyboardEvent("keydown", { key: "v", code: "KeyV", metaKey: true, bubbles: true, cancelable: true }));
      await wait(50);
      const afterMacCmdVFiles = ptyWrites.slice();

      // 2. macOS Cmd+V 粘贴纯截图 -> 透传 \x16 供 agy 原生读图
      clipFiles = [];
      clipText = "";
      clipHasImg = true;
      ptyWrites.length = 0;
      ta.dispatchEvent(new globalThis.KeyboardEvent("keydown", { key: "v", code: "KeyV", metaKey: true, bubbles: true, cancelable: true }));
      await wait(50);
      const afterMacCmdVImg = ptyWrites.slice();

      // 3. macOS 顶栏 Edit -> Paste（原生 DOM paste 事件）粘贴无路径虚拟 PDF，避免 xterm 退化成纯文件名
      clipFiles = [];
      clipText = "";
      clipHasImg = false;
      ptyWrites.length = 0;
      const menuDt = new DataTransfer();
      menuDt.items.add(new File([new Uint8Array([1, 2, 3])], "合同 附件.pdf", { type: "application/pdf" }));
      menuDt.setData("text/plain", "合同 附件.pdf");
      const pasteEv = new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: menuDt });
      ta.dispatchEvent(pasteEv);
      await wait(50);
      const afterMenuPasteVirtual = ptyWrites.slice();
      const menuPastePrevented = pasteEv.defaultPrevented;

      // 4. 拖拽无路径虚拟文件到终端窗格 -> 自动落盘并粘贴 POSIX 路径
      ptyWrites.length = 0;
      const dropDt = new DataTransfer();
      dropDt.items.add(new File([new Uint8Array([9, 8])], "设计稿.svg", { type: "image/svg+xml" }));
      const paneEl = document.querySelector(".tw-pane");
      paneEl.dispatchEvent(new globalThis.DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: dropDt }));
      await wait(50);
      const afterVirtualDrop = ptyWrites.slice();

      // 5. Rich Input（Cmd+G）支持粘贴 Finder 文件与截图（落盘路径）
      ta.dispatchEvent(new globalThis.KeyboardEvent("keydown", { key: "g", code: "KeyG", metaKey: true, bubbles: true, cancelable: true }));
      await wait(30);
      const richTa = document.querySelector("[data-pane-rich-textarea]");
      richTa.focus();
      clipFiles = ["/Users/alice/My Docs/说明.docx"];
      clipText = "说明.docx";
      const richFileDt = new DataTransfer();
      richFileDt.setData("text/plain", "说明.docx");
      Object.defineProperty(richFileDt, "types", { value: ["text/plain", "Files"] });
      richTa.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: richFileDt }));
      await wait(50);
      const richAfterFile = richTa.value;

      richTa.value = "请看图 ";
      richTa.setSelectionRange(richTa.value.length, richTa.value.length);
      clipFiles = [];
      clipText = "";
      clipHasImg = true;
      const richImgDt = new DataTransfer();
      richTa.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: richImgDt }));
      await wait(50);
      const richAfterImg = richTa.value;

      return {
        afterMacCmdVFiles,
        afterMacCmdVImg,
        menuPastePrevented,
        afterMenuPasteVirtual,
        afterVirtualDrop,
        richAfterFile,
        richAfterImg,
      };
    });

    assert.deepEqual(errors, []);
    assert.deepEqual(report.afterMacCmdVFiles, ["\x1b[200~'/Users/alice/My Docs/报告.ofd' '/Users/alice/素材目录'\x1b[201~"]);
    assert.deepEqual(report.afterMacCmdVImg, ["\x16"]);
    assert.equal(report.menuPastePrevented, true);
    assert.deepEqual(report.afterMenuPasteVirtual, ["\x1b[200~'/tmp/pi-clipboard-files/合同 附件.pdf'\x1b[201~"]);
    assert.deepEqual(report.afterVirtualDrop, ["\x1b[200~'/tmp/pi-clipboard-files/设计稿.svg'\x1b[201~"]);
    assert.equal(report.richAfterFile, "'/Users/alice/My Docs/说明.docx'");
    assert.equal(report.richAfterImg, "请看图 /tmp/pi-clipboard-images/mac-shot.png");
  } finally {
    if (browser) await browser.close();
  }
});
