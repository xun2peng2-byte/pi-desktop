// SSH connection manager and chat reference E2E. Always use an isolated instance:
//   node tools/start.js --remote-debugging-port=9788 --user-data-dir=C:/tmp/ssh-manager-e2e/udd
"use strict";

const { createCdpClient } = require("./cdp-client");

const fs = require("node:fs");
const path = require("node:path");

const PORT = Number(process.env.CDP_PORT || 9788);
const ROOT = process.env.PI_TEST_ROOT ? path.join(process.env.PI_TEST_ROOT, "ssh-manager-e2e") : process.env.SSH_E2E_DIR || "C:/tmp/ssh-manager-e2e";
const NAME = "e2e-ssh-reference";
const KEY_NAME = "e2e-ssh-key";
const PASSWORD = "e2e-password-must-stay-encrypted";
const KEY_PASSPHRASE = "e2e-key-passphrase-must-stay-encrypted";
const KEY_FILE = path.join(ROOT, "id_ed25519");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let socket;
let send;
let evaluate;
let connectionId = null;
let keyConnectionId = null;
let failures = 0;
const exceptions = [];

function check(name, condition, detail) {
  if (condition) console.log(`  ok - ${name}`);
  else {
    failures += 1;
    console.log(`  FAIL - ${name}${detail ? `: ${JSON.stringify(detail).slice(0, 600)}` : ""}`);
  }
}

async function waitFor(expression, timeoutMs = 30000, label = expression) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await evaluate(expression)) return;
    await sleep(120);
  }
  throw new Error(`waitFor timeout: ${label}`);
}

async function main() {
  fs.mkdirSync(ROOT, { recursive: true });
  fs.writeFileSync(KEY_FILE, "-----BEGIN OPENSSH PRIVATE KEY-----\nfixture-private-key-material-for-ui-check\n-----END OPENSSH PRIVATE KEY-----\n");
  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json`)).json();
  const target = targets.find((item) => item.type === "page" && item.url.includes("index.html"));
  if (!target) throw new Error("index.html target not found");

  socket = new WebSocket(target.webSocketDebuggerUrl);

  ({ send, evaluate } = createCdpClient(socket));
  await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
  socket.onmessage = (event) => {
    const message = JSON.parse(event.data);
    if (message.method === "Runtime.exceptionThrown") {
      const detail = message.params && message.params.exceptionDetails;
      exceptions.push(detail && (detail.exception && detail.exception.description || detail.text));
    }
  };

  await send("Runtime.enable");
  await send("Page.enable");
  await waitFor(
    `document.getElementById("boot-screen").classList.contains("hidden")`,
    60000,
    "application boot",
  );

  await evaluate(`(async () => {
    const listed = await window.piDesktop.sshList();
    for (const connection of listed.connections || []) {
      if (connection.name.startsWith("e2e-ssh")) await window.piDesktop.sshDelete(connection.id);
    }
  })()`);

  console.log("== manager and encrypted save ==");
  await evaluate(`document.getElementById("btn-ssh").click()`);
  await waitFor(`!document.getElementById("ssh-overlay").classList.contains("hidden") && !!document.querySelector("[data-ssh-add]")`, 10000, "SSH manager");
  const runtime = await evaluate(`({
    text: document.querySelector(".ssh-runtime")?.textContent,
    ready: document.querySelector(".ssh-runtime")?.classList.contains("ready"),
    path: document.querySelector(".ssh-runtime-path")?.getAttribute("data-tip")
  })`);
  check("bundled sshpass runtime is ready", runtime.ready && /sshpass\.exe$/i.test(runtime.path || ""), runtime);

  console.log("== local OpenSSH discovery entry ==");
  check("manager exposes one-click local SSH import", await evaluate(`!!document.querySelector("[data-ssh-import]")`));
  await evaluate(`document.querySelector("[data-ssh-import]").click()`);
  await waitFor(`!!document.querySelector("[data-ssh-choose-directory]")`, 10000, "local SSH discovery");
  const discoveryUi = await evaluate(`({
    heading: document.querySelector("#ssh-modal h3")?.textContent,
    hasFolderChoice: !!document.querySelector("[data-ssh-choose-directory]"),
    sourceVisible: !!document.querySelector(".ssh-import-source")
  })`);
  check("discovery always keeps a folder chooser for non-default locations", discoveryUi.heading === "导入本机 SSH" && discoveryUi.hasFolderChoice && discoveryUi.sourceVisible, discoveryUi);
  await evaluate(`document.querySelector("[data-ssh-back]").click()`);
  await waitFor(`!!document.querySelector("[data-ssh-add]")`, 5000, "SSH manager after discovery");

  await evaluate(`document.querySelector("[data-ssh-add]").click()`);
  await waitFor(`!!document.getElementById("ssh-password")`, 5000, "SSH form");
  const formLayout = await evaluate(`(() => {
    const modal = document.getElementById("ssh-modal");
    const values = ${JSON.stringify({ name: NAME, host: "127.0.0.1", port: "65022", username: "tester", password: PASSWORD })};
    for (const [key, value] of Object.entries(values)) {
      const input = modal.querySelector("#ssh-" + key);
      input.value = value;
      input.dispatchEvent(new Event("input", { bubbles: true }));
    }
    return {
      passwordType: modal.querySelector("#ssh-password").type,
      autocomplete: modal.querySelector("#ssh-password").autocomplete,
      passwordSelected: modal.querySelector('[data-ssh-auth="password"]').getAttribute("aria-pressed"),
      hasKeyMode: !!modal.querySelector('[data-ssh-auth="key"]')
    };
  })()`);
  check("password field uses a masked credential control", formLayout.passwordType === "password" && formLayout.autocomplete === "new-password", formLayout);
  check("connection form provides password and private-key authentication", formLayout.passwordSelected === "true" && formLayout.hasKeyMode, formLayout);
  await evaluate(`document.querySelector("[data-ssh-back]").click()`);
  await waitFor(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "SSH 草稿提醒");
  check("返回前提示未保存 SSH 设置", await evaluate(`document.getElementById("app-modal").textContent.includes("未保存")`));
  await evaluate(`document.querySelector("#app-modal .modal-buttons .btn").click()`);
  check("取消离开保留草稿", await evaluate(`document.getElementById("ssh-host")?.value === "127.0.0.1"`));
  await evaluate(`document.querySelector("[data-ssh-save]").click()`);
  await waitFor(`state.sshConnections.some((connection) => connection.name === ${JSON.stringify(NAME)}) && !!document.querySelector("[data-ssh-id]")`, 10000, "saved SSH row");
  const saved = await evaluate(`(() => {
    const connection = state.sshConnections.find((item) => item.name === ${JSON.stringify(NAME)});
    const row = document.querySelector('[data-ssh-id="' + connection.id + '"]');
    return {
      id: connection.id,
      hasPassword: connection.hasPassword,
      passwordFieldInList: !!row.querySelector('input[type="password"]'),
      passwordVisible: row.textContent.includes(${JSON.stringify(PASSWORD)}),
      endpoint: row.querySelector(".ssh-row-endpoint")?.textContent
    };
  })()`);
  connectionId = saved.id;
  check("saved row contains endpoint metadata but no password", saved.hasPassword && !saved.passwordFieldInList && !saved.passwordVisible && saved.endpoint.includes("tester@127.0.0.1:65022"), saved);

  const storeFile = path.join(process.env.PI_TEST_ROOT ? path.join(process.env.PI_TEST_ROOT, "user-data") : path.join(ROOT, "udd"), "ssh", "connections.json");
  await waitFor(`true`, 100);
  const rawBefore = fs.existsSync(storeFile) ? fs.readFileSync(storeFile, "utf8") : "";
  check("credential store contains ciphertext and no plaintext password", rawBefore.includes("passwordEncrypted") && !rawBefore.includes(PASSWORD), rawBefore.slice(0, 300));
  const cipherBefore = rawBefore ? JSON.parse(rawBefore).connections.find((item) => item.id === connectionId)?.passwordEncrypted : null;

  console.log("== password-preserving edit and live snapshot ==");
  await evaluate(`document.querySelector('[data-ssh-id="${connectionId}"] [data-ssh-edit]').click()`);
  const editPassword = await evaluate(`({ value: document.getElementById("ssh-password").value, placeholder: document.getElementById("ssh-password").placeholder })`);
  check("edit form never reads the saved password back", editPassword.value === "" && editPassword.placeholder.length > 0, editPassword);
  await evaluate(`document.getElementById("ssh-host").value = "localhost"; document.querySelector("[data-ssh-save]").click()`);
  await waitFor(`state.sshConnections.some((connection) => connection.id === ${JSON.stringify(connectionId)} && connection.host === "localhost")`, 10000, "edited snapshot");
  const rawAfter = fs.readFileSync(storeFile, "utf8");
  const cipherAfter = JSON.parse(rawAfter).connections.find((item) => item.id === connectionId)?.passwordEncrypted;
  check("metadata edit preserves the same encrypted password", !!cipherBefore && cipherBefore === cipherAfter && !rawAfter.includes(PASSWORD));

  const renamed = await evaluate(`window.piDesktop.sshSave({ name: "e2e-ssh-live", host: "localhost", port: 65022, username: "tester" }, ${JSON.stringify(connectionId)})`);
  await waitFor(`state.sshConnections.some((connection) => connection.name === "e2e-ssh-live")`, 5000, "ssh:changed renderer event");
  check("IPC change event updates renderer state immediately", renamed.ok === true);

  console.log("== private-key form and encrypted passphrase ==");
  await evaluate(`document.querySelector("[data-ssh-add]").click()`);
  await evaluate(`document.querySelector('[data-ssh-auth="key"]').click()`);
  const keyForm = await evaluate(`(() => {
    const modal = document.getElementById("ssh-modal");
    const values = ${JSON.stringify({ name: KEY_NAME, host: "key.example.test", port: "22", username: "deploy" })};
    for (const [key, value] of Object.entries(values)) modal.querySelector("#ssh-" + key).value = value;
    modal.querySelector("#ssh-key-path").value = ${JSON.stringify(KEY_FILE)};
    modal.querySelector("#ssh-passphrase").value = ${JSON.stringify(KEY_PASSPHRASE)};
    return {
      keySelected: modal.querySelector('[data-ssh-auth="key"]').getAttribute("aria-pressed"),
      keyFieldsVisible: !modal.querySelector('[data-ssh-auth-fields="key"]').hidden,
      passwordFieldsHidden: modal.querySelector('[data-ssh-auth-fields="password"]').hidden,
      passphraseType: modal.querySelector("#ssh-passphrase").type
    };
  })()`);
  check("private-key mode switches fields without exposing the passphrase", keyForm.keySelected === "true" && keyForm.keyFieldsVisible && keyForm.passwordFieldsHidden && keyForm.passphraseType === "password", keyForm);
  await evaluate(`document.querySelector("[data-ssh-save]").click()`);
  await waitFor(`state.sshConnections.some((connection) => connection.name === ${JSON.stringify(KEY_NAME)})`, 10000, "saved key connection");
  const keySaved = await evaluate(`(() => {
    const connection = state.sshConnections.find((item) => item.name === ${JSON.stringify(KEY_NAME)});
    const row = document.querySelector('[data-ssh-id="' + connection.id + '"]');
    return { id: connection.id, authType: connection.authType, hasPassphrase: connection.hasPassphrase, path: connection.keyPath, passphraseVisible: row.textContent.includes(${JSON.stringify(KEY_PASSPHRASE)}) };
  })()`);
  keyConnectionId = keySaved.id;
  const rawWithKey = fs.readFileSync(storeFile, "utf8");
  check("key connection stores only its path and encrypted passphrase", keySaved.authType === "key" && keySaved.hasPassphrase && keySaved.path === KEY_FILE && !keySaved.passphraseVisible && rawWithKey.includes("passphraseEncrypted") && !rawWithKey.includes(KEY_PASSPHRASE), keySaved);
  await evaluate(`window.piDesktop.sshDelete(${JSON.stringify(keyConnectionId)})`);
  await waitFor(`!state.sshConnections.some((connection) => connection.id === ${JSON.stringify(keyConnectionId)})`, 5000, "key connection cleanup");
  keyConnectionId = null;

  console.log("== conversation references ==");
  await evaluate(`document.querySelector('[data-ssh-id="${connectionId}"] [data-ssh-reference]').click()`);
  const managerReference = await evaluate(`({ value: document.getElementById("input").value, closed: document.getElementById("ssh-overlay").classList.contains("hidden") })`);
  check("manager reference inserts @ssh token and closes modal", managerReference.closed && managerReference.value.includes("@ssh[e2e-ssh-live]"), managerReference);

  // 引用按钮首次点击还会懒加载样式；先预热一次，再检验已加载面板的即时快照。
  await evaluate(`document.getElementById("btn-ssh-ref").click()`);
  await waitFor(`!!document.querySelector("#ssh-ref-popover .db-ref-search")`, 5000, "SSH 引用面板懒加载");
  await evaluate(`document.getElementById("btn-ssh-ref").click()`);
  const immediatePicker = await evaluate(`(() => {
    document.getElementById("input").value = "";
    document.getElementById("btn-ssh-ref").click();
    const visible = !!document.querySelector('[data-ssh-ref-id="${connectionId}"]');
    const search = document.querySelector("#ssh-ref-popover .db-ref-search");
    search.value = "no-such-ssh-connection";
    search.dispatchEvent(new Event("input", { bubbles: true }));
    return visible;
  })()`);
  check("SSH 引用预览立即显示缓存，不等待 IPC", immediatePicker);
  await sleep(250);
  check("异步刷新不重置搜索", await evaluate(`document.querySelector("#ssh-ref-popover .db-ref-search").value === "no-such-ssh-connection" && !document.querySelector('[data-ssh-ref-id="${connectionId}"]')`));
  await evaluate(`(() => { const search = document.querySelector("#ssh-ref-popover .db-ref-search"); search.value = ""; search.dispatchEvent(new Event("input", { bubbles: true })); })()`);
  await waitFor(`!!document.querySelector('[data-ssh-ref-id="${connectionId}"]')`, 10000, "composer SSH picker");
  const picker = await evaluate(`(() => {
    const popover = document.getElementById("ssh-ref-popover");
    const box = popover.getBoundingClientRect();
    return {
      text: popover.textContent,
      passwordVisible: popover.textContent.includes(${JSON.stringify(PASSWORD)}),
      inViewport: box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight
    };
  })()`);
  check("composer picker shows the connection without credentials", picker.text.includes("e2e-ssh-live") && !picker.passwordVisible, picker);
  check("composer picker stays inside the viewport", picker.inViewport, picker);
  await evaluate(`document.querySelector('[data-ssh-ref-id="${connectionId}"]').click()`);
  check("composer picker inserts the stable reference syntax", await evaluate(`document.getElementById("input").value.trim() === "@ssh[e2e-ssh-live]"`));

  console.log("== unsaved settings drafts ==");
  await evaluate(`window.openProviderManager()`);
  await waitFor(`!!document.querySelector("#pv-add")`, 10000, "供应商列表");
  await evaluate(`document.querySelector("#pv-add").click(); const field = document.getElementById("pv-id"); field.value = "unsaved"; field.dispatchEvent(new Event("input", { bubbles: true })); document.querySelector("#pv-back").click()`);
  await waitFor(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "供应商草稿提醒");
  check("返回前提示未保存供应商设置", await evaluate(`document.getElementById("app-modal").textContent.includes("未保存")`));
  await evaluate(`document.querySelector("#app-modal .modal-buttons .btn").click()`);
  check("取消离开保留供应商草稿", await evaluate(`document.getElementById("pv-id")?.value === "unsaved"`));
  await evaluate(`document.querySelector("#pv-back").click()`);
  await waitFor(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "放弃供应商草稿");
  await evaluate(`document.querySelector("#app-modal .modal-buttons .btn-stop").click()`);
  await waitFor(`!!document.querySelector("#pv-add")`, 5000, "返回供应商列表");
  await evaluate(`document.getElementById("providers-overlay").click()`);
  await waitFor(`document.getElementById("providers-overlay").classList.contains("hidden")`, 5000, "关闭供应商设置");

  await evaluate(`document.getElementById("btn-general-settings").click()`);
  try { await waitFor(`!!document.getElementById("general-directory")`, 10000, "常规设置表单"); }
  catch (error) {
    console.error("常规设置状态:", await evaluate(`(async () => { try { const response = await window.piDesktop.getGeneralSettings(); return { ok: response?.ok, error: response?.error, keys: Object.keys(response || {}) }; } catch (failure) { return { error: String(failure) }; } })()`));
    throw error;
  }
  await evaluate(`document.getElementById("general-directory").value += "-unsaved"; document.getElementById("general-close").click()`);
  await waitFor(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "常规设置草稿提醒");
  check("关闭前提示未保存常规设置", await evaluate(`document.getElementById("app-modal").textContent.includes("未保存")`));
  await evaluate(`document.querySelector("#app-modal .modal-buttons .btn").click()`);
  check("取消离开保留常规设置草稿", await evaluate(`!document.getElementById("general-settings-overlay").classList.contains("hidden") && document.getElementById("general-directory").value.endsWith("-unsaved")`));
  await evaluate(`document.getElementById("general-close").click()`);
  await waitFor(`!document.getElementById("app-modal-overlay").classList.contains("hidden")`, 5000, "放弃常规设置草稿");
  await evaluate(`document.querySelector("#app-modal .modal-buttons .btn-stop").click()`);
  await waitFor(`document.getElementById("general-settings-overlay").classList.contains("hidden")`, 5000, "关闭常规设置");

  console.log("== compact viewport ==");
  await evaluate(`document.getElementById("btn-ssh").click()`);
  await waitFor(`!!document.querySelector('[data-ssh-id="${connectionId}"]')`, 5000, "manager reopened");
  await send("Emulation.setDeviceMetricsOverride", { width: 620, height: 620, deviceScaleFactor: 1, mobile: false });
  await sleep(150);
  const bounds = await evaluate(`(() => {
    const modal = document.getElementById("ssh-modal").getBoundingClientRect();
    const row = document.querySelector('[data-ssh-id="${connectionId}"]').getBoundingClientRect();
    return { modalLeft: modal.left, modalRight: modal.right, rowLeft: row.left, rowRight: row.right, width: innerWidth, height: innerHeight };
  })()`);
  check("manager and action row fit a compact desktop viewport", bounds.modalLeft >= 0 && bounds.modalRight <= bounds.width && bounds.rowLeft >= 0 && bounds.rowRight <= bounds.width, bounds);
  await send("Emulation.clearDeviceMetricsOverride");

  check("renderer raised no uncaught exception", exceptions.length === 0, exceptions);
  console.log(failures ? `\n${failures} SSH checks failed` : "\nSSH MANAGER PASS");
  process.exitCode = failures ? 1 : 0;
}

main()
  .catch((error) => {
    console.error("TEST ERROR:", error.stack || error);
    process.exitCode = 2;
  })
  .finally(async () => {
    if (connectionId && socket && socket.readyState === WebSocket.OPEN) {
      try { await evaluate(`window.piDesktop.sshDelete(${JSON.stringify(connectionId)})`); } catch { /* cleanup only */ }
    }
    if (keyConnectionId && socket && socket.readyState === WebSocket.OPEN) {
      try { await evaluate(`window.piDesktop.sshDelete(${JSON.stringify(keyConnectionId)})`); } catch { /* cleanup only */ }
    }
    if (socket) socket.close();
  });
