// Chat file-reference regression check.
// Prerequisite: isolated app instance on port 9555, never the user's running instance:
//   node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/file-ref-e2e
"use strict";

const { createCdpClient } = require("./cdp-client");
const { execSync } = require("child_process");

const fs = require("fs");
const os = require("os");
const path = require("path");

const PORT = process.env.CDP_PORT || 9555;
const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-file-ref-e2e-"));
const output = path.join(root, "output");
const duplicateA = path.join(root, "duplicate-a");
const duplicateB = path.join(root, "duplicate-b");
const spacedOutput = path.join(root, "output with spaces");
const existingName = "verified-report.docx";
const existingRef = `${existingName}:2`;
const missingName = "missing-report.docx";
const duplicateName = "ambiguous-report.txt";
const spacedName = "generated-rules.yaml";
const spacedTarget = path.join(spacedOutput, spacedName);
fs.mkdirSync(output);
fs.mkdirSync(duplicateA);
fs.mkdirSync(duplicateB);
fs.mkdirSync(spacedOutput);
fs.writeFileSync(path.join(output, existingName), "document");
fs.writeFileSync(path.join(duplicateA, duplicateName), "first");
fs.writeFileSync(path.join(duplicateB, duplicateName), "second");
fs.writeFileSync(spacedTarget, "rules");

const source = [
  "Files:",
  `- \`${existingRef}\``,
  `- \`${missingName}\``,
  `- \`${duplicateName}\``,
  "- `customer.status`",
  "",
  "Explicit generated file:",
  `[${spacedName}](<${spacedTarget}>)`,
  "",
  "Local directories:",
  "```text",
  output,
  duplicateA,
  duplicateB,
  "```",
].join("\n");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let send;
let evaluate;
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail)}` : ""}`);
  }
}

async function main() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);

  ({ send, evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  await send("Runtime.enable");
  await send("Page.bringToFront");
  await evaluate(`window.focus()`);

  for (let i = 0; i < 80; i++) {
    if (await evaluate(`!!window.piDesktop && !!document.getElementById("chat")`)) break;
    await sleep(250);
  }

  const result = await evaluate(`(async () => {
    const source = ${JSON.stringify(source)};
    const names = ${JSON.stringify({ existingName: existingRef, missingName, duplicateName, spacedTarget })};
    const host = document.createElement("div");
    host.id = "file-ref-e2e-host";
    host.className = "md";
    host.innerHTML = Markdown.render(source);
    document.getElementById("chat").appendChild(host);

    const find = (raw) => [...host.querySelectorAll("[data-file-path]")].find((el) => el.dataset.filePath === raw);
    const field = [...host.querySelectorAll("code")].find((el) => el.textContent === "customer.status");
    const initial = {
      existingTag: find(names.existingName)?.tagName,
      fieldTag: field?.tagName,
      fieldCandidate: !!field?.dataset.filePath,
      spacedTag: find(names.spacedTarget)?.tagName,
      buttons: host.querySelectorAll("button.file-chip").length,
    };

    processFileChips(host, { sourceText: source });
    const started = Date.now();
    while (Date.now() - started < 10000 && find(names.existingName)?.tagName !== "BUTTON") {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }

    const existing = find(names.existingName);
    const missing = find(names.missingName);
    const duplicate = find(names.duplicateName);
    const spaced = find(names.spacedTarget);
    const existingStyle = existing ? getComputedStyle(existing) : null;
    const iconStyle = existing?.querySelector("svg") ? getComputedStyle(existing.querySelector("svg")) : null;
    const existingVisual = {
      borderWidths: existingStyle ? [
        existingStyle.borderTopWidth,
        existingStyle.borderRightWidth,
        existingStyle.borderBottomWidth,
        existingStyle.borderLeftWidth,
      ] : [],
      borderRadius: existingStyle?.borderRadius,
      fontFamily: existingStyle?.fontFamily,
      iconWidth: iconStyle?.width,
      iconPadding: iconStyle?.paddingLeft,
      iconBackground: iconStyle?.backgroundColor,
    };
    existing.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 24, clientY: 24 }));
    const contextMenu = document.querySelector(".file-chip-ctx-menu");
    const contextMenuActs = [...(contextMenu?.querySelectorAll("[data-act]") || [])].map((item) => item.dataset.act);
    const contextMenuLabels = [...(contextMenu?.querySelectorAll("[data-act]") || [])].map((item) => item.textContent.trim());
    contextMenu?.querySelector('[data-act="copy-path"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    let copiedPath = "";
    try { copiedPath = await navigator.clipboard.readText(); } catch (error) { copiedPath = String(error); }

    // 复制：把文件本体写入系统剪贴板（访达/资源管理器可粘贴）
    existing.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 24, clientY: 24 }));
    document.querySelector('.file-chip-ctx-menu [data-act="copy-file"]')?.click();
    await new Promise((resolve) => setTimeout(resolve, 300));
    const copyFileToast = [...document.querySelectorAll(".toast")].map((el) => el.textContent.trim()).join("|");

    existing.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 24, clientY: 24 }));
    document.body.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    const closesOnOutsideClick = !document.querySelector(".file-chip-ctx-menu");
    existing.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 24, clientY: 24 }));
    document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, key: "Escape" }));
    const closesOnEscape = !document.querySelector(".file-chip-ctx-menu");
    const toastCount = document.querySelectorAll(".toast").length;
    missing.click();
    field.click();
    await new Promise((resolve) => setTimeout(resolve, 100));
    const inertClickToastDelta = document.querySelectorAll(".toast").length - toastCount;

    // A confirmed control must open the resolved target, never re-resolve mutable display text.
    // Point the confirmed target at a missing path: the click should run and downgrade the control.
    existing.dataset.resolved = ${JSON.stringify(path.join(root, "missing-confirmed-target.docx"))};
    existing.click();
    const openingState = existing.classList.contains("file-chip--opening") && existing.getAttribute("aria-busy") === "true";
    const clickStarted = Date.now();
    while (Date.now() - clickStarted < 10000 && find(names.existingName)?.tagName === "BUTTON") {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const final = {
      existingTagBeforeClick: existing?.tagName,
      existingTip: existing?.getAttribute("data-tip"),
      existingRole: existing?.getAttribute("type"),
      existingBorderWidths: existingVisual.borderWidths,
      existingBorderRadius: existingVisual.borderRadius,
      existingFontFamily: existingVisual.fontFamily,
      existingIconWidth: existingVisual.iconWidth,
      existingIconPadding: existingVisual.iconPadding,
      existingIconBackground: existingVisual.iconBackground,
      contextMenuActs,
      contextMenuLabels,
      copiedPath,
      copyFileToast,
      closesOnOutsideClick,
      closesOnEscape,
      openingState,
      existingTagAfterMissingResolvedClick: find(names.existingName)?.tagName,
      missingTag: missing?.tagName,
      duplicateTag: duplicate?.tagName,
      spacedTag: spaced?.tagName,
      spacedTip: spaced?.getAttribute("data-tip"),
      buttonsAfterClick: host.querySelectorAll("button.file-chip").length,
      inertClickToastDelta,
    };
    host.remove();
    return { initial, final };
  })()`);

  check("candidates are inert before validation", result.initial.existingTag === "CODE", result.initial);
  check("field names are ordinary code", result.initial.fieldTag === "CODE" && !result.initial.fieldCandidate, result.initial);
  check("spaced angle-link starts as an inert candidate", result.initial.spacedTag === "CODE", result.initial);
  check("no file button exists before validation", result.initial.buttons === 0, result.initial);
  check("one exact existing file becomes a button", result.final.existingTagBeforeClick === "BUTTON", result.final);
  check("resolved tooltip points to the real file", result.final.existingTip === path.join(output, existingName) + "\n点击打开，右键查看更多操作", result.final);
  check("confirmed file uses button semantics", result.final.existingRole === "button", result.final);
  check(
    "confirmed file uses a balanced compact frame and non-monospace label",
    result.final.existingBorderWidths.length === 4
      && result.final.existingBorderWidths.every((width) => parseFloat(width) === 1)
      && parseFloat(result.final.existingBorderRadius) >= 6
      && !/mono/i.test(result.final.existingFontFamily),
    result.final
  );
  check(
    "confirmed file gives its icon a tinted tile",
    parseFloat(result.final.existingIconWidth) >= 18
      && parseFloat(result.final.existingIconPadding) >= 2
      && !/^(?:transparent|rgba\(0, 0, 0, 0\))$/.test(result.final.existingIconBackground || ""),
    result.final
  );
  check(
    "confirmed file has the requested context-menu actions",
    result.final.contextMenuActs.join("|") === "open|open-with|reveal|copy-file|copy-path"
      && /^打开\|选择打开方式…\|在(?:资源管理器|访达|文件管理器)中显示\|复制\|复制绝对路径$/.test(result.final.contextMenuLabels.join("|")),
    result.final
  );
  check("copy absolute path writes the resolved target", result.final.copiedPath === path.join(output, existingName), result.final);
  // 剪贴板文件格式与访达复制文件时一致（«class furl»），可直接粘贴
  if (process.platform === "darwin") {
    let pasted = "";
    try {
      pasted = execSync(
        `osascript -e 'try' -e 'set f to the clipboard as «class furl»' -e 'return POSIX path of f' -e 'end try'`,
        { encoding: "utf8" }
      ).trim();
    } catch (error) {
      pasted = String(error && error.message ? error.message : error);
    }
    check(
      "copy writes the file itself to the system clipboard",
      pasted === path.join(output, existingName) && result.final.copyFileToast.includes("已复制文件"),
      { pasted, copyFileToast: result.final.copyFileToast }
    );
  } else {
    check("copy writes the file itself to the system clipboard (skipped off macOS)", true);
  }
  check("context menu closes on outside click and Escape", result.final.closesOnOutsideClick && result.final.closesOnEscape, result.final);
  check("click handler enters an opening state", result.final.openingState, result.final);
  check("click uses the confirmed resolved path", result.final.existingTagAfterMissingResolvedClick === "CODE", result.final);
  check("missing file stays non-clickable", result.final.missingTag === "CODE", result.final);
  check("ambiguous basename stays non-clickable", result.final.duplicateTag === "CODE", result.final);
  check(
    "spaced angle-link becomes a directly openable file button",
    result.final.spacedTag === "BUTTON" && result.final.spacedTip === spacedTarget + "\n点击打开，右键查看更多操作",
    result.final
  );
  check("missing resolved target leaves only the spaced-path button", result.final.buttonsAfterClick === 1, result.final);
  check("clicking fields or missing candidates shows no copy toast", result.final.inertClickToastDelta === 0, result.final);

  console.log(failures ? `\n${failures} checks failed` : "\nAll checks passed");
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 2;
  })
  .finally(() => {
    if (ws) ws.close();
    fs.rmSync(root, { recursive: true, force: true });
  });
