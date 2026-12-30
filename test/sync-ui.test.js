// 多端同步界面的请求边界和确认内容，使用与渲染器相同的 JS 脚本验证。
"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const script = fs.readFileSync(path.resolve(__dirname, "../src/renderer/sync-settings-view.js"), "utf8");
const view = vm.runInNewContext(script + "\nSyncSettingsView", { URL });
const login = { server: "https://example.org/sync", username: "测试账号", device: "办公室", password: ` ${randomUUID()} ` };

test("登录仅发送当前模式字段，保留密码原文，界面不开放注册", () => {
  const values = { ...login, key: randomUUID() };
  assert.deepEqual(structuredClone(view.authRequest("login", values)), { action: "login", ...login });
  assert.deepEqual(structuredClone(view.authRequest("key", values)), { action: "key", server: login.server, key: values.key });
  assert.deepEqual(Object.keys(view.authModes), ["login", "key"]);
  assert.doesNotMatch(view.markup, /注册|邀请码/);
});

test("连接确认只展示目标服务器，完整连接码优先于输入框", () => {
  const key = randomUUID();
  const server = "https://example.net/pi/sync";
  const request = view.authRequest("key", { ...login, key: server + "#" + key });
  const { message } = view.confirmation(request);
  assert(message.includes(server));
  assert(!message.includes(login.server));
  assert(!message.includes(key));
  assert(view.confirmation({ ...request, key }).message.includes(login.server));
  assert.throws(() => view.confirmation({ ...request, key: "https://user@host/#" + key }), /登录信息/);
  assert.throws(() => view.confirmation({ ...request, key: "x#" + key }), /有效/);
});

test("导入、退出和离线断开说明受影响账号及处理范围", () => {
  const details = action => view.confirmation({ action }, login.username);
  const importing = details("import");
  assert(importing.message.includes(login.username));
  assert.match(importing.message, /覆盖.*冲突.*副本/);
  assert.match(details("logout").message, /撤销本机密钥/);
  assert.match(details("disconnect").message, /密钥仍有效/);
  assert(details("logout").title.includes(login.username));
});
