"use strict";

// PI Desktop 发布站点。一次构建依次上传到每个站点，客户端 update.json 同时写入全部站点的清单地址，
// 更新时并行检查、取签名有效且版本最高的一份；任一站点不可达都不影响自动更新。
// 站点线上还没有当前平台安装包时，--update-only 会对该站点自动整站发布一次。
const PUBLISH_TARGETS = Object.freeze([
  Object.freeze({
    id: "tjzx",
    name: "体检中心服务器",
    baseUrl: "http://175.16.7.116:10987",
    host: "175.16.7.116",
    port: 1022,
    user: "ubuntu",
    // 1panel 静态站点根目录（网站目录 = /opt/1panel/www/sites/<站点>/index）
    remoteRoot: "/opt/1panel/www/sites/175.16.7.116/index",
    defaultKey: "体检中心服务器.key",
  }),
  Object.freeze({
    id: "aliyun",
    name: "阿里云服务器",
    baseUrl: "https://routercode.top/pi-desktop",
    host: "47.251.176.197",
    port: 22,
    user: "root",
    // Caddy 网关 /pi-desktop/* → pi-desktop-download-site 容器挂载的站点根目录
    remoteRoot: "/opt/pi-desktop-site/index",
    defaultKey: "aliyun_root_ed25519",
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
