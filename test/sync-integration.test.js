// 用真实 HTTP、SQLite 和 JSONL 验证多台独立客户端的同步、冲突和退出授权。
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { randomUUID } = require("node:crypto");
const { AppConfigStore } = require("../src/main/app-config-store");
const { createClient, loginTarget, serverUrl, deviceList } = require("../src/main/sync/connection");
const { selectProfile } = require("../src/main/sync/profile");
const { openLedger } = require("../src/main/sync/ledger");
const { synchronize, importLocal } = require("../src/main/sync/engine");
const { chatKey, remoteChat } = require("../src/main/sync/transcript");
const { preferences, withPreference } = require("../src/main/sync/preferences");
const { startSyncServer } = require("./helpers/sync-server");

const TIMEOUT_MS = 60_000;
const files = root => fs.readdirSync(root).filter(name => name.endsWith(".jsonl")).map(name => path.join(root, name));
const read = file => fs.readFileSync(file, "utf8");

/** 写入一条标准 Pi 测试消息，追加操作与真实内核相同。 */
function append(file, content) {
  fs.appendFileSync(file, JSON.stringify({
    type: "message", id: randomUUID(), timestamp: new Date().toISOString(),
    message: { role: "user", content, timestamp: Date.now() },
  }) + "\n");
}

/** 为场景创建带独立目录的真实设备和本地索引，测试后释放文件句柄。 */
function device(t, server, token) {
  // 客户端和服务端分别拥有临时目录，避免 Windows 先删除仍被 SQLite 占用的文件。
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-sync-client-"));
  const root = path.join(base, "sessions");
  fs.mkdirSync(root);
  const config = new AppConfigStore(path.join(base, "config.json"), base);
  const ledger = openLedger(path.join(base, "ledger.db"));
  t.after(() => {
    ledger.close();
    fs.rmSync(base, { recursive: true });
  });
  const client = createClient({ server: server.server, token }, fetch);
  const openFiles = new Set();
  const invalidated = new Set();
  return {
    config, ledger, root, emptyCwd: base, client, openFiles, invalidated,
    release: file => !openFiles.has(file), invalidate: file => invalidated.add(file),
  };
}

/** 用账号签发另一设备连接码，再以设备密钥连接同一空间。 */
async function pair(t, info) {
  const { server, username, password } = info;
  const login = await createClient({ server }, fetch).request("/login", { username, password, device: "工作机" });
  const a = device(t, info, login.token);
  const key = await a.client.request("/devices", { device: "笔记本", password });
  const target = loginTarget({ action: "key", key: server + "#" + key.token });
  const b = device(t, info, target.token);
  const me = await b.client.request("/me");
  assert.equal(deviceList(me, login.id).find(row => row.current).label, "笔记本");
  return { a, b };
}

/** 生成含原生内核标识的历史文件，用于验证跨设备不会恢复另一台电脑的线程。 */
function fixture(root, id) {
  const file = path.join(root, randomUUID() + ".jsonl");
  const header = {
    type: "session", timestamp: new Date().toISOString(), version: 3, id,
    cwd: "/source-project", codex: { accountKey: randomUUID(), threadId: randomUUID() },
  };
  fs.writeFileSync(file, JSON.stringify(header) + "\n");
  append(file, "跨端消息");
  return file;
}

test("登录、增量双向传输、置顶归档、频道保护、删除和密钥撤销", { timeout: TIMEOUT_MS }, async t => {
  const info = await startSyncServer();
  t.after(info.close);
  const { a, b } = await pair(t, info);
  const id = randomUUID();
  const file = fixture(a.root, id);
  a.config.writeStrict({ pinned: [file], appearance: { activeTheme: "ocean" }, generalSettings: { reviewModel: "quick" } });
  b.config.writeStrict({ appearance: { activeTheme: "light" }, generalSettings: { emptyProjectCwd: "local" } });
  assert.equal((await synchronize(a)).sent, 3);
  assert.equal((await synchronize(b)).received, 3);
  const [copy] = files(b.root);
  assert.equal(b.config.getPinned()[0], copy);
  assert.equal(b.config.load().appearance.activeTheme, "ocean");
  assert.deepEqual(b.config.load().generalSettings, { emptyProjectCwd: "local", reviewModel: "quick" });
  assert.doesNotMatch(read(copy), /source-project|accountKey|threadId/);
  assert.equal(JSON.parse(read(copy).split("\n")[0]).cwd, b.emptyCwd);
  assert.equal((await synchronize(b)).sent, 0);
  b.config.setArchived(copy, true);
  await synchronize(b);
  await synchronize(a);
  assert.deepEqual(a.config.getArchived(), [file]);
  assert.match(read(file), /accountKey/);
  append(file, "第二条消息");
  await synchronize(a);
  b.openFiles.add(copy);
  assert.equal((await synchronize(b)).pending, 1);
  assert.doesNotMatch(read(copy), /第二条/);
  b.openFiles.clear();
  assert.equal((await synchronize(b)).received, 1);
  assert.match(read(copy), /第二条/);
  fs.unlinkSync(file);
  await synchronize(a);
  await synchronize(b);
  assert.equal(files(b.root).length, 0);
  assert.equal((await synchronize(b)).sent, 0);
  const other = (await a.client.request("/me")).devices.find(row => !row.current);
  await a.client.request("/revoke", { id: other.id, password: info.password });
  await assert.rejects(synchronize(b), /已撤销/);
});

test("分叉保留两份聊天，目录不可读不会误删云端数据", { timeout: TIMEOUT_MS }, async t => {
  const info = await startSyncServer();
  t.after(info.close);
  const { a, b } = await pair(t, info);
  const file = fixture(a.root, randomUUID());
  await synchronize(a);
  await synchronize(b);
  append(file, "甲端离线追加");
  append(files(b.root)[0], "乙端离线追加");
  await synchronize(a);
  assert.equal((await synchronize(b)).conflicts, 1);
  await synchronize(a);
  assert.equal(files(a.root).length, 2);
  assert.equal(files(b.root).length, 2);
  assert.match(files(a.root).map(read).join(""), /乙端离线追加/);
  assert.match(files(b.root).map(read).join(""), /甲端离线追加/);
  assert.equal((await synchronize(b)).sent, 0);
  const before = await a.client.changes(0);
  fs.renameSync(b.root, b.root + "-disconnected");
  await assert.rejects(synchronize(b), /ENOENT/);
  assert.deepEqual(await a.client.changes(0), before);
});

test("导入前不读取本机空间，导入仅复制聊天和白名单偏好，重复导入幂等", { timeout: TIMEOUT_MS }, async t => {
  const info = await startSyncServer();
  t.after(info.close);
  const { a, b } = await pair(t, info);
  const id = randomUUID();
  const root = fs.mkdtempSync(path.join(info.dir, "local-"));
  const source = fixture(root, id);
  const secret = randomUUID();
  const config = { ssh: { password: secret }, lastSelectedModel: { provider: "vendor", modelId: "model", apiKey: secret } };
  await synchronize(a);
  assert.equal((await a.client.changes(0)).seq, 0);
  assert.equal((await importLocal(a, { root, config })).imported, 1);
  assert.equal((await importLocal(a, { root, config })).imported, 0);
  assert.match(read(source), /accountKey/);
  await synchronize(b);
  assert.equal(files(b.root).length, 1);
  assert.deepEqual(b.config.getLastSelectedModel(), { provider: "vendor", modelId: "model" });
  const listing = await b.client.changes(0);
  assert.deepEqual(listing.items.map(item => item.key).sort(), [chatKey(id), "prefs-model"]);
  for (const item of listing.items) assert.ok(!JSON.stringify(await b.client.get(item)).includes(secret));
});

test("账号/服务器分区，禁止篡改配置和使用远程 HTTP 明文连接", t => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), "pi-profile-"));
  t.after(() => fs.rmSync(base, { recursive: true }));
  const profile = selectProfile(base);
  const account = { id: randomUUID().replaceAll("-", ""), server: "https://example.org" };
  profile.save(account);
  const first = selectProfile(base).directory;
  assert.notEqual(first, base);
  profile.save({ ...account, server: "https://example.net" });
  assert.notEqual(selectProfile(base).directory, first);
  profile.save(null);
  assert.equal(selectProfile(base).directory, base);
  assert.throws(() => serverUrl("http://example.com"), /HTTPS/);
  assert.throws(() => serverUrl("https://example.com/?credential=1"), /凭据/);
  assert.throws(() => remoteChat("chat-invalid", { id: "" }), /编号/);
  assert.throws(() => withPreference({}, "prefs-__proto__", {}), /不支持/);
  assert.throws(() => withPreference({}, "prefs-theme", { value: "unknown" }), /格式/);
  assert.equal(preferences({ projects: [], systemProxy: true }).size, 0);
});
