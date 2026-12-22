"use strict";

// ---------------------------------------------------------------------------
// Desktop themes and wallpaper
// ---------------------------------------------------------------------------

const THEMES = [
  { id: "system", name: "跟随系统", dot: "linear-gradient(135deg, #ffffff 50%, #151517 50%)" },
  { id: "light", name: "浅色", dot: "#ffffff" },
  { id: "dark", name: "深色", dot: "#151517" },
  { id: "onyx", name: "墨黑", dot: "#000000" },
  { id: "ocean", name: "海洋", dot: "#13253a" },
  { id: "forest", name: "森林", dot: "#152218" },
  { id: "sand", name: "暖沙", dot: "#fbf9f4" },
];

const ACCENTS = [
  { id: "blue", color: "#4f8ef7", name: "蓝色" },
  { id: "green", color: "#3fb97f", name: "绿色" },
  { id: "violet", color: "#9b72f0", name: "紫色" },
  { id: "orange", color: "#e8833a", name: "橙色" },
  { id: "pink", color: "#e5689c", name: "粉色" },
  { id: "teal", color: "#2bbbad", name: "青色" },
];

const APPEARANCE_STORAGE_KEY = "piDesktop.appearance";
const MIN_SURFACE_OPACITY = 20;
const CONTENT_SURFACE_RATIO = 0.6;
const MIN_CONTENT_SURFACE_OPACITY = 18;
const MAX_CONTENT_SURFACE_OPACITY = 60;
const CUSTOM_THEME_VARIABLES = [
  "--bg", "--bg-panel", "--bg-sidebar", "--bg-elevated", "--bg-hover",
  "--border", "--border-strong", "--text", "--text-dim", "--text-faint",
  "--accent", "--accent-soft", "--accent-border", "--accent-glow",
  "--green", "--red", "--yellow", "--code-bg", "--tint", "--sheen",
  "--popover-bg", "--diff-add-fg", "--diff-del-fg", "--diff-add-bg", "--diff-del-bg",
];
const WALLPAPER_VARIABLES = [
  "--wallpaper-image", "--wallpaper-size", "--wallpaper-repeat", "--wallpaper-position",
  "--wallpaper-image-opacity", "--wallpaper-blur", "--wallpaper-overlay-opacity",
  "--wallpaper-overlay-rgb", "--wallpaper-surface-opacity", "--wallpaper-content-opacity",
];
const DEFAULT_BACKGROUND = {
  enabled: false,
  immersive: false,
  image: null,
  fit: "cover",
  position: "center",
  imageOpacity: 100,
  blur: 0,
  overlayOpacity: 16,
  surfaceOpacity: 76,
};
const POSITION_OPTIONS = [
  ["top left", "左上"], ["top center", "顶部"], ["top right", "右上"],
  ["center left", "左侧"], ["center", "居中"], ["center right", "右侧"],
  ["bottom left", "左下"], ["bottom center", "底部"], ["bottom right", "右下"],
];
const FIT_OPTIONS = [
  ["cover", "填满"], ["contain", "适应"], ["stretch", "拉伸"], ["tile", "平铺"],
];

function appearanceColor(value) {
  if (typeof value !== "string") return null;
  const match = /^#([0-9a-f]{6}|[0-9a-f]{8})$/i.exec(value.trim());
  return match ? `#${match[1].toLowerCase()}` : null;
}

function appearanceClamp(value, min, max, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.round(Math.min(max, Math.max(min, number))) : fallback;
}

function isWallpaperDataUrl(value) {
  return typeof value === "string" &&
    /^data:image\/(?:png|jpeg|webp);base64,/i.test(value) &&
    !/["'()\s]/.test(value);
}

function normalizeAppearanceState(value) {
  const source = value && typeof value === "object" ? value : {};
  const customThemes = [];
  const seen = new Set();
  for (const raw of Array.isArray(source.customThemes) ? source.customThemes : []) {
    if (!raw || !/^custom-[a-f0-9]{12}$/.test(raw.id || "") || seen.has(raw.id)) continue;
    const colors = {};
    for (const name of CUSTOM_THEME_VARIABLES) {
      const color = appearanceColor(raw.colors && raw.colors[name]);
      if (color) colors[name] = color;
    }
    if (!colors["--bg"] && !colors["--text"]) continue;
    seen.add(raw.id);
    customThemes.push({
      id: raw.id,
      name: String(raw.name || "自定义主题").slice(0, 80),
      base: raw.base === "light" ? "light" : "dark",
      sourceFormat: raw.sourceFormat === "vscode" ? "vscode" : "pi-desktop",
      colors,
    });
  }

  const validIds = new Set([...THEMES.map((theme) => theme.id), ...customThemes.map((theme) => theme.id)]);
  const activeTheme = validIds.has(source.activeTheme) ? source.activeTheme : "system";
  const accentColor = appearanceColor(source.accent && source.accent.color);
  const accent = accentColor
    ? { id: String(source.accent.id || "custom").slice(0, 32), color: accentColor.slice(0, 7) }
    : null;
  const rawBackground = source.background && typeof source.background === "object" ? source.background : {};
  const rawImage = rawBackground.image && typeof rawBackground.image === "object" ? rawBackground.image : null;
  const image = rawImage && typeof rawImage.file === "string"
    ? {
        file: rawImage.file,
        name: String(rawImage.name || rawImage.file).slice(0, 120),
        mime: String(rawImage.mime || ""),
        dataUrl: isWallpaperDataUrl(rawImage.dataUrl) ? rawImage.dataUrl : null,
      }
    : null;
  const fit = FIT_OPTIONS.some(([id]) => id === rawBackground.fit) ? rawBackground.fit : "cover";
  const position = POSITION_OPTIONS.some(([id]) => id === rawBackground.position)
    ? rawBackground.position
    : "center";
  const enabled = Boolean(rawBackground.enabled && image);

  return {
    version: 1,
    configured: source.configured === true,
    activeTheme,
    accent,
    customThemes,
    background: {
      enabled,
      immersive: Boolean(rawBackground.immersive && enabled),
      image,
      fit,
      position,
      imageOpacity: appearanceClamp(rawBackground.imageOpacity, 10, 100, 100),
      blur: appearanceClamp(rawBackground.blur, 0, 32, 0),
      overlayOpacity: appearanceClamp(rawBackground.overlayOpacity, 0, 80, DEFAULT_BACKGROUND.overlayOpacity),
      surfaceOpacity: appearanceClamp(rawBackground.surfaceOpacity, MIN_SURFACE_OPACITY, 100, DEFAULT_BACKGROUND.surfaceOpacity),
    },
  };
}

function loadAppearanceMirror() {
  try {
    const saved = JSON.parse(localStorage.getItem(APPEARANCE_STORAGE_KEY) || "null");
    if (saved) return normalizeAppearanceState(saved);
  } catch {
    // Fall through to the legacy keys.
  }
  let accent = null;
  try { accent = JSON.parse(localStorage.getItem("piDesktop.accent") || "null"); } catch { /* ignore */ }
  return normalizeAppearanceState({
    activeTheme: localStorage.getItem("piDesktop.theme") || "system",
    accent,
  });
}

let appearanceState = loadAppearanceMirror();
let appearanceSaveTimer = null;
let appearanceSaveRevision = 0;

function getTheme() {
  return appearanceState.activeTheme;
}

function getAccent() {
  return appearanceState.accent;
}

function customThemeById(id) {
  return appearanceState.customThemes.find((theme) => theme.id === id) || null;
}

const SYSTEM_DARK_QUERY = typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : null;

/** 「跟随系统」按系统深浅色落到 DSH 的 light / dark 配色；其余主题原样返回。 */
function resolvedThemeId(themeId) {
  if (themeId !== "system") return themeId;
  return SYSTEM_DARK_QUERY && SYSTEM_DARK_QUERY.matches ? "dark" : "light";
}

function activeThemeBase() {
  const custom = customThemeById(appearanceState.activeTheme);
  if (custom) return custom.base;
  const resolved = resolvedThemeId(appearanceState.activeTheme);
  return resolved === "light" || resolved === "sand" ? "light" : "dark";
}

function hexToRgba(hex, alpha) {
  const value = appearanceColor(hex);
  if (!value) return "transparent";
  const r = parseInt(value.slice(1, 3), 16);
  const g = parseInt(value.slice(3, 5), 16);
  const b = parseInt(value.slice(5, 7), 16);
  return `rgba(${r},${g},${b},${alpha})`;
}

function setAccentVariables(style, color, force) {
  if (!appearanceColor(color)) return;
  style.setProperty("--accent", color);
  if (force || !style.getPropertyValue("--accent-soft")) {
    style.setProperty("--accent-soft", hexToRgba(color, 0.14));
  }
  if (force || !style.getPropertyValue("--accent-border")) {
    style.setProperty("--accent-border", hexToRgba(color, 0.35));
  }
  if (force || !style.getPropertyValue("--accent-glow")) {
    style.setProperty("--accent-glow", hexToRgba(color, 0.12));
  }
}

function syncImmersiveMode(wallpaperEnabled) {
  const immersive = Boolean(wallpaperEnabled && appearanceState.background.immersive);
  const root = document.documentElement;
  if (immersive) root.dataset.immersive = "true";
  else delete root.dataset.immersive;
  els.btnImmersive.classList.toggle("hidden", !wallpaperEnabled);
  els.btnImmersive.classList.toggle("active", immersive);
  els.btnImmersive.setAttribute("aria-pressed", immersive ? "true" : "false");
  PiTooltip.setText(els.btnImmersive, immersive ? "退出沉浸模式" : "进入沉浸模式");
  els.btnImmersive.setAttribute("aria-label", immersive ? "退出沉浸模式" : "进入沉浸模式");
}

function contentSurfaceOpacity(surfaceOpacity) {
  return appearanceClamp(
    surfaceOpacity * CONTENT_SURFACE_RATIO,
    MIN_CONTENT_SURFACE_OPACITY,
    MAX_CONTENT_SURFACE_OPACITY,
    DEFAULT_BACKGROUND.surfaceOpacity * CONTENT_SURFACE_RATIO
  );
}

let wallpaperStylesLoaded = false;
function ensureWallpaperStyles() {
  if (wallpaperStylesLoaded) return Promise.resolve();
  if (typeof document === "undefined" || !document.head) return Promise.resolve();
  if (document.querySelector('link[href="styles-wallpaper.css"]')) {
    wallpaperStylesLoaded = true;
    return Promise.resolve();
  }
  wallpaperStylesLoaded = true;
  if (window.LazyPanels && typeof LazyPanels.loadStyle === "function") {
    return LazyPanels.loadStyle("styles-wallpaper.css").catch(() => { wallpaperStylesLoaded = false; });
  }
  return new Promise((resolve) => {
    const link = document.createElement("link");
    link.rel = "stylesheet";
    link.href = "styles-wallpaper.css";
    link.dataset.lazyPanelStyle = "styles-wallpaper.css";
    link.addEventListener("load", resolve, { once: true });
    link.addEventListener("error", () => { wallpaperStylesLoaded = false; resolve(); }, { once: true });
    document.head.appendChild(link);
  });
}

function applyWallpaper() {
  const root = document.documentElement;
  const style = root.style;
  const background = appearanceState.background;
  const enabled = Boolean(background.enabled && background.image && isWallpaperDataUrl(background.image.dataUrl));
  if (!enabled) {
    delete root.dataset.hasBackground;
    for (const name of WALLPAPER_VARIABLES) style.removeProperty(name);
    syncImmersiveMode(false);
    return;
  }

  ensureWallpaperStyles();

  const size = background.fit === "stretch" ? "100% 100%" : background.fit === "tile" ? "auto" : background.fit;
  style.setProperty("--wallpaper-image", `url("${background.image.dataUrl}")`);
  style.setProperty("--wallpaper-size", size);
  style.setProperty("--wallpaper-repeat", background.fit === "tile" ? "repeat" : "no-repeat");
  style.setProperty("--wallpaper-position", background.position);
  style.setProperty("--wallpaper-image-opacity", String(background.imageOpacity / 100));
  style.setProperty("--wallpaper-blur", `${background.blur}px`);
  style.setProperty("--wallpaper-overlay-opacity", String(background.overlayOpacity / 100));
  style.setProperty("--wallpaper-overlay-rgb", activeThemeBase() === "light" ? "255 255 255" : "0 0 0");
  style.setProperty("--wallpaper-surface-opacity", `${background.surfaceOpacity}%`);
  style.setProperty("--wallpaper-content-opacity", `${contentSurfaceOpacity(background.surfaceOpacity)}%`);
  root.dataset.hasBackground = "true";
  syncImmersiveMode(true);
}

if (SYSTEM_DARK_QUERY) {
  SYSTEM_DARK_QUERY.addEventListener("change", () => {
    if (appearanceState.activeTheme === "system") applyAppearance();
  });
}

function applyAppearance() {
  const root = document.documentElement;
  const style = root.style;
  const custom = customThemeById(appearanceState.activeTheme);
  root.dataset.theme = custom ? custom.base : resolvedThemeId(appearanceState.activeTheme);
  if (custom) root.dataset.customTheme = "true";
  else delete root.dataset.customTheme;
  for (const name of CUSTOM_THEME_VARIABLES) style.removeProperty(name);
  if (custom) {
    for (const [name, color] of Object.entries(custom.colors)) style.setProperty(name, color);
    if (custom.colors["--accent"]) setAccentVariables(style, custom.colors["--accent"], false);
  }
  if (appearanceState.accent) setAccentVariables(style, appearanceState.accent.color, true);
  applyWallpaper();
}

function saveAppearanceMirror() {
  try {
    const image = appearanceState.background.image;
    const mirror = {
      ...appearanceState,
      configured: true,
      background: {
        ...appearanceState.background,
        image: image ? { file: image.file, name: image.name, mime: image.mime } : null,
      },
    };
    localStorage.setItem(APPEARANCE_STORAGE_KEY, JSON.stringify(mirror));
    localStorage.setItem("piDesktop.theme", document.documentElement.dataset.theme || "dark");
    if (appearanceState.accent) localStorage.setItem("piDesktop.accent", JSON.stringify(appearanceState.accent));
    else localStorage.removeItem("piDesktop.accent");
  } catch {
    // Persistence in the main process remains authoritative.
  }
}

function appearancePreferences() {
  const background = appearanceState.background;
  return {
    activeTheme: appearanceState.activeTheme,
    accent: appearanceState.accent,
    background: {
      enabled: background.enabled,
      immersive: background.immersive,
      fit: background.fit,
      position: background.position,
      imageOpacity: background.imageOpacity,
      blur: background.blur,
      overlayOpacity: background.overlayOpacity,
      surfaceOpacity: background.surfaceOpacity,
    },
  };
}

function appearanceManagerIsOpen() {
  return !els.appearanceOverlay.classList.contains("hidden");
}

function hydrateAppearance(value, options = {}) {
  const previousImage = appearanceState.background.image;
  const next = normalizeAppearanceState(value);
  if (
    next.background.image && !next.background.image.dataUrl && previousImage &&
    next.background.image.file === previousImage.file && previousImage.dataUrl
  ) {
    next.background.image.dataUrl = previousImage.dataUrl;
  }
  appearanceState = next;
  applyAppearance();
  saveAppearanceMirror();
  renderGeneralThemeCards();
  if (els.themePopover && !els.themePopover.classList.contains("hidden")) renderThemePicker();
  if (options.renderManager !== false && appearanceManagerIsOpen()) renderAppearanceManager();
}

async function persistAppearance(revision) {
  const response = await api.saveAppearance(appearancePreferences());
  if (revision !== appearanceSaveRevision) return;
  if (!response || !response.ok) {
    showErrorToast("外观设置保存失败", response && response.error);
    return;
  }
  hydrateAppearance(response.appearance);
}

function scheduleAppearanceSave(immediate = false) {
  const revision = ++appearanceSaveRevision;
  clearTimeout(appearanceSaveTimer);
  appearanceSaveTimer = setTimeout(() => persistAppearance(revision), immediate ? 0 : 180);
}

function invalidatePendingAppearanceSave() {
  appearanceSaveRevision += 1;
  clearTimeout(appearanceSaveTimer);
  appearanceSaveTimer = null;
}

function updateAppearance(mutator, options = {}) {
  mutator(appearanceState);
  appearanceState = normalizeAppearanceState(appearanceState);
  applyAppearance();
  saveAppearanceMirror();
  if (options.renderPicker !== false) {
    renderGeneralThemeCards();
    if (els.themePopover && !els.themePopover.classList.contains("hidden")) renderThemePicker();
  }
  if (options.renderManager && appearanceManagerIsOpen()) renderAppearanceManager();
  if (options.save !== false) scheduleAppearanceSave(Boolean(options.immediate));
}

async function initializeAppearance(remoteState) {
  if (!remoteState) {
    applyAppearance();
    return;
  }
  if (remoteState.configured === false) {
    const migrated = await api.saveAppearance(appearancePreferences());
    if (migrated && migrated.ok) {
      hydrateAppearance(migrated.appearance, { renderManager: false });
      return;
    }
  }
  hydrateAppearance(remoteState, { renderManager: false });
}

function applyTheme(themeId) {
  updateAppearance((current) => { current.activeTheme = themeId; }, {
    immediate: true,
    renderManager: true,
  });
}

function applyAccent(accent) {
  updateAppearance((current) => { current.accent = accent || null; }, {
    immediate: true,
    renderManager: true,
  });
}

function toggleImmersiveMode() {
  if (!appearanceState.background.enabled || !appearanceState.background.image?.dataUrl) return;
  closeAllPopovers();
  updateAppearance((current) => {
    current.background.immersive = !current.background.immersive;
  }, { immediate: true, renderPicker: false });
}

function themeCheckIcon() {
  return '<svg viewBox="0 0 16 16"><path d="M3.5 8.2l2.8 2.8 6.2-6.2"/></svg>';
}

/** 设置 →「外观与提醒」顶部的三张配色卡片（DSH 外观设置），跟随当前主题选中 */
function renderGeneralThemeCards() {
  const box = document.getElementById("general-theme-cards");
  if (!box) return;
  const current = getTheme();
  for (const card of box.querySelectorAll("[data-theme-choice]")) {
    card.setAttribute("aria-checked", String(card.dataset.themeChoice === current));
  }
}

document.getElementById("general-theme-cards")?.addEventListener("click", (event) => {
  const card = event.target.closest("[data-theme-choice]");
  if (card) applyTheme(card.dataset.themeChoice);
});

function renderThemePicker() {
  renderGeneralThemeCards();
  const currentTheme = getTheme();
  let html = THEMES.map((theme) =>
    `<button class="theme-row ${theme.id === currentTheme ? "active" : ""}" type="button" data-theme-id="${theme.id}">` +
      `<span class="theme-dot" style="background:${theme.dot}"></span><span>${theme.name}</span>` +
      `<span class="check">${themeCheckIcon()}</span></button>`
  ).join("");
  if (appearanceState.customThemes.length) {
    html += '<div class="theme-list-divider"></div><div class="popover-title theme-custom-title">已导入</div>';
    html += appearanceState.customThemes.map((theme) => {
      const dot = theme.colors["--bg"] || (theme.base === "light" ? "#ffffff" : "#161618");
      return `<button class="theme-row ${theme.id === currentTheme ? "active" : ""}" type="button" data-theme-id="${theme.id}" data-tip="${escapeHtml(theme.name)}">` +
        `<span class="theme-dot" style="background:${dot}"></span><span class="theme-row-label">${escapeHtml(theme.name)}</span>` +
        `<span class="check">${themeCheckIcon()}</span></button>`;
    }).join("");
  }
  els.themeList.innerHTML = html;
  els.themeList.querySelectorAll(".theme-row").forEach((row) => {
    row.addEventListener("click", () => applyTheme(row.dataset.themeId));
  });

  const currentAccent = getAccent();
  els.accentList.innerHTML =
    `<button class="accent-reset ${currentAccent ? "" : "active"}" type="button" data-tip="跟随主题" aria-label="跟随主题">` +
      '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="5.2"/><path d="M4.3 11.7l7.4-7.4"/></svg></button>' +
    ACCENTS.map((accent) =>
      `<button class="accent-dot ${currentAccent && currentAccent.id === accent.id ? "active" : ""}" type="button" ` +
      `data-accent-id="${accent.id}" style="background:${accent.color}" data-tip="${accent.name}" aria-label="${accent.name}"></button>`
    ).join("");
  els.accentList.querySelector(".accent-reset").addEventListener("click", () => applyAccent(null));
  els.accentList.querySelectorAll(".accent-dot").forEach((dot) => {
    dot.addEventListener("click", () => applyAccent(ACCENTS.find((accent) => accent.id === dot.dataset.accentId)));
  });
}

function appearanceRange(id, label, value, min, max, suffix, disabled) {
  return `<label class="appearance-range" for="${id}">` +
    `<span>${label}</span><output id="${id}-value">${value}${suffix}</output>` +
    `<input id="${id}" type="range" min="${min}" max="${max}" value="${value}"${disabled ? " disabled" : ""}></label>`;
}

function renderAppearanceManager() {
  if (typeof window !== "undefined" && window.UiSelect) window.UiSelect.bind(els.appearanceModal);
  const background = appearanceState.background;
  const hasImage = Boolean(background.image && background.image.dataUrl);
  const customThemes = appearanceState.customThemes.map((theme) => {
    const palette = ["--bg", "--bg-panel", "--text", "--accent"]
      .map((name) => theme.colors[name])
      .filter(Boolean)
      .slice(0, 4);
    return `<div class="appearance-theme-row ${theme.id === appearanceState.activeTheme ? "active" : ""}">` +
      `<button class="appearance-theme-select" type="button" data-theme-select="${theme.id}">` +
        `<span class="appearance-theme-palette">${palette.map((color) => `<i style="background:${color}"></i>`).join("")}</span>` +
        `<span class="appearance-theme-copy"><b>${escapeHtml(theme.name)}</b><small>${theme.sourceFormat === "vscode" ? "VS Code" : "PI Desktop"}</small></span>` +
        `<span class="appearance-theme-check">${themeCheckIcon()}</span></button>` +
      `<button class="appearance-icon danger" type="button" data-theme-delete="${theme.id}" data-tip="删除主题" aria-label="删除 ${escapeHtml(theme.name)}">` +
        '<svg viewBox="0 0 16 16"><path d="M3 4.5h10M6 2.5h4M5 6.5v5M8 6.5v5M11 6.5v5M4 4.5l.6 9h6.8l.6-9"/></svg></button></div>';
  }).join("");
  const disabled = hasImage ? "" : " disabled";
  const controlsClass = hasImage ? "" : " is-disabled";

  els.appearanceModal.innerHTML =
    `<div class="appearance-head"><div><h3>主题与背景</h3><div class="appearance-current">${escapeHtml((customThemeById(appearanceState.activeTheme) || THEMES.find((theme) => theme.id === appearanceState.activeTheme) || THEMES[0]).name)}</div></div>` +
      `<button id="appearance-close" class="ui-dialog-close" type="button" aria-label="关闭">` +
        '<svg viewBox="0 0 16 16"><path d="M4 4l8 8M12 4l-8 8"/></svg></button></div>' +
    `<div class="appearance-body">` +
      `<section class="appearance-section"><div class="appearance-section-head"><h4>主题文件</h4>` +
        `<button id="appearance-import-theme" class="btn appearance-action" type="button">` +
          '<svg viewBox="0 0 16 16"><path d="M8 11V2.8M4.8 6L8 2.8 11.2 6"/><path d="M3 10.5v2.7h10v-2.7"/></svg><span>导入</span></button></div>' +
        `<input id="appearance-theme-file" class="appearance-file-input" type="file" accept=".json,.jsonc,application/json">` +
        (customThemes ? `<div class="appearance-theme-list">${customThemes}</div>` : '<div class="appearance-empty">尚未导入主题</div>') +
      `</section>` +
      `<section class="appearance-section wallpaper-section"><div class="appearance-section-head"><h4>背景图片</h4>` +
        `<label class="appearance-switch ${hasImage ? "" : "is-disabled"}" data-tip="启用背景图片">` +
          `<input id="appearance-background-enabled" type="checkbox" ${background.enabled ? "checked" : ""}${disabled}><span></span></label></div>` +
        `<input id="appearance-background-file" class="appearance-file-input" type="file" accept="image/png,image/jpeg,image/webp,.png,.jpg,.jpeg,.webp">` +
        (hasImage
          ? `<div id="appearance-wallpaper-preview" class="appearance-wallpaper-preview"><div class="appearance-preview-image"></div><div class="appearance-preview-shell"><i></i><span></span><span></span></div></div>` +
            `<div class="appearance-file-row"><span data-tip="${escapeHtml(background.image.name)}">${escapeHtml(background.image.name)}</span>` +
              `<div><button id="appearance-change-background" class="btn appearance-action" type="button">更换</button>` +
              `<button id="appearance-clear-background" class="btn appearance-action danger" type="button">清除</button></div></div>`
          : `<button id="appearance-pick-background" class="appearance-drop-zone" type="button">` +
              '<svg viewBox="0 0 24 24"><rect x="3" y="4" width="18" height="16" rx="2"/><circle cx="9" cy="9" r="1.5"/><path d="M4 17l5-5 3.5 3.5 2-2L20 19"/></svg><span>选择背景图片</span></button>') +
        `<div class="appearance-controls${controlsClass}">` +
          `<div class="appearance-field"><span class="appearance-label">填充</span><div class="appearance-segmented" role="group" aria-label="背景填充方式">` +
            FIT_OPTIONS.map(([id, label]) => `<button type="button" data-background-fit="${id}" class="${background.fit === id ? "active" : ""}"${disabled}>${label}</button>`).join("") +
          `</div></div>` +
          `<label class="appearance-field"><span class="appearance-label">位置</span>` +
            UiSelect.markup({
              className: "appearance-select",
              inputId: "appearance-background-position",
              name: "appearance-background-position",
              value: background.position,
              valueTip: true,
              disabled: !!disabled,
              options: POSITION_OPTIONS.map(([id, label]) => ({ value: id, label })),
            }) +
          `</label>` +
          `${appearanceRange("appearance-image-opacity", "图片强度", background.imageOpacity, 10, 100, "%", !hasImage)}` +
          `${appearanceRange("appearance-blur", "模糊", background.blur, 0, 32, "px", !hasImage)}` +
          `${appearanceRange("appearance-overlay-opacity", "遮罩", background.overlayOpacity, 0, 80, "%", !hasImage)}` +
          `${appearanceRange("appearance-surface-opacity", "面板", background.surfaceOpacity, MIN_SURFACE_OPACITY, 100, "%", !hasImage)}` +
        `</div>` +
      `</section>` +
    `</div>` +
    `<div class="appearance-footer"><button id="appearance-reset" class="btn" type="button">恢复默认</button>` +
      `<button id="appearance-done" class="btn btn-send" type="button">完成</button></div>`;

  syncWallpaperPreview();
  bindAppearanceManager();
}

function syncWallpaperPreview() {
  const preview = els.appearanceModal.querySelector(".appearance-preview-image");
  const image = appearanceState.background.image;
  if (!preview || !image || !image.dataUrl) return;
  const background = appearanceState.background;
  preview.style.backgroundImage = `url("${image.dataUrl}")`;
  preview.style.backgroundSize = background.fit === "stretch" ? "100% 100%" : background.fit === "tile" ? "auto" : background.fit;
  preview.style.backgroundRepeat = background.fit === "tile" ? "repeat" : "no-repeat";
  preview.style.backgroundPosition = background.position;
  preview.style.opacity = String(background.imageOpacity / 100);
  preview.style.filter = `blur(${background.blur / 3}px)`;
}

function closeAppearanceManager() {
  els.appearanceOverlay.classList.add("hidden");
}

async function openAppearanceManager() {
  closeAllPopovers();
  const tasks = [ensureWallpaperStyles()];
  if (window.LazyPanels && typeof LazyPanels.loadStyle === "function") {
    tasks.push(LazyPanels.loadStyle("styles-appearance.css").catch(() => {}));
  }
  await Promise.all(tasks);
  renderAppearanceManager();
  els.appearanceOverlay.classList.remove("hidden");
}

async function importAppearanceThemeFile(file) {
  invalidatePendingAppearanceSave();
  try {
    els.appearanceModal.classList.add("is-busy");
    if (!file || file.size > 512 * 1024) throw new Error("主题文件不能超过 512KB");
    const response = await api.importAppearanceThemeData({ name: file.name, text: await file.text() });
    if (!response || !response.ok) throw new Error(response && response.error || "主题导入失败");
    hydrateAppearance(response.appearance);
    toast(`已导入主题「${customThemeById(appearanceState.activeTheme).name}」`, "success");
  } catch (error) {
    scheduleAppearanceSave(true);
    showErrorToast("主题导入失败", error.message);
  } finally {
    els.appearanceModal.classList.remove("is-busy");
  }
}

async function importBackgroundFile(file) {
  invalidatePendingAppearanceSave();
  try {
    els.appearanceModal.classList.add("is-busy");
    let response;
    if (file) {
      if (!/^image\/(?:png|jpeg|webp)$/i.test(file.type) || file.size > 25 * 1024 * 1024) {
        throw new Error("背景图片仅支持不超过 25MB 的 PNG、JPEG 或 WebP");
      }
      const dataUrl = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error || new Error("背景图片读取失败"));
        reader.readAsDataURL(file);
      });
      response = await api.importBackgroundImageData({ name: file.name, dataUrl });
    } else {
      response = await api.importBackgroundImage();
    }
    if (response && response.canceled) return;
    if (!response || !response.ok) throw new Error(response && response.error || "背景图片导入失败");
    hydrateAppearance(response.appearance);
    toast("背景图片已应用", "success");
  } catch (error) {
    scheduleAppearanceSave(true);
    showErrorToast("背景图片导入失败", error.message);
  } finally {
    els.appearanceModal.classList.remove("is-busy");
  }
}

function bindRange(id, property, suffix) {
  const input = els.appearanceModal.querySelector(`#${id}`);
  if (!input || input.disabled) return;
  input.addEventListener("input", () => {
    const value = Number(input.value);
    const output = els.appearanceModal.querySelector(`#${id}-value`);
    if (output) output.textContent = `${value}${suffix}`;
    updateAppearance((current) => { current.background[property] = value; }, { renderPicker: false });
    syncWallpaperPreview();
  });
}

function bindAppearanceManager() {
  const modal = els.appearanceModal;
  modal.querySelector("#appearance-close").addEventListener("click", closeAppearanceManager);
  modal.querySelector("#appearance-done").addEventListener("click", closeAppearanceManager);
  els.appearanceOverlay.onclick = (event) => {
    if (event.target === els.appearanceOverlay) closeAppearanceManager();
  };

  const themeInput = modal.querySelector("#appearance-theme-file");
  modal.querySelector("#appearance-import-theme").addEventListener("click", () => themeInput.click());
  themeInput.addEventListener("change", () => {
    if (themeInput.files[0]) importAppearanceThemeFile(themeInput.files[0]);
    themeInput.value = "";
  });
  modal.querySelectorAll("[data-theme-select]").forEach((button) => {
    button.addEventListener("click", () => applyTheme(button.dataset.themeSelect));
  });
  modal.querySelectorAll("[data-theme-delete]").forEach((button) => {
    button.addEventListener("click", async () => {
      const theme = customThemeById(button.dataset.themeDelete);
      if (!theme || !await confirmDialog({
        title: "删除主题",
        message: `确定删除「${theme.name}」吗？`,
        okText: "删除",
        danger: true,
      })) return;
      invalidatePendingAppearanceSave();
      const response = await api.deleteAppearanceTheme(theme.id);
      if (!response || !response.ok) {
        scheduleAppearanceSave(true);
        return showErrorToast("主题删除失败", response && response.error);
      }
      hydrateAppearance(response.appearance);
      toast("主题已删除", "success");
    });
  });

  const backgroundInput = modal.querySelector("#appearance-background-file");
  for (const id of ["appearance-pick-background", "appearance-change-background"]) {
    const button = modal.querySelector(`#${id}`);
    if (button) button.addEventListener("click", () => backgroundInput.click());
  }
  backgroundInput.addEventListener("change", () => {
    if (backgroundInput.files[0]) importBackgroundFile(backgroundInput.files[0]);
    backgroundInput.value = "";
  });
  const dropTarget = modal.querySelector("#appearance-wallpaper-preview, .appearance-drop-zone");
  if (dropTarget) {
    for (const type of ["dragenter", "dragover"]) {
      dropTarget.addEventListener(type, (event) => {
        event.preventDefault();
        event.stopPropagation();
        dropTarget.classList.add("is-dragging");
      });
    }
    dropTarget.addEventListener("dragleave", () => dropTarget.classList.remove("is-dragging"));
    dropTarget.addEventListener("drop", (event) => {
      event.preventDefault();
      event.stopPropagation();
      dropTarget.classList.remove("is-dragging");
      const file = event.dataTransfer.files[0];
      if (file) importBackgroundFile(file);
    });
  }

  const enabled = modal.querySelector("#appearance-background-enabled");
  enabled.addEventListener("change", () => {
    updateAppearance((current) => { current.background.enabled = enabled.checked; }, {
      immediate: true,
      renderManager: true,
    });
  });
  modal.querySelectorAll("[data-background-fit]").forEach((button) => {
    button.addEventListener("click", () => {
      updateAppearance((current) => { current.background.fit = button.dataset.backgroundFit; }, {
        immediate: true,
        renderManager: true,
      });
    });
  });
  const position = modal.querySelector("#appearance-background-position");
  if (position) position.addEventListener("change", () => {
    updateAppearance((current) => { current.background.position = position.value; }, { immediate: true, renderPicker: false });
    syncWallpaperPreview();
  });
  bindRange("appearance-image-opacity", "imageOpacity", "%");
  bindRange("appearance-blur", "blur", "px");
  bindRange("appearance-overlay-opacity", "overlayOpacity", "%");
  bindRange("appearance-surface-opacity", "surfaceOpacity", "%");

  const clear = modal.querySelector("#appearance-clear-background");
  if (clear) clear.addEventListener("click", async () => {
    if (!await confirmDialog({ title: "清除背景", message: "确定移除当前背景图片吗？", okText: "清除", danger: true })) return;
    invalidatePendingAppearanceSave();
    const response = await api.clearBackgroundImage();
    if (!response || !response.ok) {
      scheduleAppearanceSave(true);
      return showErrorToast("背景清除失败", response && response.error);
    }
    hydrateAppearance(response.appearance);
  });

  modal.querySelector("#appearance-reset").addEventListener("click", async () => {
    if (!await confirmDialog({ title: "恢复默认外观", message: "主题、强调色和背景设置将恢复默认。已导入主题仍会保留。", okText: "恢复" })) return;
    invalidatePendingAppearanceSave();
    let response = appearanceState.background.image ? await api.clearBackgroundImage() : { ok: true, appearance: appearanceState };
    if (!response || !response.ok) {
      scheduleAppearanceSave(true);
      return showErrorToast("恢复默认失败", response && response.error);
    }
    hydrateAppearance(response.appearance);
    updateAppearance((current) => {
      current.activeTheme = "dark";
      current.accent = null;
      current.background = { ...DEFAULT_BACKGROUND, image: current.background.image };
    }, { immediate: true, renderManager: true });
  });
}

els.appearanceManage.addEventListener("click", openAppearanceManager);
els.btnImmersive.addEventListener("click", toggleImmersiveMode);
els.btnTheme.addEventListener("click", (event) => {
  event.stopPropagation();
  ensureWallpaperStyles();
  const rect = els.btnTheme.getBoundingClientRect();
  renderThemePicker();
  togglePopover(els.themePopover, els.btnTheme);
  if (!els.themePopover.classList.contains("hidden")) {
    const width = 224;
    const left = Math.max(8, Math.min(window.innerWidth - width - 8, rect.left - width - 8));
    const top = Math.max(48, Math.min(window.innerHeight - els.themePopover.offsetHeight - 8, rect.top || 48));
    els.themePopover.style.left = `${left}px`;
    els.themePopover.style.top = `${top}px`;
    els.themePopover.style.right = "auto";
  }
});

applyAppearance();
renderGeneralThemeCards();
