"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const MAX_THEME_BYTES = 512 * 1024;
const MAX_BACKGROUND_BYTES = 25 * 1024 * 1024;
const MAX_IMAGE_DIMENSION = 8192;
const MAX_IMAGE_PIXELS = 40 * 1024 * 1024;
const MAX_CUSTOM_THEMES = 32;
const MIN_SURFACE_OPACITY = 20;
const BUILTIN_THEME_IDS = new Set(["dark", "light", "onyx", "ocean", "forest", "sand"]);

const THEME_VARIABLES = new Set([
  "--bg",
  "--bg-panel",
  "--bg-sidebar",
  "--bg-elevated",
  "--bg-hover",
  "--border",
  "--border-strong",
  "--text",
  "--text-dim",
  "--text-faint",
  "--accent",
  "--accent-soft",
  "--accent-border",
  "--accent-glow",
  "--green",
  "--red",
  "--yellow",
  "--code-bg",
  "--tint",
  "--sheen",
  "--popover-bg",
  "--diff-add-fg",
  "--diff-del-fg",
  "--diff-add-bg",
  "--diff-del-bg",
]);

const NATIVE_COLOR_MAP = {
  background: "--bg",
  panelBackground: "--bg-panel",
  sidebarBackground: "--bg-sidebar",
  elevatedBackground: "--bg-elevated",
  hoverBackground: "--bg-hover",
  border: "--border",
  borderStrong: "--border-strong",
  text: "--text",
  textMuted: "--text-dim",
  textFaint: "--text-faint",
  accent: "--accent",
  accentSoft: "--accent-soft",
  accentBorder: "--accent-border",
  accentGlow: "--accent-glow",
  success: "--green",
  danger: "--red",
  warning: "--yellow",
  codeBackground: "--code-bg",
  tint: "--tint",
  sheen: "--sheen",
  popoverBackground: "--popover-bg",
  diffAdded: "--diff-add-fg",
  diffRemoved: "--diff-del-fg",
  diffAddedBackground: "--diff-add-bg",
  diffRemovedBackground: "--diff-del-bg",
};

const VSCODE_COLOR_MAP = {
  "--bg": ["editor.background"],
  "--bg-panel": ["sideBar.background", "activityBar.background", "panel.background"],
  "--bg-sidebar": ["sideBar.background", "activityBar.background"],
  "--bg-elevated": ["editorWidget.background", "dropdown.background", "input.background"],
  "--bg-hover": ["list.hoverBackground", "list.inactiveSelectionBackground"],
  "--border": ["editorGroup.border", "panel.border", "sideBar.border", "contrastBorder"],
  "--border-strong": ["focusBorder", "contrastActiveBorder"],
  "--text": ["editor.foreground", "foreground"],
  "--text-dim": ["descriptionForeground", "sideBar.foreground", "activityBar.foreground"],
  "--text-faint": ["disabledForeground", "list.deemphasizedForeground", "activityBar.inactiveForeground"],
  "--accent": ["focusBorder", "button.background", "textLink.foreground"],
  "--green": ["gitDecoration.addedResourceForeground", "testing.iconPassed"],
  "--red": ["errorForeground", "gitDecoration.deletedResourceForeground", "editorError.foreground"],
  "--yellow": ["editorWarning.foreground", "gitDecoration.modifiedResourceForeground"],
  "--code-bg": ["textCodeBlock.background", "editor.background"],
  "--popover-bg": ["editorWidget.background", "menu.background", "dropdown.background"],
  "--diff-add-fg": ["gitDecoration.addedResourceForeground"],
  "--diff-del-fg": ["gitDecoration.deletedResourceForeground"],
  "--diff-add-bg": ["diffEditor.insertedTextBackground", "diffEditor.insertedLineBackground"],
  "--diff-del-bg": ["diffEditor.removedTextBackground", "diffEditor.removedLineBackground"],
};

const DEFAULT_BACKGROUND = Object.freeze({
  enabled: false,
  immersive: false,
  image: null,
  fit: "cover",
  position: "center",
  imageOpacity: 100,
  blur: 0,
  overlayOpacity: 16,
  surfaceOpacity: 76,
});

const DEFAULT_APPEARANCE = Object.freeze({
  version: 1,
  activeTheme: "dark",
  accent: null,
  customThemes: [],
  background: DEFAULT_BACKGROUND,
});

function isRecord(value) {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function clampNumber(value, min, max, fallback) {
  const number = Number(value);
  if (!Number.isFinite(number)) return fallback;
  return Math.round(Math.min(max, Math.max(min, number)));
}

function cleanLabel(value, fallback, max = 80) {
  const text = typeof value === "string" ? value.trim().replace(/[\u0000-\u001f]/g, "") : "";
  return (text || fallback).slice(0, max);
}

function normalizeHexColor(value) {
  if (typeof value !== "string") return null;
  const color = value.trim();
  const short = /^#([0-9a-f]{3,4})$/i.exec(color);
  if (short) return `#${[...short[1]].map((part) => part + part).join("").toLowerCase()}`;
  const full = /^#([0-9a-f]{6}|[0-9a-f]{8})$/i.exec(color);
  return full ? `#${full[1].toLowerCase()}` : null;
}

function parseJsonc(source) {
  if (typeof source !== "string") throw new TypeError("主题文件内容必须是文本");
  const input = source.replace(/^\uFEFF/, "");
  let stripped = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < input.length; index += 1) {
    const char = input[index];
    const next = input[index + 1];
    if (inString) {
      stripped += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      stripped += char;
      continue;
    }
    if (char === "/" && next === "/") {
      index += 2;
      while (index < input.length && input[index] !== "\n" && input[index] !== "\r") index += 1;
      if (index < input.length) stripped += input[index];
      continue;
    }
    if (char === "/" && next === "*") {
      const end = input.indexOf("*/", index + 2);
      if (end < 0) throw new SyntaxError("主题文件包含未闭合的注释");
      const comment = input.slice(index, end + 2);
      stripped += comment.replace(/[^\n\r]/g, " ");
      index = end + 1;
      continue;
    }
    stripped += char;
  }

  let normalized = "";
  inString = false;
  escaped = false;
  for (let index = 0; index < stripped.length; index += 1) {
    const char = stripped[index];
    if (inString) {
      normalized += char;
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
      normalized += char;
      continue;
    }
    if (char === ",") {
      let nextIndex = index + 1;
      while (nextIndex < stripped.length && /\s/.test(stripped[nextIndex])) nextIndex += 1;
      if (stripped[nextIndex] === "}" || stripped[nextIndex] === "]") continue;
    }
    normalized += char;
  }

  try {
    return JSON.parse(normalized);
  } catch (error) {
    throw new SyntaxError(`主题文件不是有效的 JSON/JSONC：${error.message}`);
  }
}

function baseThemeFrom(value) {
  return /light/i.test(String(value || "")) ? "light" : "dark";
}

function themeId(theme) {
  const canonical = JSON.stringify({ name: theme.name, base: theme.base, colors: theme.colors });
  return `custom-${crypto.createHash("sha256").update(canonical).digest("hex").slice(0, 12)}`;
}

function sanitizeTheme(theme) {
  if (!isRecord(theme) || !isRecord(theme.colors)) return null;
  const colors = {};
  for (const variable of THEME_VARIABLES) {
    const color = normalizeHexColor(theme.colors[variable]);
    if (color) colors[variable] = color;
  }
  if (!colors["--bg"] && !colors["--text"]) return null;
  const sanitized = {
    name: cleanLabel(theme.name, "自定义主题"),
    base: baseThemeFrom(theme.base),
    sourceFormat: theme.sourceFormat === "vscode" ? "vscode" : "pi-desktop",
    colors,
  };
  sanitized.id = themeId(sanitized);
  return sanitized;
}

function normalizeTheme(document, fallbackName = "自定义主题") {
  if (!isRecord(document)) throw new TypeError("主题文件根节点必须是对象");
  const nested = isRecord(document.piDesktop) ? document.piDesktop : null;
  const source = nested ? { ...document, ...nested } : document;
  const colorSource = isRecord(source.colors)
    ? source.colors
    : isRecord(source.workbenchColorCustomizations)
      ? source.workbenchColorCustomizations
      : null;
  if (!colorSource) throw new TypeError("主题文件缺少 colors 对象");

  const colors = {};
  for (const [key, value] of Object.entries(colorSource)) {
    const variable = THEME_VARIABLES.has(key) ? key : NATIVE_COLOR_MAP[key];
    const color = variable && normalizeHexColor(value);
    if (color) colors[variable] = color;
  }

  let mappedVsCodeColor = false;
  for (const [variable, candidates] of Object.entries(VSCODE_COLOR_MAP)) {
    if (colors[variable]) continue;
    const candidate = candidates.map((key) => normalizeHexColor(colorSource[key])).find(Boolean);
    if (candidate) {
      colors[variable] = candidate;
      mappedVsCodeColor = true;
    }
  }

  if (!colors["--bg"] && !colors["--text"]) {
    throw new TypeError("主题中没有可识别的背景色或文字色");
  }
  const theme = sanitizeTheme({
    name: source.name || document.name || fallbackName,
    base: source.base || source.type || document.type,
    sourceFormat: mappedVsCodeColor || Object.keys(colorSource).some((key) => key.includes("."))
      ? "vscode"
      : "pi-desktop",
    colors,
  });
  if (!theme) throw new TypeError("主题中没有有效颜色");
  return theme;
}

function sanitizeImageMeta(value) {
  if (!isRecord(value)) return null;
  const file = typeof value.file === "string" ? path.basename(value.file) : "";
  const mime = ["image/png", "image/jpeg", "image/webp"].includes(value.mime) ? value.mime : "";
  if (!/^background-[a-f0-9]{16}\.(?:png|jpg|webp)$/.test(file) || !mime) return null;
  const width = clampNumber(value.width, 1, MAX_IMAGE_DIMENSION, 1);
  const height = clampNumber(value.height, 1, MAX_IMAGE_DIMENSION, 1);
  return { file, name: cleanLabel(value.name, file, 120), mime, width, height };
}

function sanitizeAppearance(value) {
  const source = isRecord(value) ? value : {};
  const byId = new Map();
  if (Array.isArray(source.customThemes)) {
    for (const rawTheme of source.customThemes.slice(0, MAX_CUSTOM_THEMES)) {
      const theme = sanitizeTheme(rawTheme);
      if (theme) byId.set(theme.id, theme);
    }
  }
  const customThemes = [...byId.values()];
  const validThemeIds = new Set([...BUILTIN_THEME_IDS, ...customThemes.map((theme) => theme.id)]);
  const activeTheme = validThemeIds.has(source.activeTheme) ? source.activeTheme : "dark";
  const accentColor = normalizeHexColor(source.accent && source.accent.color);
  const accent = accentColor
    ? { id: cleanLabel(source.accent.id, "custom", 32), color: accentColor }
    : null;
  const rawBackground = isRecord(source.background) ? source.background : {};
  const image = sanitizeImageMeta(rawBackground.image);
  const fit = ["cover", "contain", "stretch", "tile"].includes(rawBackground.fit)
    ? rawBackground.fit
    : DEFAULT_BACKGROUND.fit;
  const position = [
    "top left", "top center", "top right",
    "center left", "center", "center right",
    "bottom left", "bottom center", "bottom right",
  ].includes(rawBackground.position) ? rawBackground.position : DEFAULT_BACKGROUND.position;
  const enabled = Boolean(rawBackground.enabled && image);

  return {
    version: 1,
    activeTheme,
    accent,
    customThemes,
    background: {
      enabled,
      immersive: Boolean(rawBackground.immersive && enabled),
      image,
      fit,
      position,
      imageOpacity: clampNumber(rawBackground.imageOpacity, 10, 100, DEFAULT_BACKGROUND.imageOpacity),
      blur: clampNumber(rawBackground.blur, 0, 32, DEFAULT_BACKGROUND.blur),
      overlayOpacity: clampNumber(rawBackground.overlayOpacity, 0, 80, DEFAULT_BACKGROUND.overlayOpacity),
      surfaceOpacity: clampNumber(rawBackground.surfaceOpacity, MIN_SURFACE_OPACITY, 100, DEFAULT_BACKGROUND.surfaceOpacity),
    },
  };
}

function pngDimensions(buffer) {
  if (buffer.length < 29 || buffer.readUInt32BE(8) !== 13 || buffer.toString("ascii", 12, 16) !== "IHDR") return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

function jpegDimensions(buffer) {
  const startOfFrame = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);
  let offset = 2;
  while (offset + 4 <= buffer.length) {
    if (buffer[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
    const marker = buffer[offset++];
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd9 || marker === 0xda || offset + 2 > buffer.length) break;
    const length = buffer.readUInt16BE(offset);
    if (length < 2 || offset + length > buffer.length) return null;
    if (startOfFrame.has(marker) && length >= 7) {
      return { width: buffer.readUInt16BE(offset + 5), height: buffer.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
  return null;
}

function webpDimensions(buffer) {
  let offset = 12;
  while (offset + 8 <= buffer.length) {
    const type = buffer.toString("ascii", offset, offset + 4);
    const size = buffer.readUInt32LE(offset + 4);
    const data = offset + 8;
    if (data + size > buffer.length) return null;
    if (type === "VP8X" && size >= 10) {
      return {
        width: 1 + buffer.readUIntLE(data + 4, 3),
        height: 1 + buffer.readUIntLE(data + 7, 3),
      };
    }
    if (type === "VP8L" && size >= 5 && buffer[data] === 0x2f) {
      const b1 = buffer[data + 1];
      const b2 = buffer[data + 2];
      const b3 = buffer[data + 3];
      const b4 = buffer[data + 4];
      return {
        width: 1 + b1 + ((b2 & 0x3f) << 8),
        height: 1 + (b2 >> 6) + (b3 << 2) + ((b4 & 0x0f) << 10),
      };
    }
    if (
      type === "VP8 " && size >= 10 && buffer[data + 3] === 0x9d &&
      buffer[data + 4] === 0x01 && buffer[data + 5] === 0x2a
    ) {
      return {
        width: buffer.readUInt16LE(data + 6) & 0x3fff,
        height: buffer.readUInt16LE(data + 8) & 0x3fff,
      };
    }
    offset = data + size + (size % 2);
  }
  return null;
}

function validImageInfo(mime, extension, dimensions) {
  if (!dimensions) return null;
  const { width, height } = dimensions;
  if (
    !Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 ||
    width > MAX_IMAGE_DIMENSION || height > MAX_IMAGE_DIMENSION || width * height > MAX_IMAGE_PIXELS
  ) return null;
  return { mime, extension, width, height };
}

function detectImage(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) {
    return validImageInfo("image/png", "png", pngDimensions(buffer));
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return validImageInfo("image/jpeg", "jpg", jpegDimensions(buffer));
  }
  if (buffer.toString("ascii", 0, 4) === "RIFF" && buffer.toString("ascii", 8, 12) === "WEBP") {
    return validImageInfo("image/webp", "webp", webpDimensions(buffer));
  }
  return null;
}

class AppearanceStore {
  constructor({ configStore, assetDir }) {
    if (!configStore || typeof configStore.read !== "function" || typeof configStore.update !== "function") {
      throw new TypeError("AppearanceStore requires an AppConfigStore-compatible configStore");
    }
    this.configStore = configStore;
    this.assetDir = path.resolve(assetDir);
    this.imageCache = null;
  }

  readPersisted() {
    return sanitizeAppearance(this.configStore.read().appearance);
  }

  persist(state) {
    const sanitized = sanitizeAppearance(state);
    this.configStore.update((config) => {
      config.appearance = sanitized;
    });
    const written = this.configStore.read().appearance;
    if (!isRecord(written) || JSON.stringify(sanitizeAppearance(written)) !== JSON.stringify(sanitized)) {
      throw new Error("外观设置无法写入应用配置目录");
    }
    return sanitized;
  }

  imagePath(image) {
    const meta = sanitizeImageMeta(image);
    return meta ? path.join(this.assetDir, meta.file) : null;
  }

  getState(options = {}) {
    const includeImageData = options.includeImageData !== false;
    const config = this.configStore.read();
    const configured = isRecord(config.appearance) && config.appearance.version === 1;
    const state = sanitizeAppearance(config.appearance);
    const imagePath = this.imagePath(state.background.image);
    if (imagePath && includeImageData) {
      try {
        const stat = fs.statSync(imagePath);
        let dataUrl;
        if (
          this.imageCache && this.imageCache.file === state.background.image.file &&
          this.imageCache.size === stat.size && this.imageCache.mtimeMs === stat.mtimeMs
        ) {
          dataUrl = this.imageCache.dataUrl;
        } else {
          const buffer = fs.readFileSync(imagePath);
          if (buffer.length > MAX_BACKGROUND_BYTES || !detectImage(buffer)) throw new Error("invalid image");
          dataUrl = `data:${state.background.image.mime};base64,${buffer.toString("base64")}`;
          this.imageCache = { file: state.background.image.file, size: stat.size, mtimeMs: stat.mtimeMs, dataUrl };
        }
        state.background.image = { ...state.background.image, dataUrl };
      } catch {
        this.imageCache = null;
        state.background.image = null;
        state.background.enabled = false;
      }
    }
    return { ...state, configured };
  }

  updatePreferences(preferences) {
    const current = this.readPersisted();
    const input = isRecord(preferences) ? preferences : {};
    const rawBackground = isRecord(input.background) ? input.background : {};
    const next = {
      ...current,
      activeTheme: typeof input.activeTheme === "string" ? input.activeTheme : current.activeTheme,
      accent: Object.prototype.hasOwnProperty.call(input, "accent") ? input.accent : current.accent,
      background: {
        ...current.background,
        ...rawBackground,
        image: current.background.image,
      },
      customThemes: current.customThemes,
    };
    this.persist(next);
    return this.getState({ includeImageData: false });
  }

  importTheme(filePath) {
    if (typeof filePath !== "string" || !filePath) throw new TypeError("主题文件路径无效");
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new TypeError("选择的主题不是文件");
    if (stat.size > MAX_THEME_BYTES) throw new RangeError("主题文件过大（上限 512KB）");
    return this.importThemeText(fs.readFileSync(filePath, "utf8"), path.basename(filePath));
  }

  importThemeText(text, originalName) {
    if (typeof text !== "string") throw new TypeError("主题文件内容无效");
    if (Buffer.byteLength(text, "utf8") > MAX_THEME_BYTES) throw new RangeError("主题文件过大（上限 512KB）");
    const document = parseJsonc(text);
    const fallbackName = path.basename(String(originalName || "theme")).replace(/\.(?:jsonc?|code-workspace)$/i, "");
    const theme = normalizeTheme(document, fallbackName);
    const current = this.readPersisted();
    current.customThemes = [theme, ...current.customThemes.filter((item) => item.id !== theme.id)]
      .slice(0, MAX_CUSTOM_THEMES);
    current.activeTheme = theme.id;
    this.persist(current);
    return this.getState();
  }

  deleteTheme(id) {
    const current = this.readPersisted();
    current.customThemes = current.customThemes.filter((theme) => theme.id !== id);
    if (current.activeTheme === id) current.activeTheme = "dark";
    this.persist(current);
    return this.getState();
  }

  importBackground(filePath) {
    if (typeof filePath !== "string" || !filePath) throw new TypeError("背景图片路径无效");
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) throw new TypeError("选择的背景不是文件");
    if (stat.size > MAX_BACKGROUND_BYTES) throw new RangeError("背景图片过大（上限 25MB）");
    return this.importBackgroundBuffer(fs.readFileSync(filePath), path.basename(filePath));
  }

  importBackgroundBuffer(buffer, originalName) {
    if (!Buffer.isBuffer(buffer)) throw new TypeError("背景图片内容无效");
    if (buffer.length > MAX_BACKGROUND_BYTES) throw new RangeError("背景图片过大（上限 25MB）");
    const detected = detectImage(buffer);
    if (!detected) {
      throw new TypeError("图片无效；仅支持不超过 8192px、4000 万像素的 PNG、JPEG 或 WebP 文件");
    }

    fs.mkdirSync(this.assetDir, { recursive: true });
    const hash = crypto.createHash("sha256").update(buffer).digest("hex").slice(0, 16);
    const file = `background-${hash}.${detected.extension}`;
    const target = path.join(this.assetDir, file);
    const current = this.readPersisted();
    const previousPath = this.imagePath(current.background.image);
    if (!fs.existsSync(target)) fs.writeFileSync(target, buffer);

    current.background.image = {
      file,
      name: cleanLabel(path.basename(String(originalName || "")), file, 120),
      mime: detected.mime,
      width: detected.width,
      height: detected.height,
    };
    current.background.enabled = true;
    try {
      this.persist(current);
    } catch (error) {
      if (target !== previousPath) {
        try { fs.rmSync(target, { force: true }); } catch { /* best effort */ }
      }
      throw error;
    }
    const targetStat = fs.statSync(target);
    this.imageCache = {
      file,
      size: targetStat.size,
      mtimeMs: targetStat.mtimeMs,
      dataUrl: `data:${detected.mime};base64,${buffer.toString("base64")}`,
    };
    if (previousPath && previousPath !== target) {
      try { fs.rmSync(previousPath, { force: true }); } catch { /* best effort */ }
    }
    return this.getState();
  }

  clearBackground() {
    const current = this.readPersisted();
    const previousPath = this.imagePath(current.background.image);
    current.background.image = null;
    current.background.enabled = false;
    this.persist(current);
    this.imageCache = null;
    if (previousPath) {
      try { fs.rmSync(previousPath, { force: true }); } catch { /* best effort */ }
    }
    return this.getState();
  }
}

module.exports = {
  AppearanceStore,
  BUILTIN_THEME_IDS,
  DEFAULT_APPEARANCE,
  MAX_BACKGROUND_BYTES,
  MAX_THEME_BYTES,
  THEME_VARIABLES,
  detectImage,
  normalizeHexColor,
  normalizeTheme,
  parseJsonc,
  sanitizeAppearance,
};
