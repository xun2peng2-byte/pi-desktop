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

function makeEl(tag, doc) {
  const el = {
    tag, children: [], parent: null, hidden: false, textContent: "", innerHTML: "", className: "",
    value: "", disabled: false, rows: 0, type: "", href: "", src: "", alt: "", width: 0, height: 0,
    title: "", dataset: {}, style: {}, offsetWidth: 0,
    scrollHeight: 1000, scrollTop: 1000, clientHeight: 500, elements: [], handlers: {},
    append(...nodes) {
      for (const node of nodes.flat()) {
        if (!node) continue;
        node.parent = this;
        this.children.push(node);
      }
      return this;
    },
    appendChild(node) {
      return this.append(node);
    },
    prepend(node) {
      node.parent = this;
      this.children.unshift(node);
      return node;
    },
    insertBefore(node, ref) {
      node.parent = this;
      const index = this.children.indexOf(ref);
      if (index < 0) this.children.push(node);
      else this.children.splice(index, 0, node);
      return node;
    },
    replaceChildren(...nodes) {
      this.children = [];
      this.append(...nodes);
    },
    replaceWith(node) {
      node.parent = this.parent;
      if (!this.parent) return;
      const index = this.parent.children.indexOf(this);
      if (index >= 0) this.parent.children[index] = node;
    },
    remove() {
      if (this.parent) this.parent.children = this.parent.children.filter((child) => child !== this);
      this.parent = null;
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
  "interaction", "prompt-form", "prompt", "abort", "refresh-session",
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

function indexPayload(seq) {
  return {
    type: "session_index",
    seq,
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
    const text = registry.get("conversation").children
      .filter((node) => node.tag === "article")
      .map((node) => node.children[1].textContent)
      .join("\n");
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
  const conversation = registry.get("conversation");
  assert.equal(conversation.children.filter((node) => node.tag === "article").length, 2);
  assert.equal(registry.get("session-title").textContent, "冒烟");

  // 别的会话的事件不能污染当前会话。
  await send({ type: "events", seq: 3, file: "two.jsonl", events: [{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "别处的回答" }] } }] });
  assert.equal(conversation.children.filter((node) => node.tag === "article").length, 2);

  await send({ type: "events", seq: 4, file: "one.jsonl", events: [{ type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "…" } }] });
  await waitForText(registry, "回答…");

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
  const conversation = registry.get("conversation");
  // 先上屏再等桌面确认：手机端不等往返。
  assert.ok(conversation.children.some((node) => node.tag === "article" && node.className.includes("pending")));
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
    () => !conversation.children.some((node) => node.tag === "article" && node.className.includes("pending")),
    "乐观占位被桌面回显替换"
  );
  const userNodes = conversation.children.filter((node) => node.tag === "article" && node.className.includes("user"));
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
  assert.ok(!conversation.children.some((node) => node.tag === "article" && node.children[1].textContent === "越序内容"));

  // 补发会重新加密，信封 id 与首次不同：靠 seq 去重，重复的增量不能再应用一次。
  await send({ type: "events", seq: 3, file: "one.jsonl", events: [{ type: "message_end", message: { role: "user", __historyEntryId: "e9", content: [{ type: "text", text: "新问题" }] } }] });
  assert.equal(conversation.children.filter((node) => node.tag === "article" && node.className.includes("user")).length, 1);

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
