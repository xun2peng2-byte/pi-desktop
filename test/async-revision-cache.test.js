"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");

const { AsyncRevisionCache } = require("../src/main/async-revision-cache");

test("并发读取共享一次构建并缓存结果", async () => {
  const cache = new AsyncRevisionCache();
  let builds = 0;
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const build = async () => {
    builds += 1;
    await gate;
    return { id: builds };
  };

  const first = cache.get(build);
  const second = cache.get(build);
  release();
  assert.equal(await first, await second);
  assert.equal(builds, 1);
  assert.equal((await cache.get(build)).id, 1);
  assert.equal(builds, 1);
});

test("构建途中失效时不缓存迟到结果", async () => {
  const cache = new AsyncRevisionCache();
  let release;
  const stale = cache.get(async () => {
    await new Promise((resolve) => { release = resolve; });
    return "stale";
  });

  await Promise.resolve();
  cache.invalidate();
  release();
  assert.equal(await stale, "stale");
  assert.equal(cache.hasValue(), false);
  assert.equal(await cache.get(async () => "fresh"), "fresh");
  assert.equal(cache.hasValue(), true);
});

test("失效后重新构建", async () => {
  const cache = new AsyncRevisionCache();
  let builds = 0;
  assert.equal(await cache.get(async () => ++builds), 1);
  cache.invalidate();
  assert.equal(await cache.get(async () => ++builds), 2);
  assert.equal(builds, 2);
});

test("超过有效期后重新构建", async () => {
  let now = 1000;
  const cache = new AsyncRevisionCache({ maxAgeMs: 100, now: () => now });
  let builds = 0;
  assert.equal(await cache.get(async () => ++builds), 1);
  now += 100;
  assert.equal(await cache.get(async () => ++builds), 1);
  now += 1;
  assert.equal(cache.hasValue(), false);
  assert.equal(await cache.get(async () => ++builds), 2);
});
