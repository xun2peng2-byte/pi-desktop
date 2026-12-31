// Exercise the phone handshake, start permissions and visibility without a network connection.
"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { RemoteControlManager } = require("../src/main/remote-control");
const { RemoteSessionIndex } = require("../src/main/remote-sessions");

const deviceId = "phone-test-001";
const cwd = "/first";
const file = "/session/new";
const ready = { file, cwd, backend: "pi", bundle: { cwd, state: { sessionFile: file,
  model: { provider: "example", id: "actual", privateField: "private" } }, messages: [] } };

/** Capture the manager's actual outgoing frames, keeping the protocol boundary visible. */
function setup(prepareRemoteSession) {
  const frames = [];
  const projects = [cwd, "/second"];
  const config = {};
  const manager = new RemoteControlManager({
    configStore: { read: () => config, update: update => update(config) }, sendToRenderer() {},
    getProjects: () => projects, composerDefaults: () => ({ model: { id: "actual" } }),
    getNavigation: () => assert.fail("preparation should not read history"),
    getPendingUi: () => [], getSessionPendingUi: () => [], prepareRemoteSession,
  });
  manager.pairing = { paired: true };
  manager.deliver = frame => frames.push(frame);
  const start = path => manager.handlePayload({
    type: "command", deviceId, localId: "local", command: { type: "prepare_session", cwd: path },
  });
  return { manager, projects, frames, start };
}

test("handshake advertises the first project and selection, followed by one subscribed mobile snapshot", async () => {
  const { manager, frames, start } = setup(async (device, path) => {
    assert.equal(device, deviceId);
    assert.equal(path, cwd);
    return ready;
  });
  await manager.handlePayload({ type: "hello_device", deviceId, composer: true });
  assert.equal(frames[0].composer.projects[0], cwd);
  assert.equal(frames[0].composer.model.id, "actual");
  await start(cwd);
  const result = frames.at(-1);
  assert.equal(result.ephemeral, true);
  assert.equal(result.deviceId, deviceId);
  assert.ok(manager.deviceSubs.get(deviceId).has(file));
  assert.equal(result.response.data.snapshot.bundle.state.model.id, "actual");
  assert.ok(!JSON.stringify(result).includes("privateField"));
  assert.equal(frames.length, 2);
});

test("reject unlisted projects and never subscribe after revocation or removal during preparation", async () => {
  let count = 0;
  const { manager, projects, frames, start } = setup(async () => {
    if (++count === 1) projects.shift();
    else manager.deviceRegistry.revoke(deviceId);
    return ready;
  });
  await start("/not-listed");
  assert.equal(frames[0].response.success, false);
  assert.equal(count, 0);
  await start(cwd);
  assert.match(frames[1].response.error, /移除/);
  await start("/second");
  assert.equal(frames.length, 2);
  assert.equal(manager.isWatched(file), false);
});

test("prewarming never adds an empty row to the phone sidebar", () => {
  const index = new RemoteSessionIndex();
  const navigation = { projects: [cwd], sessions: [{ file, cwd }] };
  const build = prepared => index.build({ navigation, channels: [{ file, cwd, prepared }] });
  assert.equal(build(true).sessions.length, 0);
  assert.equal(build(false).sessions.length, 1);
});

test("a delayed launch cannot subscribe after the phone has moved to another session", async () => {
  const { promise, resolve } = Promise.withResolvers();
  const { manager, start, frames } = setup(() => promise);
  const waiting = start(cwd);
  manager.watch(deviceId, "/opened");
  resolve(ready);
  await waiting;
  assert.deepEqual([...manager.watched()], ["/opened"]);
  assert.equal(frames.length, 0);
});
