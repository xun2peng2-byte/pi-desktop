"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { createCdpClient } = require("./cdp-client");

function fakeSocket(reply) {
  let listener;
  return {
    addEventListener(_name, callback) {
      listener = callback;
    },
    send(payload) {
      const request = JSON.parse(payload);
      queueMicrotask(() => listener({ data: JSON.stringify({ id: request.id, ...reply(request) }) }));
    },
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
