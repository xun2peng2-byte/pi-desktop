// Desktop appearance E2E: theme upload, wallpaper upload, live controls, persistence,
// and responsive modal layout. Run only against an isolated instance:
//   node tools/start.js --remote-debugging-port=9666 --user-data-dir=C:/tmp/appearance-e2e/udd
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");

const PORT = process.env.CDP_PORT || 9666;
const ROOT = process.env.APPEARANCE_E2E_DIR || "C:/tmp/appearance-e2e";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
let failures = 0;
const pending = new Map();

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL ${name}${detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 400)}`}`);
  }
}

function send(method, params = {}) {
  return new Promise((resolve, reject) => {
    const id = ++messageId;
    pending.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });
}

async function evaluate(expression) {
  const response = await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 900));
  return response.result ? response.result.value : undefined;
}

async function waitFor(expression, timeoutMs = 20000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // Renderer may be reloading.
    }
    await sleep(250);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (const byte of buffer) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuffer = Buffer.from(type);
  const output = Buffer.alloc(data.length + 12);
  output.writeUInt32BE(data.length, 0);
  typeBuffer.copy(output, 4);
  data.copy(output, 8);
  output.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), data.length + 8);
  return output;
}

function createWallpaper(file) {
  const width = 360;
  const height = 220;
  const raw = Buffer.alloc((width * 3 + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 3 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const offset = row + 1 + x * 3;
      const wave = Math.round(24 * Math.sin((x + y) / 34));
      raw[offset] = Math.max(0, Math.min(255, 28 + Math.round(165 * x / width) + wave));
      raw[offset + 1] = Math.max(0, Math.min(255, 82 + Math.round(80 * y / height)));
      raw[offset + 2] = Math.max(0, Math.min(255, 120 + Math.round(90 * (width - x) / width) - wave));
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(raw, { level: 9 })),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
  fs.writeFileSync(file, png);
}

async function setFileInput(selector, file) {
  const documentNode = await send("DOM.getDocument", { depth: -1, pierce: true });
  const found = await send("DOM.querySelector", { nodeId: documentNode.root.nodeId, selector });
  if (!found.nodeId) throw new Error(`file input not found: ${selector}`);
  await send("DOM.setFileInputFiles", { nodeId: found.nodeId, files: [path.resolve(file)] });
}

async function screenshot(file) {
  const shot = await send("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
  const data = Buffer.from(shot.data, "base64");
  fs.writeFileSync(file, data);
  return data.length;
}

async function main() {
  fs.mkdirSync(ROOT, { recursive: true });
  const themeFile = path.join(ROOT, "aurora-e2e.jsonc");
  const wallpaperFile = path.join(ROOT, "wallpaper-e2e.png");
  fs.writeFileSync(themeFile, `{
    // VS Code-compatible workbench colors
    "name": "Aurora E2E",
    "type": "light",
    "colors": {
      "editor.background": "#eef6f0",
      "editor.foreground": "#203129",
      "sideBar.background": "#cfe8d5",
      "--bg-sidebar": "#bee1c8",
      "editorWidget.background": "#f8fcf9",
      "focusBorder": "#4f7fd8",
      "gitDecoration.addedResourceForeground": "#3d9368",
      "editorWarning.foreground": "#b67822",
    },
  }`);
  createWallpaper(wallpaperFile);

  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("pi desktop page target not found");
  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const waiter = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) waiter.reject(new Error(message.error.message));
    else waiter.resolve(message.result || {});
  };
  await send("Page.enable");
  await send("DOM.enable");
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`, 60000, "application boot");

  console.log("[1] Open appearance manager");
  await evaluate(`document.getElementById("btn-theme").click(); document.getElementById("appearance-manage").click(); true`);
  await waitFor(`!document.getElementById("appearance-overlay").classList.contains("hidden")`, 5000, "appearance modal");
  check("manager opens", true);

  console.log("[2] Import VS Code JSONC theme");
  await setFileInput("#appearance-theme-file", themeFile);
  await waitFor(`document.documentElement.style.getPropertyValue("--bg").trim() === "#eef6f0"`, 10000, "custom theme applied");
  const themeState = await evaluate(`(() => ({
    theme: document.documentElement.dataset.theme,
    bg: getComputedStyle(document.documentElement).getPropertyValue("--bg").trim(),
    panel: getComputedStyle(document.documentElement).getPropertyValue("--bg-panel").trim(),
    accent: getComputedStyle(document.documentElement).getPropertyValue("--accent").trim(),
    sidebar: getComputedStyle(document.documentElement).getPropertyValue("--bg-sidebar").trim(),
    imported: !!document.querySelector("[data-theme-select]")
  }))()`);
  check("VS Code colors map to desktop tokens", themeState.bg === "#eef6f0" && themeState.panel === "#cfe8d5" && themeState.sidebar === "#bee1c8", themeState);
  check("custom theme is active", themeState.theme === "light" && themeState.imported, themeState);

  console.log("[3] Import generated PNG wallpaper");
  await setFileInput("#appearance-background-file", wallpaperFile);
  await waitFor(`document.documentElement.dataset.hasBackground === "true"`, 10000, "wallpaper applied");
  const wallpaperState = await evaluate(`(() => {
    let group = document.querySelector(".session-group-head");
    const temporaryGroup = !group;
    if (!group) {
      group = document.createElement("div");
      group.className = "session-group-head";
      document.getElementById("sidebar").appendChild(group);
    }
    const probe = document.createElement("i");
    probe.style.background = "color-mix(in srgb, var(--bg-sidebar) 76%, transparent)";
    document.body.appendChild(probe);
    const result = {
      image: getComputedStyle(document.body, "::before").backgroundImage.slice(0, 40),
      preview: !!document.querySelector(".appearance-preview-image"),
      file: document.querySelector(".appearance-file-row > span")?.textContent || "",
      sessionBackground: getComputedStyle(document.getElementById("session-view")).backgroundColor,
      chatBackground: getComputedStyle(document.querySelector(".chat-surface")).backgroundColor,
      chatBackdrop: getComputedStyle(document.querySelector(".chat-surface")).backdropFilter,
      groupBackground: getComputedStyle(group).backgroundColor,
      expectedGroupBackground: getComputedStyle(probe).backgroundColor,
      surfaceOpacity: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--wallpaper-surface-opacity")),
      contentOpacity: parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--wallpaper-content-opacity"))
    };
    probe.remove();
    if (temporaryGroup) group.remove();
    return result;
  })()`);
  check("wallpaper renders in app and preview", wallpaperState.image.startsWith('url("data:image/png;base64,') && wallpaperState.preview, wallpaperState);
  check("uploaded filename is visible", wallpaperState.file === "wallpaper-e2e.png", wallpaperState);
  check("session shell does not stack a second wallpaper surface", wallpaperState.sessionBackground === "rgba(0, 0, 0, 0)", wallpaperState);
  check("chat keeps one lighter wallpaper surface", wallpaperState.chatBackground !== "rgba(0, 0, 0, 0)" && wallpaperState.contentOpacity < wallpaperState.surfaceOpacity, wallpaperState);
  check("chat surface does not blur the wallpaper again", wallpaperState.chatBackdrop === "none", wallpaperState);
  check("date group headers follow the custom sidebar color", wallpaperState.groupBackground === wallpaperState.expectedGroupBackground, wallpaperState);

  console.log("[4] Change live wallpaper controls");
  await evaluate(`document.querySelector('[data-background-fit="contain"]').click(); true`);
  await waitFor(`document.querySelector('[data-background-fit="contain"].active')`, 3000, "fit control");
  await evaluate(`(() => {
    const set = (id, value) => { const input = document.getElementById(id); input.value = value; input.dispatchEvent(new Event("input", { bubbles: true })); };
    set("appearance-image-opacity", 64);
    set("appearance-blur", 9);
    set("appearance-overlay-opacity", 31);
    set("appearance-surface-opacity", 72);
    const position = document.getElementById("appearance-background-position");
    position.value = "bottom right";
    position.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  })()`);
  await sleep(900);
  const liveState = await evaluate(`(() => ({
    size: document.documentElement.style.getPropertyValue("--wallpaper-size"),
    position: document.documentElement.style.getPropertyValue("--wallpaper-position"),
    opacity: document.documentElement.style.getPropertyValue("--wallpaper-image-opacity"),
    blur: document.documentElement.style.getPropertyValue("--wallpaper-blur"),
    surface: document.documentElement.style.getPropertyValue("--wallpaper-surface-opacity"),
    content: document.documentElement.style.getPropertyValue("--wallpaper-content-opacity")
  }))()`);
  check("controls update CSS immediately", liveState.size === "contain" && liveState.position === "bottom right" && liveState.opacity === "0.64" && liveState.blur === "9px" && liveState.surface === "72%" && liveState.content === "43%", liveState);
  const persisted = await evaluate(`window.piDesktop.getAppearance().then(r => r.appearance.background)`);
  check("controls persist in main process", persisted.fit === "contain" && persisted.blur === 9 && persisted.surfaceOpacity === 72, persisted);

  console.log("[5] Reload and verify restoration");
  await send("Page.reload", { ignoreCache: true });
  await sleep(500);
  await waitFor(`document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden") && document.documentElement.dataset.hasBackground === "true" && getComputedStyle(document.documentElement).getPropertyValue("--bg").trim() === "#eef6f0"`, 60000, "appearance restored after reload");
  const restored = await evaluate(`(() => ({
    blur: document.documentElement.style.getPropertyValue("--wallpaper-blur"),
    position: document.documentElement.style.getPropertyValue("--wallpaper-position"),
    customRows: document.querySelectorAll("#theme-list .theme-row").length
  }))()`);
  check("theme and wallpaper restore before use", restored.blur === "9px" && restored.position === "bottom right" && restored.customRows === 7, restored);

  console.log("[6] Theme picker layering");
  await evaluate(`document.getElementById("release-notes-close")?.click(); document.getElementById("btn-global-tools").click(); document.getElementById("btn-theme").click(); true`);
  await waitFor(`!document.getElementById("theme-popover").classList.contains("hidden")`, 3000, "theme picker");
  const pickerLayer = await evaluate(`(() => {
    const row = document.querySelector("#theme-popover .theme-row");
    const rect = row.getBoundingClientRect();
    const topElement = document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2);
    return {
      topElement: topElement && topElement.className,
      pickerOwnsPoint: document.getElementById("theme-popover").contains(topElement),
      topbarZIndex: getComputedStyle(document.getElementById("topbar")).zIndex
    };
  })()`);
  check("theme picker renders above the work surface", pickerLayer.pickerOwnsPoint && Number(pickerLayer.topbarZIndex) > 0, pickerLayer);

  console.log("[7] Desktop and narrow viewport layout");
  await evaluate(`document.getElementById("appearance-manage").click(); true`);
  await waitFor(`!document.getElementById("appearance-overlay").classList.contains("hidden")`, 5000, "manager reopened");
  await sleep(450);
  const desktopLayout = await evaluate(`(() => {
    const modal = document.getElementById("appearance-modal").getBoundingClientRect();
    const body = document.querySelector(".appearance-body").getBoundingClientRect();
    const footer = document.querySelector(".appearance-footer").getBoundingClientRect();
    return { left: modal.left, right: modal.right, top: modal.top, bottom: modal.bottom, viewportW: innerWidth, viewportH: innerHeight, bodyBottom: body.bottom, footerTop: footer.top };
  })()`);
  check("desktop modal stays inside viewport", desktopLayout.left >= 0 && desktopLayout.right <= desktopLayout.viewportW && desktopLayout.top >= 0 && desktopLayout.bottom <= desktopLayout.viewportH, desktopLayout);
  check("desktop body does not overlap footer", desktopLayout.bodyBottom <= desktopLayout.footerTop + 1, desktopLayout);
  const desktopShot = await screenshot(path.join(ROOT, "appearance-desktop.png"));
  check("desktop screenshot is nonblank", desktopShot > 20000, desktopShot);

  await send("Emulation.setDeviceMetricsOverride", { width: 720, height: 760, deviceScaleFactor: 1, mobile: false });
  await sleep(500);
  const narrowLayout = await evaluate(`(() => {
    const modal = document.getElementById("appearance-modal").getBoundingClientRect();
    const sections = [...document.querySelectorAll(".appearance-section")].map(el => el.getBoundingClientRect());
    return { left: modal.left, right: modal.right, top: modal.top, bottom: modal.bottom, viewportW: innerWidth, viewportH: innerHeight, firstBottom: sections[0].bottom, secondTop: sections[1].top, modalScrollW: document.getElementById("appearance-modal").scrollWidth, modalClientW: document.getElementById("appearance-modal").clientWidth };
  })()`);
  check("narrow modal stays inside viewport", narrowLayout.left >= 0 && narrowLayout.right <= narrowLayout.viewportW && narrowLayout.top >= 0 && narrowLayout.bottom <= narrowLayout.viewportH, narrowLayout);
  check("narrow sections stack without overlap", narrowLayout.secondTop >= narrowLayout.firstBottom - 1 && narrowLayout.modalScrollW <= narrowLayout.modalClientW, narrowLayout);
  const narrowShot = await screenshot(path.join(ROOT, "appearance-narrow.png"));
  check("narrow screenshot is nonblank", narrowShot > 12000, narrowShot);

  console.log("[8] Immersive wallpaper mode and restoration");
  await send("Emulation.clearDeviceMetricsOverride");
  await evaluate(`document.getElementById("appearance-done").click(); true`);
  await waitFor(`document.getElementById("appearance-overlay").classList.contains("hidden")`, 3000, "manager closed");
  const normalShot = await screenshot(path.join(ROOT, "appearance-normal.png"));
  check("normal wallpaper screenshot is nonblank", normalShot > 20000, normalShot);
  await evaluate(`document.getElementById("btn-immersive").click(); true`);
  await waitFor(`document.documentElement.dataset.immersive === "true"`, 3000, "immersive mode");
  const immersiveState = await evaluate(`(() => {
    const composer = document.getElementById("composer").getBoundingClientRect();
    const button = document.getElementById("btn-immersive").getBoundingClientRect();
    return {
      sidebar: getComputedStyle(document.getElementById("sidebar")).display,
      tabbar: getComputedStyle(document.getElementById("tabbar")).display,
      topbar: getComputedStyle(document.getElementById("topbar")).display,
      statusbar: getComputedStyle(document.getElementById("statusbar")).display,
      chatBackground: getComputedStyle(document.querySelector(".chat-surface")).backgroundColor,
      chatBackdrop: getComputedStyle(document.querySelector(".chat-surface")).backdropFilter,
      composerBackdrop: getComputedStyle(document.getElementById("composer")).backdropFilter,
      buttonPressed: document.getElementById("btn-immersive").getAttribute("aria-pressed"),
      buttonVisible: button.width > 0 && button.height > 0,
      composerInsideViewport: composer.left >= 0 && composer.right <= innerWidth && composer.bottom <= innerHeight
    };
  })()`);
  check("immersive mode removes nonessential chrome", [immersiveState.sidebar, immersiveState.tabbar, immersiveState.topbar, immersiveState.statusbar].every(value => value === "none"), immersiveState);
  check("immersive chat is clear while controls stay glass", immersiveState.chatBackground === "rgba(0, 0, 0, 0)" && immersiveState.chatBackdrop === "none" && immersiveState.composerBackdrop !== "none", immersiveState);
  check("immersive exit remains reachable", immersiveState.buttonPressed === "true" && immersiveState.buttonVisible && immersiveState.composerInsideViewport, immersiveState);
  const immersiveShot = await screenshot(path.join(ROOT, "appearance-immersive.png"));
  check("immersive screenshot is nonblank", immersiveShot > 20000, immersiveShot);
  await sleep(500);
  const savedImmersive = await evaluate(`window.piDesktop.getAppearance().then(r => r.appearance.background.immersive)`);
  check("immersive mode persists in main process", savedImmersive === true, savedImmersive);

  await send("Page.reload", { ignoreCache: true });
  await waitFor(`document.getElementById("boot-screen")?.classList.contains("hidden") && document.documentElement.dataset.immersive === "true"`, 60000, "immersive mode restored");
  check("immersive mode restores after reload", await evaluate(`document.getElementById("btn-immersive").getAttribute("aria-pressed") === "true"`));
  await evaluate(`document.getElementById("btn-immersive").click(); true`);
  await waitFor(`!document.documentElement.dataset.immersive`, 3000, "immersive mode exited");
  await sleep(300);
  const savedExit = await evaluate(`window.piDesktop.getAppearance().then(r => r.appearance.background.immersive)`);
  check("immersive exit persists in main process", savedExit === false, savedExit);

  console.log(failures ? `\n${failures} checks failed` : "\nAll appearance checks passed");
  try { ws.send(JSON.stringify({ id: ++messageId, method: "Browser.close" })); } catch { /* ignore */ }
  setTimeout(() => process.exit(failures ? 1 : 0), 300);
}

main().catch((error) => {
  console.error("FATAL:", error.stack || error.message);
  try { if (ws) ws.send(JSON.stringify({ id: ++messageId, method: "Browser.close" })); } catch { /* ignore */ }
  setTimeout(() => process.exit(1), 200);
});
