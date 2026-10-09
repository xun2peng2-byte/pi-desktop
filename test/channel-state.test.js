"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { hasPendingChannelWork, isChannelBusy, isChannelIdle } = require("../src/main/channel-state");

test("promptPending channels are busy before agent_start", () => {
  const channel = { dead: false, streaming: false, promptPending: true };
  assert.equal(isChannelBusy(channel), true);
  assert.equal(isChannelIdle(channel), false);
});

test("streaming channels are busy and settled channels are idle", () => {
  const channel = { dead: false, streaming: true, promptPending: false };
  assert.equal(isChannelBusy(channel), true);
  assert.equal(isChannelIdle(channel), false);

  channel.streaming = false;
  assert.equal(isChannelBusy(channel), false);
  assert.equal(isChannelIdle(channel), true);
});

test("channels with pending RPC or bundle work are not reusable idle channels", () => {
  const channel = {
    dead: false,
    streaming: false,
    promptPending: false,
    client: { pending: new Map([["state", {}]]) },
    bundleCache: { pending: null },
  };
  assert.equal(hasPendingChannelWork(channel), true);
  assert.equal(isChannelBusy(channel), false);
  assert.equal(isChannelIdle(channel), false);

  channel.client.pending.clear();
  channel.bundleCache.pending = { promise: Promise.resolve() };
  assert.equal(hasPendingChannelWork(channel), true);
  assert.equal(isChannelIdle(channel), false);

  channel.bundleCache.pending = null;
  channel.operationTail = Promise.resolve();
  assert.equal(hasPendingChannelWork(channel), true);
  assert.equal(isChannelIdle(channel), false);

  channel.operationTail = null;
  assert.equal(hasPendingChannelWork(channel), false);
  assert.equal(isChannelIdle(channel), true);
});

test("dead and missing channels are neither busy nor reusable", () => {
  const channel = { dead: true, streaming: false, promptPending: false };
  assert.equal(isChannelBusy(channel), false);
  assert.equal(isChannelIdle(channel), false);
  assert.equal(isChannelBusy(null), false);
  assert.equal(isChannelIdle(null), false);
});

test("background jobs keep a settled channel busy until cleanup completes", () => {
  const channel = { streaming: false, backgroundTasks: [{ status: "cancelling" }] };
  assert.equal(isChannelBusy(channel), true);
  assert.equal(isChannelIdle(channel), false);
  channel.backgroundTasks = [];
  assert.equal(isChannelBusy(channel), false);
  assert.equal(isChannelIdle(channel), true);
});
