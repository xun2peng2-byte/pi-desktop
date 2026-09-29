"use strict";

// 手机页真功能冒烟：整个 app.js 在 vm 中运行，桩 DOM + 真 WebCrypto，与桌面端同源加解密。
// 覆盖新的多会话链路：握手 → 会话清单 → 打开会话订阅 → 流式增量 → 乐观发送 → 撤销。
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");
const { webcrypto } = require("node:crypto");
const { createPairingSecret, decryptPayload, encryptPayload, importPairingKey } = require("../src/main/remote-crypto");

const remoteRoot = path.join(__dirname, "..", "deploy", "pi-desktop-site", "site", "remote");
const APP = fs.readFileSync(path.join(remoteRoot, "app.js"), "utf8");
const STORE = fs.readFileSync(path.join(remoteRoot, "remote-store.js"), "utf8");
const ICONS = fs.readFileSync(path.join(remoteRoot, "tool-icons.js"), "utf8");

function makeEl(tag, doc) {
  const el = {
    tag, children: [], parent: null, hidden: false, textContent: "", innerHTML: "", className: "",
    value: "", disabled: false, rows: 0, type: "", href: "", src: "", alt: "", width: 0, height: 0,
    title: "", dataset: {}, style: {}, offsetWidth: 0, attributes: {},
    scrollHeight: 1000, scrollTop: 1000, clientHeight: 500, elements: [], handlers: {},
    // 真实 DOM 里插入一个已在别处的节点是「移动」，桩也必须如此，
    // 否则清单的增量复用在测试里会不停累积重复节点。
    adopt(node) {
      if (node.parent) node.parent.children = node.parent.children.filter((child) => child !== node);
      node.parent = this;
      return node;
    },
    append(...nodes) {
      for (const node of nodes.flat()) {
        if (!node) continue;
        this.children.push(this.adopt(node));
      }
      return this;
    },
    appendChild(node) {
      this.append(node);
      return node;
    },
    prepend(node) {
      this.children.unshift(this.adopt(node));
      return node;
    },
    insertBefore(node, ref) {
      const index = ref ? this.children.indexOf(ref) : -1;
      this.adopt(node);
      if (index < 0) this.children.push(node);
      else this.children.splice(index, 0, node);
      return node;
    },
    get firstChild() {
      return this.children[0] || null;
    },
    get nextSibling() {
      if (!this.parent) return null;
      const index = this.parent.children.indexOf(this);
      return index < 0 ? null : this.parent.children[index + 1] || null;
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    replaceWith(node) {
      const host = this.parent;
      if (!host) return;
      host.adopt(node);
      const index = host.children.indexOf(this);
      if (index >= 0) host.children[index] = node;
      this.parent = null;
    },
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
    },
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(this.attributes, name) ? this.attributes[name] : null;
    },
    removeAttribute(name) {
      delete this.attributes[name];
    },
    addEventListener(type, handler) {
      this.handlers[type] = this.handlers[type] || [];
      this.handlers[type].push(handler);
    },
    click() {
      for (const handler of this.handlers.click || []) handler();
    },
    querySelector(selector) {
      if (selector === "summary") return doc.summaryEl;
      if (selector === "p") return makeEl("p", doc);
      if (selector === '[type="button"]') return makeEl("button", doc);
      if (selector === "textarea" || selector === "input") return makeEl(selector, doc);
      return null;
    },
    querySelectorAll() {
      return [];
    },
    classes: new Set(),
    classList: {
      add(...names) {
        for (const name of names) el.classes.add(name);
      },
      remove(...names) {
        for (const name of names) el.classes.delete(name);
      },
      contains(name) {
        return el.classes.has(name);
      },
      toggle(name, force) {
        const next = force === undefined ? !el.classes.has(name) : !!force;
        if (next) el.classes.add(name);
        else el.classes.delete(name);
        return next;
      },
    },
    focus() {},
  };
  return el;
}

class FakeSocket {
  static OPEN = 1;
  constructor(url) {
    this.url = url;
    this.readyState = 0;
    this.handlers = {};
    this.sent = [];
    FakeSocket.last = this;
  }

  addEventListener(type, handler) {
    this.handlers[type] = this.handlers[type] || [];
    this.handlers[type].push(handler);
  }

  emit(type, value) {
    for (const handler of this.handlers[type] || []) handler(value);
  }

  send(value) {
    this.sent.push(JSON.parse(value));
  }

  close() {
    this.readyState = 3;
    this.emit("close");
  }
}

const IDS = [
  "connection-state", "back-to-list", "pair-required", "session-list", "list-body", "list-empty",
  "list-foot", "remote-workspace", "project-label", "session-title", "remote-notice", "conversation",
  "interaction", "interaction-scrim", "prompt-form", "prompt", "abort", "refresh-session",
  "new-session", "theme-toggle", "project-filter", "project-filter-label", "session-picker",
  "picker", "picker-scrim", "file-preview", "file-preview-scrim",
];

async function boot(pairing) {
  const registry = new Map(IDS.map((id) => [id, null]));
  const doc = {
    summaryEl: null,
    hidden: false,
    body: null,
    visibilityState: "visible",
    getElementById: (id) => registry.get(id),
    createElement: (tag) => makeEl(tag, doc),
    addEventListener: () => {},
  };
  doc.summaryEl = makeEl("summary", doc);
  doc.documentElement = makeEl("html", doc);
  doc.body = makeEl("body", doc);
  doc.head = makeEl("head", doc);
  for (const id of IDS) registry.set(id, makeEl(id, doc));
  const storage = new Map();
  const windowListeners = new Map();
  // 桩 history：back() 像真实浏览器那样触发 popstate，返回手势才测得到。
  const history = {
    state: null,
    pushState(next) {
      this.state = next;
    },
    back() {
      this.state = null;
      for (const handler of windowListeners.get("popstate") || []) handler({ state: null });
    },
  };
  const token = Buffer.from(JSON.stringify(pairing)).toString("base64url");
  const context = {
    document: doc,
    window: {},
    isSecureContext: true,
    location: { hash: `#pair=${encodeURIComponent(token)}`, href: "https://example.com/remote/" },
    navigator: { userAgent: "node-smoke" },
    localStorage: {
      getItem: (key) => (storage.has(key) ? storage.get(key) : null),
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
      key: (index) => [...storage.keys()][index] || null,
      get length() {
        return storage.size;
      },
    },
    crypto: webcrypto,
    WebSocket: FakeSocket,
    requestAnimationFrame: (fn) => fn(),
    addEventListener: (type, handler) => {
      const list = windowListeners.get(type) || [];
      list.push(handler);
      windowListeners.set(type, list);
    },
    history,
    setTimeout, clearTimeout, URL, URLSearchParams, TextEncoder, TextDecoder, atob, btoa,
  };
  context.window = context;
  vm.createContext(context);
  // 没有 indexedDB 时存储层降级为空缓存，页面仍然可用。
  vm.runInContext(STORE, context, { filename: "remote-store.js" });
  // 真机上由 ensureRenderers() 懒加载，这里直接注入，让工具行拿到中文动作名与图标。
  vm.runInContext(ICONS, context, { filename: "tool-icons.js" });
  vm.runInContext(APP, context, { filename: "app.js" });
  for (let index = 0; index < 40 && !FakeSocket.last; index += 1) await new Promise((resolve) => setImmediate(resolve));
  const socket = FakeSocket.last;
  FakeSocket.last = undefined;
  if (!socket) throw new Error("手机页未能建立连接");
  socket.readyState = 1;
  socket.emit("open");
  const settle = (t) => t.after(() => {
    vm.runInContext("if(state.reconnectTimer) clearTimeout(state.reconnectTimer); if(state.indexTimer) clearTimeout(state.indexTimer); if(state.probeTimer) clearTimeout(state.probeTimer);", context);
  });
  return { context, doc, registry, socket, storage, settle };
}

// 真实定时器而不是 setImmediate：WebCrypto 的解密回调要经过事件循环的 poll 阶段。
const tick = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) await new Promise((resolve) => setTimeout(resolve, 2));
};

/** 等到手机真的发出了期待的载荷再断言，避免依赖固定的事件循环轮数。 */
async function drainUntil(drain, predicate, label) {
  const collected = [];
  for (let round = 0; round < 40; round += 1) {
    collected.push(...await drain());
    if (collected.some(predicate)) return collected;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`等待 ${label} 超时，实际收到：${JSON.stringify(collected.map((item) => item.type))}`);
}

function indexPayload(seq, epoch) {
  return {
    type: "session_index",
    seq,
    ...(epoch ? { epoch } : {}),
    index: {
      revision: 3,
      projects: ["C:/repo"],
      activeFile: "one.jsonl",
      sessions: [
        {
          file: "two.jsonl", cwd: "C:/repo", project: "repo", title: "等待确认的任务",
          state: "attention", running: false, attention: true, preview: "要不要继续？",
          loaded: true, active: false, updatedAt: Date.now(),
        },
        {
          file: "one.jsonl", cwd: "C:/repo", project: "repo", title: "冒烟",
          state: "running", running: true, attention: false, preview: "正在写代码",
          loaded: true, active: true, updatedAt: Date.now() - 1000,
        },
      ],
    },
  };
}

/** 桩 DOM 没有选择器，按 className 在子树里找节点。 */
function findAll(node, className) {
  const out = [];
  for (const child of node.children || []) {
    if (String(child.className || "").split(" ").includes(className)) out.push(child);
    out.push(...findAll(child, className));
  }
  return out;
}

function findOne(node, className) {
  return findAll(node, className)[0] || null;
}

/** 会话按「轮」分组：每一轮是一个 .turn 容器，消息挂在容器里。 */
function articlesOf(registry) {
  const out = [];
  for (const node of registry.get("conversation").children) {
    if (node.tag === "article") out.push(node);
    else out.push(...node.children.filter((child) => child.tag === "article"));
  }
  return out;
}

function textOfNode(node) {
  return node.children.map((child) => child.textContent || "").join(" ");
}

function rowsOf(registry) {
  return registry.get("list-body").children.filter((node) => node.tag === "button");
}

/** 通用等待：渲染是节流的，断言前先等条件成立。 */
async function waitUntil(predicate, label) {
  for (let round = 0; round < 60; round += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`等待超时：${label}`);
}

/** 流式增量按 90ms 节流合并，断言前等到文字真的落到 DOM 上。 */
async function waitForText(registry, needle) {
  for (let round = 0; round < 60; round += 1) {
    const text = articlesOf(registry).map((node) => node.children[1].textContent).join("\n");
    if (text.includes(needle)) return text;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`会话里始终没有出现「${needle}」`);
}

/** 等清单真的渲染出来再点，解密与渲染都是异步的。 */
async function waitForRows(registry, count) {
  for (let round = 0; round < 40; round += 1) {
    const rows = rowsOf(registry);
    if (rows.length >= count) return rows;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`会话清单未渲染出 ${count} 行，实际 ${rowsOf(registry).length} 行`);
}

test("手机首屏渲染会话清单：待确认置顶，桌面当前会话有标记", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const sessionId = "s".repeat(24);
  const { registry, socket, settle } = await boot({ sessionId, secret, relayUrls: ["wss://example.com/ws"], relayUrl: "wss://example.com/ws" });
  settle(t);
  assert.equal(socket.url, "wss://example.com/ws");
  const hello = socket.sent.find((message) => message.type === "hello");
  assert.equal(hello.sessionId, sessionId);
  assert.equal(hello.role, "mobile");
  assert.match(hello.deviceId, /^ph-/);

  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  const greeted = [];
  for (const message of socket.sent) {
    if (message.type === "data") greeted.push((await decryptPayload(key, message.data)).payload);
  }
  // 连上先自报设备身份，再要整台机器的会话清单。
  assert.ok(greeted.some((payload) => payload.type === "hello_device" && payload.name));
  assert.ok(greeted.some((payload) => payload.type === "request_index"));

  socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, indexPayload(1)) }) });
  await tick();
  const rows = await waitForRows(registry, 2);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].dataset.file, "two.jsonl");
  assert.ok(rows[0].className.includes("attention"));
  assert.equal(rows[1].dataset.file, "one.jsonl");
  const groups = registry.get("list-body").children.filter((node) => node.tag === "h2").map((node) => node.textContent);
  assert.deepEqual(groups, ["待你确认 · 1", "运行中 · 1"]);
  assert.equal(registry.get("list-empty").hidden, true);
});

test("打开任意会话即订阅，快照与流式增量都落到该会话", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { registry, socket, settle } = await boot({ sessionId: "u".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  const send = async (payload) => {
    socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, payload) }) });
    await tick();
  };
  const drain = async () => {
    const out = [];
    for (const message of socket.sent.splice(0)) {
      if (message.type === "data") out.push((await decryptPayload(key, message.data)).payload);
      else out.push(message);
    }
    return out;
  };
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  await send(indexPayload(1));
  await drain();

  (await waitForRows(registry, 2))[1].click();
  await tick();
  const afterOpen = await drainUntil(drain, (payload) => payload.type === "subscribe", "订阅会话");
  const subscribe = afterOpen.find((payload) => payload.type === "subscribe");
  assert.equal(subscribe.file, "one.jsonl");
  assert.equal(registry.get("remote-workspace").hidden, false);
  assert.equal(registry.get("remote-workspace").classes.has("settled"), true);
  assert.equal(registry.get("session-list").classes.has("pushed"), true);
  assert.equal(registry.get("back-to-list").hidden, false);

  await send({
    type: "session_snapshot",
    seq: 2,
    file: "one.jsonl",
    bundle: {
      cwd: "C:/repo",
      state: { sessionName: "冒烟", sessionFile: "one.jsonl" },
      messages: [
        { role: "user", __historyEntryId: "e1", content: [{ type: "text", text: "问题" }] },
        { role: "assistant", content: [{ type: "text", text: "回答" }] },
      ],
    },
    interactions: [],
  });
  assert.equal(articlesOf(registry).length, 2);
  assert.equal(registry.get("session-title").textContent, "冒烟");

  // 别的会话的事件不能污染当前会话。
  await send({ type: "events", seq: 3, file: "two.jsonl", events: [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "别处的回答" }] } }] });
  assert.equal(articlesOf(registry).length, 2);

  await send({ type: "events", seq: 4, file: "one.jsonl", events: [{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "…" } }] });
  await waitForText(registry, "回答…");

  // 选择类请求渲染成选项卡：每行一个选项 + 一条取消动作，遮罩随抽屉同显同隐。
  await send({
    type: "events",
    seq: 5,
    file: "one.jsonl",
    events: [{
      type: "extension_ui_request", id: "select-1", method: "select",
      title: "选择模型", message: "本次使用哪个模型？",
      options: ["跟随当前会话", "claude-sonnet-4.5"],
    }],
  });
  const interaction = registry.get("interaction");
  assert.equal(interaction.hidden, false);
  assert.equal(registry.get("interaction-scrim").hidden, false);
  const optionList = interaction.children.find((node) => node.className === "option-list");
  assert.ok(optionList, "select 请求应渲染成选项卡");
  assert.equal(optionList.children.length, 2);
  assert.equal(optionList.children[0].children[0].textContent, "跟随当前会话");
  optionList.children[1].click();
  await tick();
  await drainUntil(
    drain,
    (payload) => payload.type === "command" && payload.command.type === "extension_ui_response"
      && payload.command.value === "claude-sonnet-4.5",
    "选项卡回传选择"
  );
  assert.equal(interaction.hidden, true);
  assert.equal(registry.get("interaction-scrim").hidden, true);

  // 返回清单时取消订阅，桌面不再为这台手机推该会话的流。
  registry.get("back-to-list").click();
  await tick();
  await drainUntil(drain, (payload) => payload.type === "unsubscribe" && payload.file === "one.jsonl", "取消订阅");
  assert.equal(registry.get("session-list").hidden, false);
  assert.equal(registry.get("session-list").classes.has("pushed"), false);
});

test("乐观回显、按会话定向发送、断线续传与撤销", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { context, registry, socket, settle } = await boot({ sessionId: "v".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  const send = async (payload, relaySeq) => {
    socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, payload), relaySeq }) });
    await tick();
  };
  const drain = async () => {
    const out = [];
    for (const message of socket.sent.splice(0)) {
      if (message.type === "data") out.push((await decryptPayload(key, message.data)).payload);
      else out.push(message);
    }
    return out;
  };
  socket.emit("message", { data: JSON.stringify({ type: "presence", devices: [{ role: "desktop", deviceId: "d" }] }) });
  await tick();
  await send(indexPayload(1));
  (await waitForRows(registry, 2))[1].click();
  await tick();
  await send({ type: "session_snapshot", seq: 2, file: "one.jsonl", bundle: { cwd: "C:/repo", state: { sessionFile: "one.jsonl" }, messages: [] }, interactions: [] });
  await drain();

  registry.get("prompt").value = "新问题";
  await registry.get("prompt-form").handlers.submit[0]({ preventDefault: () => {} });
  await tick();
  // 先上屏再等桌面确认：手机端不等往返。
  assert.ok(articlesOf(registry).some((node) => node.className.includes("pending")));
  assert.equal(registry.get("prompt").value, "");
  const sent = await drainUntil(drain, (payload) => payload.type === "command", "会话级命令");
  const command = sent.find((payload) => payload.type === "command");
  assert.equal(command.command.type, "prompt");
  assert.equal(command.file, "one.jsonl");
  assert.ok(command.localId);
  assert.match(command.deviceId, /^ph-/);

  // 桌面回显同一条用户消息时，乐观占位被替换而不是留下重复。
  await send({ type: "events", seq: 3, file: "one.jsonl", events: [{ type: "message_end", message: { role: "user", __historyEntryId: "e9", content: [{ type: "text", text: "新问题" }] } }] });
  // 桌面回显后乐观占位应被替换掉，而不是留下两条。
  await waitUntil(
    () => !articlesOf(registry).some((node) => node.className.includes("pending")),
    "乐观占位被桌面回显替换"
  );
  const userNodes = articlesOf(registry).filter((node) => node.className.includes("user"));
  assert.equal(userNodes.length, 1);
  assert.ok(textOfNode(userNodes[0]).includes("新问题"));

  // 序号跳跃说明断线期间漏了消息：从最后一个连续序号补发，越序的这条先不应用。
  await send({
    type: "events",
    seq: 12,
    file: "one.jsonl",
    events: [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "越序内容" }] } }],
  });
  await drainUntil(drain, (payload) => payload.type === "resync" && payload.lastSeq === 3, "断线补齐请求");
  assert.ok(!articlesOf(registry).some((node) => node.children[1].textContent === "越序内容"));

  // 补发会重新加密，信封 id 与首次不同：靠 seq 去重，重复的增量不能再应用一次。
  await send({ type: "events", seq: 3, file: "one.jsonl", events: [{ type: "message_end", message: { role: "user", __historyEntryId: "e9", content: [{ type: "text", text: "新问题" }] } }] });
  assert.equal(articlesOf(registry).filter((node) => node.className.includes("user")).length, 1);

  socket.emit("message", { data: JSON.stringify({ type: "resync_required" }) });
  await tick();
  await drainUntil(drain, (payload) => payload.type === "request_index", "重新拉取会话清单");

  const deviceId = vm.runInContext("state.device.id", context);
  await send({ type: "revoked", seq: 13, deviceId });
  assert.equal(vm.runInContext("state.revoked", context), true);
  assert.match(registry.get("connection-state").textContent, /撤销/);
});

test("桌面离线时用本机缓存开屏，且不把配对密钥留在地址栏之外", async (t) => {
  const secret = createPairingSecret();
  const { context, registry, socket, storage, settle } = await boot({ sessionId: "w".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: false }) });
  await tick();
  assert.match(registry.get("connection-state").textContent, /等待桌面端/);
  assert.match(registry.get("remote-notice").textContent, /缓存/);
  // 配对信息只落本机 localStorage，供刷新后复用；不会写进 URL 查询串。
  const saved = JSON.parse(storage.get("pi-remote-pairing"));
  assert.equal(saved.sessionId, "w".repeat(24));
  assert.equal(vm.runInContext("state.view", context), "list");
});

function twoProjectIndex(seq) {
  return {
    type: "session_index",
    seq,
    index: {
      revision: 4,
      projects: ["C:/repo", "C:/site"],
      activeFile: "one.jsonl",
      sessions: [
        {
          file: "one.jsonl", cwd: "C:/repo", project: "repo", title: "冒烟",
          state: "idle", running: false, attention: false, preview: "",
          loaded: true, active: true, updatedAt: Date.now(),
        },
        {
          file: "site.jsonl", cwd: "C:/site", project: "site", title: "站点改版",
          state: "idle", running: false, attention: false, preview: "",
          loaded: true, active: false, updatedAt: Date.now() - 2000,
        },
      ],
    },
  };
}

test("项目筛选走自绘抽屉：选中项目后清单只留该项目的会话", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { registry, socket, settle } = await boot({ sessionId: "p".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, twoProjectIndex(1)) }) });
  await waitForRows(registry, 2);

  // 两个项目时筛选才有意义，按钮这时才露出来。
  const filter = registry.get("project-filter");
  assert.equal(filter.hidden, false);
  assert.equal(registry.get("project-filter-label").textContent, "全部项目");

  filter.click();
  const picker = registry.get("picker");
  assert.equal(picker.hidden, false);
  assert.equal(registry.get("picker-scrim").hidden, false);
  const rows = findAll(picker, "picker-row");
  // 「全部项目」加两个项目。
  assert.equal(rows.length, 3);
  assert.deepEqual(rows.map((row) => findOne(row, "picker-row-label").textContent), ["全部项目", "repo", "site"]);
  assert.ok(rows[0].className.includes("selected"));

  rows[2].click();
  await tick();
  assert.equal(picker.hidden, true);
  assert.equal(registry.get("picker-scrim").hidden, true);
  assert.equal(registry.get("project-filter-label").textContent, "site");
  assert.ok(filter.className.includes("filtered"));
  const listed = rowsOf(registry);
  assert.equal(listed.length, 1);
  assert.equal(listed[0].dataset.file, "site.jsonl");
});

test("手机端新建会话：选项目 → 发 new_session → 桌面回执后直接进新会话", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { registry, socket, settle } = await boot({ sessionId: "n".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  const drain = async () => {
    const out = [];
    for (const message of socket.sent.splice(0)) {
      if (message.type === "data") out.push((await decryptPayload(key, message.data)).payload);
      else out.push(message);
    }
    return out;
  };
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, twoProjectIndex(1)) }) });
  await waitForRows(registry, 2);
  await drain();

  registry.get("new-session").click();
  const picker = registry.get("picker");
  const rows = findAll(picker, "picker-row");
  assert.deepEqual(rows.map((row) => findOne(row, "picker-row-label").textContent), ["repo", "site"]);
  rows[1].click();
  await tick();
  const sent = await drainUntil(drain, (payload) => payload.type === "command", "新建会话命令");
  const command = sent.find((payload) => payload.type === "command").command;
  assert.deepEqual(command, { type: "new_session", cwd: "C:/site" });
  // 桌面还没回执之前不让连点。
  assert.equal(registry.get("new-session").disabled, true);

  socket.emit("message", {
    data: JSON.stringify({
      type: "data",
      data: await encryptPayload(key, { type: "command_result", seq: 2, response: { success: true, data: { file: "fresh.jsonl", cwd: "C:/site" } } }),
    }),
  });
  for (let attempt = 0; attempt < 100 && registry.get("new-session").disabled; attempt += 1) await tick(1);
  assert.equal(registry.get("new-session").disabled, false);
  await drainUntil(drain, (payload) => payload.type === "subscribe" && payload.file === "fresh.jsonl", "订阅新会话");
  assert.equal(registry.get("remote-workspace").hidden, false);
});

test("主题按钮在跟随系统 / 浅色 / 深色之间轮换，并写到 <html> 上", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { context, doc, registry, socket, settle } = await boot({ sessionId: "m".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  // 先把清单收下来，否则手机会一直重试拉取，测试进程不会退出。
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, indexPayload(1)) }) });
  await tick();
  // 首屏脚本就把配色落下来了：拿不到 matchMedia 时按深色走。
  assert.equal(doc.documentElement.getAttribute("data-theme"), "dark");
  assert.equal(vm.runInContext("RemoteStore.settings().theme", context), "auto");

  registry.get("theme-toggle").click();
  assert.equal(vm.runInContext("RemoteStore.settings().theme", context), "light");
  assert.equal(doc.documentElement.getAttribute("data-theme"), "light");

  registry.get("theme-toggle").click();
  assert.equal(vm.runInContext("RemoteStore.settings().theme", context), "dark");
  assert.equal(doc.documentElement.getAttribute("data-theme"), "dark");

  registry.get("theme-toggle").click();
  assert.equal(vm.runInContext("RemoteStore.settings().theme", context), "auto");
});

test("会话按轮渲染：思考与工具收进折叠的「分析与执行过程」，默认不展开", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { registry, socket, settle } = await boot({ sessionId: "c".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  const send = async (payload) => {
    socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, payload) }) });
    await tick();
  };
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  await send(indexPayload(1));
  (await waitForRows(registry, 2))[1].click();
  await tick();
  await send({
    type: "session_snapshot",
    seq: 2,
    file: "one.jsonl",
    bundle: {
      cwd: "C:/repo",
      state: { sessionName: "冒烟", sessionFile: "one.jsonl" },
      messages: [
        { role: "user", __historyEntryId: "e1", content: [{ type: "text", text: "改一下配置" }] },
        {
          role: "assistant",
          content: [
            { type: "thinking", thinking: "先看配置文件\n再决定怎么改" },
            { type: "text", text: "我先读一下文件。" },
            { type: "toolCall", id: "t1", name: "read", arguments: { path: "config.json" } },
          ],
        },
        { role: "toolResult", toolCallId: "t1", toolName: "read", content: [{ type: "text", text: "ok" }] },
        { role: "assistant", content: [{ type: "text", text: "已经改好了。" }] },
      ],
    },
    interactions: [],
  });

  const conversation = registry.get("conversation");
  // 正文只留提问和最终答复，过程收进折叠区。
  const articles = articlesOf(registry);
  assert.equal(articles.length, 2);
  assert.equal(articles[1].children[1].textContent, "已经改好了。");

  const process = findOne(conversation, "turn-process");
  assert.ok(process, "应渲染出「分析与执行过程」折叠区");
  assert.equal(process.className.includes("expanded"), false, "默认必须是折叠的");
  const header = findOne(process, "turn-process-header");
  // 清单里这个会话是运行中，折叠行因此还带一个「进行中」的尾巴。
  assert.equal(findOne(header, "turn-process-label").textContent, "分析与执行过程 · 2 条说明 · 1 项操作 · 进行中");

  header.click();
  assert.ok(process.className.includes("expanded"));

  // 思考行也是折叠的，展开才给全文。
  const reasoning = findOne(process, "reasoning-row");
  assert.ok(reasoning);
  assert.equal(findOne(reasoning, "reasoning-title").textContent, "思考");
  assert.equal(findOne(reasoning, "reasoning-summary").textContent, "先看配置文件");
  assert.equal(reasoning.className.includes("expanded"), false);
  findOne(reasoning, "reasoning-header").click();
  assert.ok(reasoning.className.includes("expanded"));
  assert.equal(findOne(reasoning, "reasoning-body").textContent, "先看配置文件\n再决定怎么改");

  // 操作批次带中文动作名、目标和一枚工具图标。
  const activity = findOne(process, "activity-group");
  assert.equal(findOne(activity, "activity-summary").textContent, "已执行 1 项操作");
  findOne(activity, "activity-header").click();
  const toolRow = findOne(activity, "tool-row");
  assert.equal(findOne(toolRow, "tool-row-label").textContent, "读取");
  assert.equal(findOne(toolRow, "tool-row-preview").textContent, "config.json");
  assert.match(findOne(toolRow, "tool-leading").innerHTML, /^<svg viewBox="0 0 16 16"/);
});


test("桌面重启后序号从头数，手机要认出是新的一条流而不是把增量全丢掉", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { context, registry, socket, settle } = await boot({ sessionId: "e".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  const send = async (payload) => {
    socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, payload) }) });
    await tick();
  };
  const drain = async () => {
    const out = [];
    for (const message of socket.sent.splice(0)) {
      if (message.type === "data") out.push((await decryptPayload(key, message.data)).payload);
      else out.push(message);
    }
    return out;
  };
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();

  // 第一代桌面：序号已经走到 40。
  await send(indexPayload(40, "gen-1"));
  (await waitForRows(registry, 2))[1].click();
  await tick();
  await send({ type: "session_snapshot", seq: 41, epoch: "gen-1", file: "one.jsonl", bundle: { cwd: "C:/repo", state: { sessionFile: "one.jsonl" }, messages: [] }, interactions: [] });
  assert.equal(vm.runInContext("state.seq", context), 41);
  await drain();

  // 桌面重启：新进程的序号从 1 开始。旧逻辑会因为 1 <= 41 把这些载荷全部丢掉。
  await send({ type: "events", seq: 2, epoch: "gen-2", file: "one.jsonl", events: [
    { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "重启之后的回答" }] } },
  ] });
  await waitForText(registry, "重启之后的回答");
  assert.equal(vm.runInContext("state.epoch", context), "gen-2");

  // 桌面重启时订阅关系也没了，手机必须主动重新订阅当前会话。
  const afterRestart = await drainUntil(drain, (payload) => payload.type === "subscribe" && payload.file === "one.jsonl", "重启后重新订阅");
  assert.ok(afterRestart.some((payload) => payload.type === "request_index"));
});

test("快照里已经有的消息要核销乐观占位，不能一条消息显示两条", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { registry, socket, settle } = await boot({ sessionId: "d".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  const send = async (payload) => {
    socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, payload) }) });
    await tick();
  };
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  await send(indexPayload(1, "gen-1"));
  (await waitForRows(registry, 2))[1].click();
  await tick();
  await send({ type: "session_snapshot", seq: 2, epoch: "gen-1", file: "one.jsonl", bundle: { cwd: "C:/repo", state: { sessionFile: "one.jsonl" }, messages: [] }, interactions: [] });

  registry.get("prompt").value = "继续";
  await registry.get("prompt-form").handlers.submit[0]({ preventDefault: () => {} });
  await tick();
  assert.equal(articlesOf(registry).filter((node) => node.className.includes("user")).length, 1);

  // 桌面没有逐条回显，而是直接给了一份新快照：占位必须被核销。
  await send({
    type: "session_snapshot",
    seq: 3,
    epoch: "gen-1",
    file: "one.jsonl",
    bundle: {
      cwd: "C:/repo",
      state: { sessionFile: "one.jsonl" },
      messages: [{ role: "user", __historyEntryId: "e1", content: [{ type: "text", text: "继续" }] }],
    },
    interactions: [],
  });
  const users = articlesOf(registry).filter((node) => node.className.includes("user"));
  assert.equal(users.length, 1, "快照里已有的消息不该再留一条「发送中」");
  assert.equal(users[0].className.includes("pending"), false);
});

test("适配器把同一条用户消息连发 start 和 end，手机只上一次屏", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { registry, socket, settle } = await boot({ sessionId: "f".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  const send = async (payload) => {
    socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, payload) }) });
    await tick();
  };
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  await send(indexPayload(1, "gen-1"));
  (await waitForRows(registry, 2))[1].click();
  await tick();
  await send({ type: "session_snapshot", seq: 2, epoch: "gen-1", file: "one.jsonl", bundle: { cwd: "C:/repo", state: { sessionFile: "one.jsonl" }, messages: [] }, interactions: [] });

  // dsh 适配器的写法：同一个 userMessage 先 message_start 再 message_end。
  const userMessage = { role: "user", content: "继续", timestamp: 1789440000000 };
  await send({ type: "events", seq: 3, epoch: "gen-1", file: "one.jsonl", events: [
    { type: "message_start", message: userMessage },
    { type: "message_end", message: userMessage },
  ] });
  await waitForText(registry, "继续");
  const users = articlesOf(registry).filter((node) => node.className.includes("user"));
  assert.equal(users.length, 1);
  assert.equal(users[0].children[1].textContent, "继续");
});

test("手机端预览文件：请求带上会话与路径，回执把内容填进抽屉", async (t) => {
  const secret = createPairingSecret();
  const key = await importPairingKey(secret);
  const { context, registry, socket, settle } = await boot({ sessionId: "g".repeat(24), secret, relayUrl: "wss://example.com/ws" });
  settle(t);
  const send = async (payload) => {
    socket.emit("message", { data: JSON.stringify({ type: "data", data: await encryptPayload(key, payload) }) });
    await tick();
  };
  const drain = async () => {
    const out = [];
    for (const message of socket.sent.splice(0)) {
      if (message.type === "data") out.push((await decryptPayload(key, message.data)).payload);
      else out.push(message);
    }
    return out;
  };
  socket.emit("message", { data: JSON.stringify({ type: "peer", role: "desktop", connected: true }) });
  await tick();
  await send(indexPayload(1, "gen-1"));
  (await waitForRows(registry, 2))[1].click();
  await tick();
  await send({
    type: "session_snapshot",
    seq: 2,
    epoch: "gen-1",
    file: "one.jsonl",
    bundle: {
      cwd: "C:/repo",
      state: { sessionFile: "one.jsonl" },
      messages: [
        { role: "user", __historyEntryId: "e1", content: [{ type: "text", text: "改一下" }] },
        { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "edit", arguments: { path: "src/app.js" } }] },
        { role: "toolResult", toolCallId: "t1", toolName: "edit", content: [{ type: "text", text: "ok" }] },
        { role: "assistant", content: [{ type: "text", text: "好了" }] },
      ],
    },
    interactions: [],
  });
  await drain();

  // 「文件变更」里的文件点开就是预览。
  const conversation = registry.get("conversation");
  const files = findOne(conversation, "turn-files");
  findOne(files, "turn-files-header").click();
  const fileRow = findOne(files, "turn-file");
  assert.ok(fileRow, "文件变更里应有可点开的文件行");
  fileRow.click();
  await tick();

  const preview = registry.get("file-preview");
  assert.equal(preview.hidden, false);
  assert.equal(registry.get("file-preview-scrim").hidden, false);
  const asked = await drainUntil(drain, (payload) => payload.type === "command", "读取文件命令");
  const request = asked.find((payload) => payload.type === "command");
  assert.deepEqual(request.command, { type: "read_file", file: "one.jsonl", path: "src/app.js" });
  assert.ok(request.localId, "要带 localId，回执才对得上这次请求");
  // 读文件不是会话命令：不能带 file，否则桌面会当成给 agent 的指令拒掉。
  assert.equal(request.file, undefined);

  await send({
    type: "command_result",
    seq: 3,
    epoch: "gen-1",
    localId: request.localId,
    response: { success: true, data: { path: "src/app.js", name: "app.js", size: 12, kind: "text", text: "hello world\n" } },
  });
  assert.equal(findOne(preview, "file-preview-name").textContent, "app.js");
  assert.match(findOne(preview, "file-preview-meta").textContent, /src\/app\.js/);
  assert.equal(findOne(preview, "file-preview-text").children[0].textContent, "hello world\n");

  // 遮罩点掉就关。
  registry.get("file-preview-scrim").click();
  assert.equal(preview.hidden, true);

  // 超过预览上限后，浏览器按收到的偏移顺序拼块，绝不走一条超大的加密消息。
  const saved = [];
  context.Blob = Blob;
  context.URL = class extends URL {
    static createObjectURL(blob) { saved.push(blob); return "blob:download"; }
    static revokeObjectURL() {}
  };
  await vm.runInContext('openFilePreview("large.bin")', context);
  const largeRequest = (await drainUntil(drain, (payload) => payload.command?.type === "read_file", "预览大文件"))
    .find((payload) => payload.command?.type === "read_file");
  await send({ type: "command_result", seq: 4, epoch: "gen-1", localId: largeRequest.localId, response: {
    success: true, data: { kind: "too-large", path: "large.bin", name: "large.bin", size: 131073, limit: 1024, downloadLimit: 64 * 1024 * 1024, mtimeMs: 12 },
  } });
  const actions = preview.children.find((node) => node.className === "sheet-actions");
  actions.children.find((node) => node.textContent === "下载").click();
  for (let index = 0; index < 2; index += 1) {
    const command = (await drainUntil(drain, (payload) => payload.command?.type === "download_file", "文件分块命令"))
      .find((payload) => payload.command?.type === "download_file");
    assert.equal(command.command.offset, index * 128 * 1024);
    assert.equal(command.command.file, "one.jsonl");
    const bytes = Buffer.alloc(index ? 1 : 128 * 1024, index ? 0x33 : 0x7e);
    await send({ type: "command_result", seq: 5 + index, epoch: "gen-1", localId: command.localId, response: {
      success: true, data: { path: "large.bin", size: 131073, mtimeMs: 12, offset: command.command.offset, data: bytes.toString("base64") },
    } });
  }
  assert.equal(saved.length, 1);
  assert.deepEqual(Buffer.from(await saved[0].arrayBuffer()), Buffer.concat([Buffer.alloc(128 * 1024, 0x7e), Buffer.from([0x33])]));
});
