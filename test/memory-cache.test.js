"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { LruCache, textFingerprint } = require("../src/renderer/memory-cache");

test("LruCache evicts the least recently used item", () => {
  const cache = new LruCache(2);
  cache.set("a", 1).set("b", 2);
  assert.equal(cache.get("a"), 1);
  cache.set("c", 3);

  assert.equal(cache.get("b"), undefined);
  assert.equal(cache.get("a"), 1);
  assert.equal(cache.get("c"), 3);
  assert.deepEqual([...cache.keys()], ["a", "c"]);
  assert.equal(cache.size, 2);
});

test("LruCache replacement does not consume another slot", () => {
  const cache = new LruCache(2);
  cache.set("a", 1).set("b", 2).set("a", 3);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("a"), 3);
  assert.throws(() => new LruCache(0), /positive integer/);
});

test("textFingerprint is stable without retaining the source text", () => {
  const source = "assistant context with E:/private/secret.txt";
  const fingerprint = textFingerprint(source);
  assert.equal(fingerprint, textFingerprint(source));
  assert.notEqual(fingerprint, textFingerprint(source + "!"));
  assert.equal(fingerprint.includes(source), false);
});
