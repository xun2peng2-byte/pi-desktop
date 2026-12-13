// 首帧前应用上次主题，完整背景在 app:init 返回后、启动遮罩移除前恢复。
"use strict";

(function applyInitialTheme() {
  try {
    const root = document.documentElement;
    const saved = JSON.parse(localStorage.getItem("piDesktop.appearance") || "null");
    const legacyTheme = localStorage.getItem("piDesktop.theme") || "system";
    let activeId = (saved && saved.activeTheme) || legacyTheme;
    const custom = saved && Array.isArray(saved.customThemes)
      ? saved.customThemes.find((item) => item && item.id === activeId)
      : null;
    if (activeId === "system") activeId = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
    root.dataset.theme = custom && custom.base === "light" ? "light" : custom ? "dark" : activeId;
    if (custom) root.dataset.customTheme = "true";
    if (custom && custom.colors) {
      Object.keys(custom.colors).forEach((name) => {
        const color = custom.colors[name];
        if (/^--[a-z-]+$/.test(name) && /^#[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(color)) {
          root.style.setProperty(name, color);
        }
      });
    }
    const accent = (saved && saved.accent) || JSON.parse(localStorage.getItem("piDesktop.accent") || "null");
    if (accent && /^#[0-9a-f]{6}$/i.test(accent.color || "")) {
      const hex = accent.color.slice(1);
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      root.style.setProperty("--accent", accent.color);
      root.style.setProperty("--accent-soft", `rgba(${r},${g},${b},0.14)`);
      root.style.setProperty("--accent-border", `rgba(${r},${g},${b},0.35)`);
      root.style.setProperty("--accent-glow", `rgba(${r},${g},${b},0.12)`);
    }
    const background = saved && saved.background;
    if (background && background.enabled && background.image) {
      if (background.immersive) root.dataset.immersive = "true";
      if (document.head && !document.querySelector('link[href="styles-wallpaper.css"]')) {
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.href = "styles-wallpaper.css";
        link.dataset.lazyPanelStyle = "styles-wallpaper.css";
        document.head.appendChild(link);
      }
    }
  } catch {
    // 本地存储不可用或主题缓存损坏时保持默认主题
  }
})();
