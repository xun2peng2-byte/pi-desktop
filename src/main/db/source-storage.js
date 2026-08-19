"use strict";

const SOURCE_ID_PATTERN = /^[a-f0-9]{12}$/;

function pgliteDirectory(path, userData, source) {
  if (!source || source.type !== "pglite") return null;
  if (!SOURCE_ID_PATTERN.test(source.id)) throw new Error("PGlite 数据源 ID 无效");
  const root = path.resolve(userData, "pglite");
  const target = path.resolve(root, source.id);
  if (!target.startsWith(`${root}${path.sep}`)) throw new Error("PGlite 数据目录无效");
  return target;
}

module.exports = { pgliteDirectory };
