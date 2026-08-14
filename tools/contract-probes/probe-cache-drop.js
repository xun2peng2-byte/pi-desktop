"use strict";

// 契约探针：缓存命中率骤降检测（usage-records.markCacheDrops）。
// 离线运行：node tools/contract-probes/probe-cache-drop.js
// 失败即退出码 1：骤降判定回归会直接导致「压缩杀缓存」问题不再被标红。

const assert = require("assert");
const { markCacheDrops, CACHE_DROP_PREV_FLOOR, CACHE_DROP_RATIO } = require("../../src/main/usage-records");

function req(file, timestamp, input, cacheRead) {
  return { file, timestamp, usage: { input, cacheRead } };
}

const cases = [
  {
    name: "0.9→0.1 同会话相邻请求触发骤降",
    rows: [req("s", 1, 100, 900), req("s", 2, 900, 100)],
    drops: [false, true],
  },
  {
    name: "0.5→0.2 触发骤降（0.2 < 0.5×0.5）",
    rows: [req("s", 1, 50, 50), req("s", 2, 80, 20)],
    drops: [false, true],
  },
  {
    name: "0.2→0 前一条低于下限不算骤降",
    rows: [req("s", 1, 80, 20), req("s", 2, 100, 0)],
    drops: [false, false],
  },
  {
    name: "0.9→0.6 未跌到一半不算骤降",
    rows: [req("s", 1, 100, 900), req("s", 2, 400, 600)],
    drops: [false, false],
  },
  {
    name: "不同会话互不干扰",
    rows: [req("a", 1, 100, 900), req("b", 1, 100, 900), req("a", 2, 900, 100), req("b", 2, 900, 100)],
    drops: [false, false, true, true],
  },
  {
    name: "输入乱序也能按时间升序比较",
    rows: [req("s", 2, 900, 100), req("s", 1, 100, 900)],
    drops: [true, false],
  },
  {
    name: "无 usage 数据的行不参与比较",
    rows: [req("s", 1, 100, 900), { file: "s", timestamp: 2 }, req("s", 3, 900, 100)],
    drops: [false, false, true],
  },
];

let failed = 0;
for (const c of cases) {
  try {
    markCacheDrops(c.rows);
    assert.deepStrictEqual(
      c.rows.map((r) => !!r.cacheDrop),
      c.drops,
      `标记结果不符`
    );
    console.log(`ok - ${c.name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL - ${c.name}: ${error.message}`);
  }
}

console.log(`\n参数：prev>=${CACHE_DROP_PREV_FLOOR} 且 cur<prev×${CACHE_DROP_RATIO}`);
if (failed) {
  console.error(`${failed} 个用例失败`);
  process.exit(1);
}
console.log("全部通过");
