"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createCdpClient } = require("./cdp-client");

function fakeSocket(reply) {
  const listeners = new Map();
  return {
    addEventListener(name, callback) {
      listeners.set(name, callback);
    },
    send(payload) {
      const request = JSON.parse(payload);
      queueMicrotask(() => listeners.get("message")({ data: JSON.stringify({ id: request.id, ...reply(request) }) }));
    },
    close() { listeners.get("close")?.(); },
  };
}

test("CDP client dispatches responses and evaluation errors", async () => {
  const client = createCdpClient(fakeSocket((request) => (
    request.method === "Missing.method"
      ? { error: { message: "unknown method" } }
      : request.params.expression === "fail()"
        ? { result: { exceptionDetails: { text: "failed" } } }
        : { result: { result: { value: 42 } } }
  )));

  assert.equal(await client.evaluate("6 * 7"), 42);
  await assert.rejects(client.send("Missing.method"), /unknown method/);
  await assert.rejects(client.evaluate("fail()"), /failed/);
});

test("CDP client rejects pending requests when the socket closes", async () => {
  const socket = fakeSocket(() => ({}));
  socket.send = () => {};
  const client = createCdpClient(socket);
  const pending = client.send("Page.neverReplies");
  socket.close();
  await assert.rejects(pending, /connection closed/);
});
