"use strict";

function restoreWindowBounds(bounds, displays) {
  if (!bounds || ![bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite)) return null;
  const width = Math.max(1000, Math.round(bounds.width));
  const height = Math.max(640, Math.round(bounds.height));
  const x = Math.round(bounds.x);
  const y = Math.round(bounds.y);
  const visible = displays.some(({ workArea: area }) =>
    Math.min(x + width, area.x + area.width) - Math.max(x, area.x) >= 100 &&
    Math.min(y + height, area.y + area.height) - Math.max(y, area.y) >= 100
  );
  return visible ? { x, y, width, height } : null;
}

module.exports = { restoreWindowBounds };
