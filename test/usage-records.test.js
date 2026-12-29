"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { markCacheDrops } = require("../src/main/usage-records");

test("缓存复用量增长时不把命中率下降误判为骤降", () => {
  const normal = { file: "normal", timestamp: 2, usage: { input: 49_957, cacheRead: 20_096 } };
  const dropped = { file: "dropped", timestamp: 2, usage: { input: 7_000, cacheRead: 3_000 } };
  markCacheDrops([
    normal,
    { file: "normal", timestamp: 1, usage: { input: 4_010, cacheRead: 16_256 } },
    dropped,
    { file: "dropped", timestamp: 1, usage: { input: 4_000, cacheRead: 16_000 } },
  ]);

  assert.equal(normal.cacheDrop, undefined);
  assert.equal(dropped.cacheDrop, true);
});
