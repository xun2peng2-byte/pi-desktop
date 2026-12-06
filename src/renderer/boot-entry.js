// 只有桌面宿主提供 preload 接口时才启动渲染进程。
"use strict";

(function bootRendererEntry() {
  if (!window.piDesktop) return;
  const message = document.getElementById("boot-message");
  if (message) message.textContent = "正在启动 pi…";
  const bar = document.querySelector("#boot-screen .boot-bar");
  if (bar) bar.hidden = false;
  const template = document.getElementById("renderer-entry");
  const scriptEl = template && template.content && template.content.querySelector("script[src]");
  const src = scriptEl ? scriptEl.getAttribute("src") : "";
  if (!src) return;
  const script = document.createElement("script");
  script.src = src;
  script.async = false;
  document.body.appendChild(script);
})();
