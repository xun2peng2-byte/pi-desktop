"use strict";

// 全链路联调：桌面 RemoteControlManager ↔ 真实中继 ↔ 模拟手机，走真实 WebSocket 与端到端加密。
const assert = require("node:assert/strict");
const { once } = require("node:events");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { RemoteControlManager } = require("../src/main/remote-control");
const { decryptPayload, encryptPayload, importPairingKey } = require("../src/main/remote-crypto");
const { createRelayServer } = require("../deploy/pi-desktop-site/remote-relay/server");
const { createRemoteFileReader, DOWNLOAD_CHUNK_BYTES } = require("../src/main/remote-files");

function store() {
  const config = {};
  return {
    read: () => structuredClone(config),
    update: (mutator) => mutator(config),
  };
}

function pairingFromUrl(value) {
  const token = new URLSearchParams(new URL(value).hash.slice(1)).get("pair");
  return JSON.parse(Buffer.from(token, "base64url").toString("utf8"));
}

async function waitFor(fn, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const value = await fn();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`联调超时: ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

test("桌面与手机端到端联调：配对、快照、命令、批量事件、唤醒", async (t) => {
  const root = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "pi-remote-e2e-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = Buffer.alloc(2 * 1024 * 1024 + 5, 0x61);
  file[file.length - 1] = 0x62;
  fs.writeFileSync(path.join(root, "big.bin"), file);
  const reader = createRemoteFileReader({ fs, path });
  const relay = createRelayServer({ relayPath: "/ws" });
  relay.server.listen(0, "127.0.0.1");
  await once(relay.server, "listening");
  const port = relay.server.address().port;
  const commands = [];
  const manager = new RemoteControlManager({
    configStore: store(),
    sendToRenderer: () => {},
    getSnapshot: async () => ({ cwd: "C:/repo", state: { sessionName: "联调", sessionFile: "s.jsonl" }, messages: [{ role: "user", content: "hi" }] }),
    getNavigation: async () => ({ projects: ["C:/repo"], sessions: [{ file: "s.jsonl", cwd: root }] }),
    readProjectFile: ({ cwd, path: target }) => reader.read({ cwd, target }),
    readProjectFileChunk: ({ cwd, path: target, offset, expectedSize, expectedMtime }) => reader.readChunk({ cwd, target, offset, expectedSize, expectedMtime }),
    getPendingUi: () => [],
    sendCommand: async (command) => {
      commands.push(command);
      return { success: true, data: { accepted: true } };
    },
    switchProject: async () => ({}),
    switchSession: async () => ({}),
    editMessage: async () => ({}),
    isActiveSession: () => true,
    WebSocket: globalThis.WebSocket,
  });
  manager.configure({ relayUrl: `ws://127.0.0.1:${port}/ws`, webUrl: `http://localhost:${port}/remote/` });
  const paired = await manager.startPairing();
  const pairing = pairingFromUrl(paired.pairUrl);
  const key = await importPairingKey(pairing.secret);
  await waitFor(() => manager.status().transports.some((item) => item.connected) && relay.sessions.size > 0, "桌面接入中继");

  const phone = new WebSocket(pairing.relayUrls[0]);
  const received = [];
  phone.addEventListener("message", (event) => received.push(JSON.parse(String(event.data))));
  const take = (predicate) => {
    const index = received.findIndex(predicate);
    if (index < 0) return null;
    return received.splice(index, 1)[0];
  };
  const waitData = (predicate, label) => waitFor(async () => {
    for (let index = 0; index < received.length; index += 1) {
      const message = received[index];
      if (message.type !== "data") continue;
      const payload = (await decryptPayload(key, message.data)).payload;
      if (predicate(payload)) {
        received.splice(index, 1);
        return payload;
      }
    }
    return null;
  }, label);
  t.after(async () => {
    try {
      phone.close();
    } catch {
      // 忽略关闭时的二次异常
    }
    manager.stopPairing();
    await new Promise((resolve) => setTimeout(resolve, 50));
    await new Promise((resolve) => relay.server.close(resolve));
  });
  await once(phone, "open");
  phone.send(JSON.stringify({ type: "hello", sessionId: pairing.sessionId, role: "mobile", deviceId: "e2e-phone", lastRelaySeq: 0 }));
  await waitFor(() => take((message) => message.type === "peer" && message.role === "desktop" && message.connected), "手机看到桌面在线");
  await waitFor(() => manager.status().mobileConnected, "桌面看到手机在线");

  phone.send(JSON.stringify({ type: "data", data: await encryptPayload(key, { type: "request_snapshot" }) }));
  const snapshot = await waitData((payload) => payload.type === "snapshot", "手机收到快照");
  assert.equal(snapshot.bundle.state.sessionName, "联调");
  assert.equal(typeof snapshot.seq, "number");

  phone.send(JSON.stringify({ type: "data", data: await encryptPayload(key, { type: "command", command: { type: "prompt", message: "手机发话" } }) }));
  const result = await waitData((payload) => payload.type === "command_result", "手机收到命令回执");
  assert.deepEqual(result.response, { success: true, data: { accepted: true } });
  assert.deepEqual(commands, [{ type: "prompt", message: "手机发话" }]);

  manager.forwardChannelEvent({ sessionFile: "s.jsonl", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "a" } } });
  manager.forwardChannelEvent({ sessionFile: "s.jsonl", event: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "b" } } });
  const batch = await waitData((payload) => payload.type === "events", "手机收到合并事件");
  assert.equal(batch.events.length, 1);
  assert.equal(batch.events[0].assistantMessageEvent.delta, "ab");

  const command = async (body, localId) => {
    phone.send(JSON.stringify({ type: "data", data: await encryptPayload(key, { type: "command", command: body, localId }) }));
    const receipt = await waitData((payload) => payload.type === "command_result" && payload.localId === localId, "手机收到文件分块");
    assert.equal(receipt.response.success, true, receipt.response.error);
    return receipt.response.data;
  };
  const info = await command({ type: "read_file", file: "s.jsonl", path: "big.bin" }, "preview");
  assert.equal(info.kind, "too-large");
  const parts = [];
  for (let offset = 0; offset < info.size;) {
    const part = await command({ type: "download_file", file: "s.jsonl", path: "big.bin", offset, expectedSize: info.size, expectedMtime: info.mtimeMs }, `chunk-${offset}`);
    const bytes = Buffer.from(part.data, "base64");
    assert.ok(bytes.length <= DOWNLOAD_CHUNK_BYTES);
    parts.push(bytes);
    offset += bytes.length;
  }
  assert.deepEqual(Buffer.concat(parts), file);

  received.length = 0;
  manager.notify("approval");
  await waitFor(() => take((message) => message.type === "push" && message.kind === "approval"), "手机收到审批唤醒");
});
