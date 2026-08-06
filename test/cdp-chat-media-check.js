// Chat viewport and image-preview regression check.
// Prerequisite: isolated app instance on port 9555, never the user's running instance:
//   node tools/start.js --remote-debugging-port=9555 --user-data-dir=C:/tmp/chat-media-e2e
"use strict";

const PORT = process.env.CDP_PORT || 9555;
const IMAGE_DATA_URL = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFElEQVR42mNkYGD4z8DAwMDEAAUADikBA0Yw9pAAAAAASUVORK5CYII=";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let messageId = 0;
const pending = new Map();
let failures = 0;

function check(name, condition, detail) {
  if (condition) console.log(`  PASS ${name}`);
  else {
    failures++;
    console.log(`  FAIL ${name}${detail ? `: ${JSON.stringify(detail)}` : ""}`);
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
  if (response.exceptionDetails) throw new Error(JSON.stringify(response.exceptionDetails).slice(0, 1200));
  return response.result ? response.result.value : undefined;
}

async function main() {
  const response = await fetch(`http://127.0.0.1:${PORT}/json`);
  const target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });
  ws.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const item = pending.get(message.id);
    pending.delete(message.id);
    message.error ? item.reject(new Error(message.error.message)) : item.resolve(message.result);
  };
  await send("Runtime.enable");

  for (let i = 0; i < 80; i++) {
    if (await evaluate('!!window.piDesktop && document.getElementById("boot-screen").classList.contains("hidden")')) break;
    await sleep(250);
  }

  const result = await evaluate(`(async () => {
    const imageDataUrl = ${JSON.stringify(IMAGE_DATA_URL)};
    const chat = document.getElementById("chat");
    const scrollButton = document.getElementById("chat-scroll-bottom");
    const filler = document.createElement("div");
    filler.style.height = "2400px";
    filler.style.flex = "none";
    chat.replaceChildren(filler);
    chat.scrollTop = 0;
    chat.dispatchEvent(new Event("scroll"));
    const scrollButtonVisible = !scrollButton.classList.contains("hidden");
    scrollButton.click();
    const scrollStarted = Date.now();
    while (Date.now() - scrollStarted < 2500 && chat.scrollHeight - chat.scrollTop - chat.clientHeight > 2) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const scrollDistance = chat.scrollHeight - chat.scrollTop - chat.clientHeight;
    const scrollButtonHiddenAtBottom = scrollButton.classList.contains("hidden");

    state.pendingAttachments = [];
    await addImageAttachment(imageDataUrl, "preview.png");
    const attachmentTrigger = document.querySelector("#attach-tray [data-image-preview]");
    attachmentTrigger.click();
    const overlay = document.getElementById("image-preview-overlay");
    const preview = document.getElementById("image-preview-image");
    const attachmentPreviewOpened = !overlay.classList.contains("hidden") && preview.src === imageDataUrl;
    preview.click();
    const actualSizeToggled = overlay.classList.contains("is-actual-size");
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    const escapeClosedPreview = overlay.classList.contains("hidden");

    const rawData = imageDataUrl.slice(imageDataUrl.indexOf(",") + 1);
    const message = buildBlockEl({ kind: "user", text: "", images: [{ mimeType: "image/png", data: rawData }] });
    chat.replaceChildren(message);
    const messageTrigger = message.querySelector("[data-image-preview]");
    messageTrigger.click();
    const messagePreviewOpened = !overlay.classList.contains("hidden") && preview.src === imageDataUrl;
    document.getElementById("image-preview-close").click();
    const closeRestoredFocus = document.activeElement === messageTrigger;

    state.pendingAttachments = [];
    renderAttachTray();
    renderEmptyState();
    return {
      scrollButtonVisible,
      scrollDistance,
      scrollButtonHiddenAtBottom,
      attachmentPreviewOpened,
      actualSizeToggled,
      escapeClosedPreview,
      messagePreviewOpened,
      messageTriggerTag: messageTrigger && messageTrigger.tagName,
      closeRestoredFocus,
    };
  })()`);

  check("scroll-to-bottom button appears away from the latest message", result.scrollButtonVisible, result);
  check("one click reaches the bottom", result.scrollDistance <= 2, result);
  check("scroll-to-bottom button hides at the bottom", result.scrollButtonHiddenAtBottom, result);
  check("composer image opens the preview", result.attachmentPreviewOpened, result);
  check("preview image toggles actual size", result.actualSizeToggled, result);
  check("Escape closes the preview", result.escapeClosedPreview, result);
  check("message image opens the same preview", result.messagePreviewOpened, result);
  check("message image uses a keyboard-focusable button", result.messageTriggerTag === "BUTTON", result);
  check("closing the preview restores focus", result.closeRestoredFocus, result);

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
  });
