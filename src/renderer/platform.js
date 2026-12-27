"use strict";

// ---------------------------------------------------------------------------
// 平台差异：macOS 用 ⌘ 作主修饰键并显示 ⌃⌥⇧⌘ 符号；Windows / Linux 保持 Ctrl+X 写法。
// 文案统一按 Windows 写法（Ctrl+Shift+F），显示前经 shortcutText() 转换。
// Ctrl+Tab、Ctrl+`、Ctrl+Space 在 macOS 上仍是 Control（⌘Tab / ⌘` / ⌘Space 被系统占用）。
// ---------------------------------------------------------------------------

const PiPlatform = (() => {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent : "";
  const isMac = /Macintosh|Mac OS X/i.test(ua);
  const isWindows = /Windows/i.test(ua);
  const MAC_SYMBOLS = { Ctrl: "⌘", Control: "⌃", Alt: "⌥", Shift: "⇧", Enter: "↩" };
  const MAC_ORDER = ["⌃", "⌥", "⇧", "⌘"];
  const KEEP_CONTROL = new Set(["Tab", "`", "Space"]);
  const COMBO = /\b(?:Ctrl|Shift|Alt)(?:\+(?:Ctrl|Shift|Alt|Space|Enter|Tab|Delete|Esc|[A-Za-z0-9`/=-]))*/g;
  const MAC_MOD_CN = /\b(Ctrl|Shift|Alt)\+(?=[\u4e00-\u9fff])/g;

  if (typeof document !== "undefined") {
    document.documentElement.dataset.platform = isMac ? "mac" : isWindows ? "windows" : "linux";
  }

  /** 拆分单个组合键，例如 "Ctrl+Shift+F" → macOS ["⇧", "⌘", "F"] / 其他 ["Ctrl", "Shift", "F"] */
  function shortcutKeys(combo) {
    const parts = String(combo).split("+").filter(Boolean);
    if (!isMac) return parts;
    const key = parts.length > 1 ? parts[parts.length - 1] : "";
    const mods = [];
    const rest = [];
    for (const part of parts) {
      if (part === "Ctrl") mods.push(KEEP_CONTROL.has(key) ? MAC_SYMBOLS.Control : MAC_SYMBOLS.Ctrl);
      else if (part === "Alt" || part === "Shift") mods.push(MAC_SYMBOLS[part]);
      else rest.push(MAC_SYMBOLS[part] || part);
    }
    mods.sort((a, b) => MAC_ORDER.indexOf(a) - MAC_ORDER.indexOf(b));
    return mods.concat(rest);
  }

  /** 单个组合键的显示文本：macOS "⇧⌘F"，其他 "Ctrl+Shift+F" */
  function shortcut(combo) {
    return shortcutKeys(combo).join(isMac ? "" : "+");
  }

  /** 把文案中出现的 Ctrl/Shift/Alt 组合键替换为当前平台写法 */
  function shortcutText(text) {
    if (!isMac || !text) return text;
    return String(text)
      .replace(MAC_MOD_CN, (_, mod) => MAC_SYMBOLS[mod] || mod)
      .replace(COMBO, (combo) => shortcut(combo));
  }

  /** 主修饰键：macOS ⌘（metaKey），其他 Ctrl（ctrlKey） */
  function isModKey(event) {
    return isMac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey;
  }

  let imeJustEndedUntil = 0;
  if (typeof document !== "undefined" && typeof document.addEventListener === "function") {
    document.addEventListener("compositionend", () => {
      imeJustEndedUntil = Date.now() + 80;
    }, true);
  }

  /** 统一中文输入法组合态判定：兼容 compositionend 先于 Enter keydown 的时序 */
  function isImeKey(event) {
    if (!event) return false;
    if (event.isComposing || event.keyCode === 229 || event.key === "Process") return true;
    return event.key === "Enter" && Date.now() < imeJustEndedUntil;
  }

  return { isMac, isWindows, shortcut, shortcutKeys, shortcutText, isModKey, isImeKey };
})();

/** 把任意抛出值转成可展示的错误文本：Error 取 message，其余值按字符串处理（与主进程 error-text.js 一致）。 */
function errorText(error) {
  return String(error && error.message ? error.message : error);
}
