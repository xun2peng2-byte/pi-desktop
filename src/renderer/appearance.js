"use strict";

// ---------------------------------------------------------------------------
// 主题系统
// ---------------------------------------------------------------------------

const THEMES = [
  { id: "dark", name: "深色", dot: "#1a1a1f" },
  { id: "light", name: "浅色", dot: "#ffffff" },
  { id: "onyx", name: "墨黑", dot: "#000000" },
  { id: "ocean", name: "海洋", dot: "#13253a" },
  { id: "forest", name: "森林", dot: "#152218" },
  { id: "sand", name: "暖沙", dot: "#fbf9f4" },
];

const ACCENTS = [
  { id: "blue", color: "#4f8ef7" },
  { id: "green", color: "#3fb97f" },
  { id: "violet", color: "#9b72f0" },
  { id: "orange", color: "#e8833a" },
  { id: "pink", color: "#e5689c" },
  { id: "teal", color: "#2bbbad" },
];

function hexToRgba(hex, alpha) {
  const h = hex.replace("#", "");
  const r = parseInt(h.slice(0, 2), 16);
  const g = parseInt(h.slice(2, 4), 16);
  const b = parseInt(h.slice(4, 6), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function getTheme() {
  return localStorage.getItem("piDesktop.theme") || "dark";
}

function getAccent() {
  try {
    return JSON.parse(localStorage.getItem("piDesktop.accent") || "null");
  } catch {
    return null;
  }
}

function applyTheme(themeId) {
  document.documentElement.dataset.theme = themeId;
  localStorage.setItem("piDesktop.theme", themeId);
  renderThemePicker();
}

function applyAccent(accent) {
  const root = document.documentElement.style;
  if (accent && accent.color) {
    root.setProperty("--accent", accent.color);
    root.setProperty("--accent-soft", hexToRgba(accent.color, 0.14));
    root.setProperty("--accent-border", hexToRgba(accent.color, 0.35));
    root.setProperty("--accent-glow", hexToRgba(accent.color, 0.12));
    localStorage.setItem("piDesktop.accent", JSON.stringify(accent));
  } else {
    root.removeProperty("--accent");
    root.removeProperty("--accent-soft");
    root.removeProperty("--accent-border");
    root.removeProperty("--accent-glow");
    localStorage.removeItem("piDesktop.accent");
  }
  renderThemePicker();
}

function renderThemePicker() {
  const currentTheme = getTheme();
  const currentAccent = getAccent();
  els.themeList.innerHTML = THEMES.map(
    (t) =>
      `<div class="theme-row ${t.id === currentTheme ? "active" : ""}" data-theme-id="${t.id}">` +
      `<span class="theme-dot" style="background:${t.dot}"></span><span>${t.name}</span>` +
      `<span class="check">✓</span></div>`
  ).join("");
  els.themeList.querySelectorAll(".theme-row").forEach((el) => {
    el.addEventListener("click", () => applyTheme(el.dataset.themeId));
  });
  els.accentList.innerHTML = ACCENTS.map(
    (a) =>
      `<span class="accent-dot ${currentAccent && currentAccent.id === a.id ? "active" : ""}" ` +
      `data-accent-id="${a.id}" style="background:${a.color}" title="${a.id}"></span>`
  ).join("");
  els.accentList.querySelectorAll(".accent-dot").forEach((el) => {
    el.addEventListener("click", () => {
      const accent = ACCENTS.find((a) => a.id === el.dataset.accentId);
      applyAccent(accent);
    });
  });
}

els.btnTheme.addEventListener("click", (e) => {
  e.stopPropagation();
  renderThemePicker();
  togglePopover(els.themePopover, els.btnTheme);
});
