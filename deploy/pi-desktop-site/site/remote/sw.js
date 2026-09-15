"use strict";

// 手机远程控制离线壳。
// 关键是「先给缓存、后台再更新」：网络优先会让每次打开都卡在请求上，
// 在移动网络下这一项就是打开慢的主要原因。
const VERSION = "pi-remote-v9";
const CACHE = `pi-remote-shell-${VERSION}`;
const SHELL = [
  "./",
  "index.html",
  "styles.css",
  "app.js",
  "remote-store.js",
  "markdown.js",
  "thinking-filter.js",
  "tool-icons.js",
  "manifest.webmanifest",
  "icon-192.png",
];

function scopeUrl(path) {
  return new URL(path, self.registration.scope).toString();
}

self.addEventListener("install", (event) => {
  event.waitUntil(caches.open(CACHE)
    .then((cache) => cache.addAll(SHELL.map(scopeUrl)))
    .then(() => self.skipWaiting()));
});

self.addEventListener("activate", (event) => {
  event.waitUntil(caches.keys()
    .then((keys) => Promise.all(keys.filter((key) => key !== CACHE).map((key) => caches.delete(key))))
    .then(() => self.clients.claim()));
});

function revalidate(request, cache) {
  return fetch(request).then((response) => {
    if (response && response.ok) cache.put(request, response.clone());
    return response;
  });
}

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET" || new URL(request.url).origin !== self.location.origin) return;
  event.respondWith(caches.open(CACHE).then(async (cache) => {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) {
      // 命中即刻返回，同时后台静默更新，下次打开就是新版本。
      event.waitUntil(revalidate(request, cache).catch(() => cached));
      return cached;
    }
    try {
      return await revalidate(request, cache);
    } catch (error) {
      const fallback = await cache.match(scopeUrl("index.html"));
      if (fallback) return fallback;
      throw error;
    }
  }));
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
