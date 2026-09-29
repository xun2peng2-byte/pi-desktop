"use strict";

const assert = require("node:assert/strict");
const test = require("node:test");
const { restoreWindowBounds } = require("../src/main/window-bounds");

test("恢复仍可见的窗口尺寸，断开的显示器回退到系统居中", () => {
  const displays = [{ workArea: { x: 0, y: 0, width: 1920, height: 1080 } }];
  assert.deepEqual(restoreWindowBounds({ x: 100, y: 200, width: 1200, height: 700 }, displays), { x: 100, y: 200, width: 1200, height: 700 });
  assert.equal(restoreWindowBounds({ x: 4000, y: 0, width: 1200, height: 700 }, displays), null);
  assert.equal(restoreWindowBounds({ x: NaN, y: 0, width: 1200, height: 700 }, displays), null);
});
