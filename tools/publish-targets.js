"use strict";

const { baseUrl, host } = require("../src/main/site-endpoints");

// 站点线上还没有当前平台安装包时，--update-only 会自动整站发布一次。
const PUBLISH_TARGETS = Object.freeze([
  Object.freeze({
    id: "personal",
    name: "个人服务器",
    baseUrl, host,
    port: 22,
    user: "root",
    remoteRoot: "/var/www/pi-desktop",
    defaultKey: "个人服务器.key",
  }),
]);

function findPublishTarget(id) {
  const target = PUBLISH_TARGETS.find((item) => item.id === id);
  if (!target) throw new Error(`Unknown publish target: ${id}`);
  return target;
}

function manifestUrlFor(baseUrl, key) {
  return `${String(baseUrl).replace(/\/+$/, "")}/update/${key}/latest.json`;
}

module.exports = { PUBLISH_TARGETS, findPublishTarget, manifestUrlFor };
