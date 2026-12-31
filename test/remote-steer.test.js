"use strict";

// Exercise the phone's attachment path, including the single-use upload scoped to a session.
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { RemoteControlManager, sessionCommand } = require("../src/main/remote-control");
const { createPairingSecret, importPairingKey } = require("../src/main/remote-crypto");

const deviceId = "ph-steer-device";
const file = "session.jsonl";
const image = { mediaType: "image/png", data: "iVBORw0KGgo=" };
const steer = { type: "steer", message: "请结合附件继续", images: [image] };

test("带图补充指令沿用普通消息的图片校验", () => {
  const prompt = sessionCommand({ ...steer, type: "prompt" });
  assert.deepEqual(sessionCommand(steer), { ...prompt, type: "steer" });
  const tooMany = Array(9).fill(image);
  assert.throws(() => sessionCommand({ ...steer, images: tooMany }), /不能附带/);
  for (const invalid of [{ ...image, mediaType: "text/html" }, { ...image, data: "!" }]) {
    assert.throws(() => sessionCommand({ ...steer, images: [invalid] }), /图片格式/);
  }
});

test("运行中的补充指令携带照片和已校验文件，批次不能跨会话使用或重用", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "pi-steer-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const commands = [], config = {};
  const manager = new RemoteControlManager({
    attachmentRoot: root, configStore: { read: () => config, update: write => write(config) },
    channelStates: () => [{ file, busy: true }],
    getSessionPendingUi: () => [],
    mountSession: async () => ({ state: { sessionFile: file, isStreaming: true }, messages: [] }),
    sendCommand: async command => { commands.push(command); return { success: true }; },
  });
  manager.pairing = { key: await importPairingKey(createPairingSecret()) };
  manager.deviceRegistry.seen({ id: deviceId });
  manager.deviceSubs.set(deviceId, new Set([file, "other.jsonl"]));
  await manager.sendSessionSnapshot(file);
  assert.equal(manager.outbox.at(-1).steerAttachments, true);
  const bytes = Buffer.from("目标文件");
  const metadata = { name: "note.txt", size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") };
  const { uploadId } = await manager.uploads.begin(deviceId, file, [metadata]);
  await manager.uploads.write(deviceId, file, { uploadId, index: 0, offset: 0, data: bytes.toString("base64") });
  const request = { deviceId, file, command: { ...steer, uploadId } };
  await manager.handleSessionCommand({ ...request, file: "other.jsonl" });
  assert.equal(commands.length, 0);
  assert.match(manager.outbox.at(-1).response.error, /已失效/);
  await manager.handleSessionCommand(request);
  assert.equal(manager.outbox.at(-1).response.success, true);
  const saved = path.join(root, uploadId, "1-note.txt");
  assert.deepEqual(await fs.readFile(saved), bytes);
  assert.equal(commands.length, 1);
  assert.equal(commands[0].type, "steer");
  assert.equal(commands[0].__sessionFile, file);
  assert.equal(commands[0].images[0].data, image.data);
  assert.ok(commands[0].message.endsWith(`- "${saved}"`));
  await manager.handleSessionCommand(request);
  assert.equal(commands.length, 1);
  assert.match(manager.outbox.at(-1).response.error, /已失效/);
});
