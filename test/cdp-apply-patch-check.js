// apply_patch tool-card rendering regression check.
// Run against an isolated app instance on port 9666.
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PORT = Number(process.env.CDP_PORT || 9666);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let send;
let evaluate;
let failures = 0;

function check(label, condition, details) {
  if (condition) {
    console.log(`  OK ${label}`);
    return;
  }
  failures++;
  console.error(`  FAIL ${label}${details ? `: ${JSON.stringify(details)}` : ""}`);
}

async function waitFor(expression, timeoutMs, label) {
  const startedAt = Date.now();
  while (Date.now() - startedAt < timeoutMs) {
    try {
      if (await evaluate(expression)) return;
    } catch {
      // The renderer may still be navigating during startup.
    }
    await sleep(200);
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function connect() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const targets = await response.json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("Electron renderer target not found");
  socket = new WebSocket(target.webSocketDebuggerUrl);
  ({ send, evaluate } = createCdpClient(socket));
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  await send("Page.enable");
}

const cardState = `(() => {
  const card = document.querySelector('[data-tool-call-id="apply_patch_e2e"]');
  const header = card && card.querySelector('.tool-inline-header');
  const body = card && card.querySelector('.tool-body');
  const badge = card && card.querySelector('.diff-badge');
  return {
    found: !!card,
    classes: card ? card.className : '',
    name: card ? (card.querySelector('.tool-name') || {}).textContent || '' : '',
    keyArg: card ? (card.querySelector('.tool-preview') || {}).textContent || '' : '',
    badge: badge ? badge.textContent : '',
    expanded: header ? header.getAttribute('aria-expanded') : '',
    bodyHidden: body ? body.hidden : true,
    bodyText: body ? body.textContent : '',
    hasArgsJson: !!(card && card.querySelector('.tool-args')),
    fits: !!header && header.scrollWidth <= header.clientWidth + 1,
  };
})()`;

async function capture(name) {
  const result = await send("Page.captureScreenshot", { format: "png", fromSurface: true });
  const file = path.join(os.tmpdir(), name);
  fs.writeFileSync(file, Buffer.from(result.data, "base64"));
  console.log(`  screenshot ${file}`);
}

async function main() {
  await connect();
  await send("Page.reload");
  await waitFor(
    `document.getElementById("boot-screen") && document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "app startup",
  );
  await send("Emulation.setDeviceMetricsOverride", {
    width: 560,
    height: 720,
    deviceScaleFactor: 1,
    mobile: false,
  });

  const patchText = [
    "*** Begin Patch",
    "*** Add File: src/new-module.js",
    "+const value = 1;",
    "+module.exports = value;",
    "*** Update File: src/existing-module.js",
    "*** Move to: src/moved-module.js",
    "@@",
    "-const oldValue = 0;",
    "+const oldValue = 1;",
    "*** End Patch",
  ].join("\n");
  await evaluate(`(() => {
    clearChat();
    const patch = ${JSON.stringify(patchText)};
    handleEvent({
      type: "tool_execution_start",
      toolCallId: "apply_patch_e2e",
      toolName: "apply_patch",
      args: { patch },
    });
    const group = [...document.querySelectorAll(".activity-group")].at(-1);
    if (group && !group.classList.contains("expanded")) group.querySelector(".activity-header").click();
  })()`);
  await waitFor(`document.querySelector('[data-tool-call-id="apply_patch_e2e"]')`, 5000, "apply_patch card");

  const collapsed = await evaluate(cardState);
  check("uses the edit-style tool card", collapsed.classes.includes("tool-card-edit"), collapsed);
  check("shows the localized tool name", collapsed.name === "应用补丁", collapsed);
  check("summarizes all affected files", collapsed.keyArg === "src/new-module.js 等 3 个文件", collapsed);
  check("counts patch additions and deletions", collapsed.badge.includes("+3") && collapsed.badge.includes("−1"), collapsed);
  check("starts with detail content collapsed", collapsed.expanded === "false" && collapsed.bodyHidden, collapsed);
  check("narrow header content stays inside the card", collapsed.fits, collapsed);

  await evaluate(`document.querySelector('[data-tool-call-id="apply_patch_e2e"] .tool-inline-header').click()`);
  const expanded = await evaluate(cardState);
  check("expands to the patch diff", expanded.expanded === "true" && !expanded.bodyHidden, expanded);
  check(
    "expanded diff includes both file operations",
    expanded.bodyText.includes("src/new-module.js") && expanded.bodyText.includes("src/existing-module.js") && expanded.bodyText.includes("src/moved-module.js") && expanded.bodyText.includes("const oldValue = 0;"),
    expanded,
  );
  check("does not duplicate the patch as JSON arguments", !expanded.hasArgsJson, expanded);

  await evaluate(`handleEvent({
    type: "tool_execution_end",
    toolCallId: "apply_patch_e2e",
    toolName: "apply_patch",
    isError: false,
    result: {
      content: [{ type: "text", text: "Done!\\nA src/new-module.js\\nM src/existing-module.js" }],
      details: {
        changes: [
          { type: "add", path: "src/new-module.js" },
          { type: "delete", path: "src/existing-module.js" },
          { type: "add", path: "src/moved-module.js" },
        ],
        stats: { elapsedMs: 2.4, bytesRead: 20, bytesWritten: 54, fuzzyMatches: 0 },
      },
    },
  })`);
  const completed = await evaluate(cardState);
  check("completion retains the expanded patch", completed.classes.includes("st-done") && completed.bodyText.includes("module.exports"), completed);
  check("completion still avoids raw JSON arguments", !completed.hasArgsJson, completed);

  const failed = await evaluate(`(() => {
    const patch = [
      "*** Begin Patch",
      "*** Begin Patch",
      "*** Update File: src/existing-module.js",
      "@@",
      "-const oldValue = 0;",
      "+const oldValue = 1;",
      "*** End Patch",
    ].join("\\n");
    handleEvent({
      type: "tool_execution_start",
      toolCallId: "apply_patch_error_e2e",
      toolName: "apply_patch",
      args: { patch },
    });
    handleEvent({
      type: "tool_execution_end",
      toolCallId: "apply_patch_error_e2e",
      toolName: "apply_patch",
      isError: true,
      result: { content: [{ type: "text", text: "The first line must be '*** Begin Patch'" }] },
    });
    const card = document.querySelector('[data-tool-call-id="apply_patch_error_e2e"]');
    card.querySelector(".tool-inline-header").click();
    return {
      classes: card.className,
      badge: card.querySelector(".diff-badge"),
      body: card.querySelector(".tool-body").textContent,
      hasDiff: !!card.querySelector(".diff"),
    };
  })()`);
  check("failed patch keeps the error state", failed.classes.includes("st-error"), failed);
  check("failed patch does not show proposed diff stats", !failed.badge, failed);
  check("failed patch explains that no files were applied", failed.body.includes("补丁未应用") && failed.body.includes("The first line"), failed);
  check("failed patch does not render the proposal as an applied diff", !failed.hasDiff, failed);

  await capture("pi-desktop-apply-patch-check.png");
  if (failures) throw new Error(`${failures} apply_patch rendering checks failed`);
  console.log("[apply-patch] PASS");
}

main().catch((error) => {
  console.error("[apply-patch] failed:", error.message);
  process.exitCode = 1;
}).finally(() => {
  if (socket) socket.close();
});
