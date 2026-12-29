"use strict";

// 手机远程控制离线壳。
// 每次发布静态资源时递增版本。安装完成才切换整套文件，避免手机每次启动
// 都重下同一个脚本，也避免旧页面与新版样式、事件绑定混用。
const VERSION = "pi-remote-v16";
const CACHE = `pi-remote-shell-${VERSION}`;
const SHELL = [
  "index.html",
  "styles.css",
  "app.js",
  "remote-store.js",
  "markdown.js",
  "thinking-filter.js",
  "tool-icons.js",
  "manifest.webmanifest",
  "icon-192.png",
  "icon-512.png",
];

function scopeUrl(path) {
  return new URL(path, self.registration.scope).toString();
}

const assets = new Set(SHELL.map(scopeUrl));

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((cache) => cache.addAll([...assets].map(url => new Request(url, { cache: "reload" }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key.startsWith("pi-remote-shell-") && key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  url.search = "";
  const key = url.href === self.registration.scope ? scopeUrl("index.html") : url.href;
  if (!assets.has(key)) return;
  event.respondWith(caches.open(CACHE).then(async cache => await cache.match(key) || fetch(request)));
});

self.addEventListener("push", (event) => {
  let data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch {
    data = {};
  }
  event.waitUntil(self.registration.showNotification(data.title || "PI Desktop", {
    body: data.body || "任务有新进展，打开查看",
    tag: "pi-remote",
    renotify: true,
    icon: scopeUrl("icon-192.png"),
    badge: scopeUrl("icon-192.png"),
    vibrate: [12, 60, 12],
  }));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(self.clients.matchAll({ type: "window", includeUncontrolled: true }).then((clients) => {
    for (const client of clients) {
      if (client.url.startsWith(self.registration.scope)) return client.focus();
    }
    return self.clients.openWindow(self.registration.scope);
  }));
});
