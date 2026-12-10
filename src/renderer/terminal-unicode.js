"use strict";

// 现代终端 Unicode 11+ 字符列宽提供器（UMD，渲染层与 Node 单测共用）：
// @xterm/xterm 6.0 默认仅内置 Unicode 6 (2010)，会把现代 emoji/象形符（如 📎、✨、⚡、🚀、✅、❌）
// 以及 VS16（U+FE0F）修饰序列算成 1 列，而 agy / Claude Code / Ink（string-width）与现代 OpenConsole
// 按 2 列排版，造成自动换行与光标上移重绘行号偏移，进而遗留重复行或字符重叠。

(function initTerminalUnicode(root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TerminalUnicode = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  // 与 @xterm/xterm UnicodeService 的位布局严格一致：
  // bits 0: shouldJoin, bits 1..2: width (0..3), bits 3..26: charKind
  const KIND_DEFAULT = 0;
  const KIND_EMOJI_WIDE = 1;
  const KIND_EMOJI_TEXT = 2;
  const KIND_ZWJ = 3;
  const KIND_REGIONAL_IND = 4;

  const EMOJI_PRESENTATION_RE = /\p{Emoji_Presentation}/u;
  const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;
  const ZERO_WIDTH_RE = /^[\p{Mn}\p{Me}\p{Cf}]$/u;

  const MAX_ASTRAL_CACHE = 4096;
  const bmpWidthCache = new Int8Array(65536).fill(-1);
  const bmpKindCache = new Uint8Array(65536);
  const astralCache = new Map();

  function extractWidth(props) {
    return (props >> 1) & 3;
  }

  function extractCharKind(props) {
    return props >> 3;
  }

  function createPropertyValue(charKind, width, shouldJoin = false) {
    return ((charKind & 0xffffff) << 3) | ((width & 3) << 1) | (shouldJoin ? 1 : 0);
  }

  function isEastAsianWide(cp) {
    if (cp < 0x1100) return false;
    return (
      (cp >= 0x1100 && cp <= 0x115f)
      || cp === 0x2329 || cp === 0x232a
      || (cp >= 0x2e80 && cp <= 0x303e)
      || (cp >= 0x3040 && cp <= 0x4dbf)
      || (cp >= 0x4e00 && cp <= 0xa4cf)
      || (cp >= 0xa960 && cp <= 0xa97c)
      || (cp >= 0xac00 && cp <= 0xd7a3)
      || (cp >= 0xf900 && cp <= 0xfaff)
      || (cp >= 0xfe10 && cp <= 0xfe19)
      || (cp >= 0xfe30 && cp <= 0xfe6b)
      || (cp >= 0xff01 && cp <= 0xff60)
      || (cp >= 0xffe0 && cp <= 0xffe6)
      || (cp >= 0x16fe0 && cp <= 0x16fe4)
      || (cp >= 0x17000 && cp <= 0x187f7)
      || (cp >= 0x18800 && cp <= 0x18cd5)
      || (cp >= 0x18d00 && cp <= 0x18d08)
      || (cp >= 0x1b000 && cp <= 0x1b2fb)
      || (cp >= 0x1f200 && cp <= 0x1f251)
      || (cp >= 0x20000 && cp <= 0x2fffd)
      || (cp >= 0x30000 && cp <= 0x3fffd)
    );
  }

  function isKeycapBase(cp) {
    return cp === 0x23 || cp === 0x2a || (cp >= 0x30 && cp <= 0x39);
  }

  function computeCodepointMeta(cp) {
    if (cp < 0x20 || (cp >= 0x7f && cp < 0xa0)) return { width: 0, kind: KIND_DEFAULT };
    if (cp < 0x7f) return { width: 1, kind: isKeycapBase(cp) ? KIND_EMOJI_TEXT : KIND_DEFAULT };
    if (cp === 0x00ad) return { width: 1, kind: KIND_DEFAULT };
    if (cp === 0x200d) return { width: 0, kind: KIND_ZWJ };
    if ((cp >= 0x1160 && cp <= 0x11ff) || (cp >= 0xd7b0 && cp <= 0xd7ff)) {
      return { width: 0, kind: KIND_DEFAULT };
    }
    if (cp >= 0x1f1e6 && cp <= 0x1f1ff) {
      return { width: 1, kind: KIND_REGIONAL_IND };
    }

    const ch = String.fromCodePoint(cp);
    if (ZERO_WIDTH_RE.test(ch)) {
      return { width: 0, kind: KIND_DEFAULT };
    }
    if (EMOJI_PRESENTATION_RE.test(ch)) {
      return { width: 2, kind: KIND_EMOJI_WIDE };
    }
    if (isEastAsianWide(cp)) {
      return { width: 2, kind: KIND_DEFAULT };
    }
    if (EXTENDED_PICTOGRAPHIC_RE.test(ch)) {
      return { width: 1, kind: KIND_EMOJI_TEXT };
    }
    return { width: 1, kind: KIND_DEFAULT };
  }

  function lookupMeta(cp) {
    if (cp < 0 || cp > 0x10ffff) return { width: 0, kind: KIND_DEFAULT };
    if (cp < 0x20) return { width: 0, kind: KIND_DEFAULT };
    if (cp < 0x7f) return { width: 1, kind: isKeycapBase(cp) ? KIND_EMOJI_TEXT : KIND_DEFAULT };
    if (cp <= 0xffff) {
      let width = bmpWidthCache[cp];
      if (width === -1) {
        const meta = computeCodepointMeta(cp);
        bmpWidthCache[cp] = meta.width;
        bmpKindCache[cp] = meta.kind;
        return meta;
      }
      return { width, kind: bmpKindCache[cp] };
    }
    let cached = astralCache.get(cp);
    if (!cached) {
      cached = computeCodepointMeta(cp);
      if (astralCache.size >= MAX_ASTRAL_CACHE) astralCache.clear();
      astralCache.set(cp, cached);
    }
    return cached;
  }

  function wcwidth(codepoint) {
    return lookupMeta(codepoint).width;
  }

  function charProperties(codepoint, preceding) {
    const prevWidth = preceding ? extractWidth(preceding) : 0;
    const prevKind = preceding ? extractCharKind(preceding) : KIND_DEFAULT;

    // VS16（U+FE0F）：把文本态象形符/键帽基字符（如 ⚙ / ⚠ / 1）升级为 2 列 emoji 态
    if (codepoint === 0xfe0f) {
      if (preceding && prevWidth > 0) {
        if (prevKind === KIND_EMOJI_TEXT) {
          return createPropertyValue(KIND_EMOJI_WIDE, 2, true);
        }
        return createPropertyValue(prevKind, prevWidth, true);
      }
      return createPropertyValue(KIND_DEFAULT, 0, false);
    }

    // VS15（U+FE0E）：文本态变体选择符，合并进前一个单元并保持已有列宽
    if (codepoint === 0xfe0e) {
      if (preceding && prevWidth > 0) {
        return createPropertyValue(KIND_DEFAULT, prevWidth, true);
      }
      return createPropertyValue(KIND_DEFAULT, 0, false);
    }

    // ZWJ（U+200D）：零宽连接符，合并进前一个单元并标记后续 emoji 序列继续合并
    if (codepoint === 0x200d) {
      if (preceding && prevWidth > 0) {
        return createPropertyValue(KIND_ZWJ, prevWidth, true);
      }
      return createPropertyValue(KIND_DEFAULT, 0, false);
    }

    // 键帽组合框（U+20E3）：合并进前一个数字/#/ * 单元并占 2 列
    if (codepoint === 0x20e3 && preceding && prevWidth > 0) {
      return createPropertyValue(KIND_EMOJI_WIDE, 2, true);
    }

    // Emoji 肤色修饰符（U+1F3FB..U+1F3FF）：紧跟 emoji 时合并进同一 2 列单元
    if (codepoint >= 0x1f3fb && codepoint <= 0x1f3ff) {
      if (preceding && (prevKind === KIND_EMOJI_WIDE || prevKind === KIND_EMOJI_TEXT)) {
        return createPropertyValue(KIND_EMOJI_WIDE, 2, true);
      }
      return createPropertyValue(KIND_EMOJI_WIDE, 2, false);
    }

    // 国旗区域指示符成对合并为 1 个 2 列单元
    if (codepoint >= 0x1f1e6 && codepoint <= 0x1f1ff) {
      if (preceding && prevKind === KIND_REGIONAL_IND) {
        return createPropertyValue(KIND_DEFAULT, 2, true);
      }
      return createPropertyValue(KIND_REGIONAL_IND, 1, false);
    }

    const meta = lookupMeta(codepoint);

    // ZWJ 之后的 emoji/象形符与前一单元合成为同一个 2 列字形
    if (prevKind === KIND_ZWJ && (meta.kind === KIND_EMOJI_WIDE || meta.kind === KIND_EMOJI_TEXT)) {
      return createPropertyValue(KIND_EMOJI_WIDE, Math.max(prevWidth, 2), true);
    }

    // 常规组合附加符号（宽度 0）：合入前一个非空单元
    if (meta.width === 0) {
      if (preceding && prevWidth > 0) {
        return createPropertyValue(prevKind, prevWidth, true);
      }
      return createPropertyValue(KIND_DEFAULT, 0, false);
    }

    return createPropertyValue(meta.kind, meta.width, false);
  }

  function createUnicode11Provider() {
    return {
      version: "11",
      wcwidth,
      charProperties,
    };
  }

  function enableUnicode11(terminal) {
    if (!terminal) return false;
    try {
      if (terminal.options && terminal.options.allowProposedApi !== true) {
        terminal.options.allowProposedApi = true;
      }
      const unicode = terminal.unicode;
      if (!unicode || typeof unicode.register !== "function") return false;
      const versions = Array.isArray(unicode.versions) ? unicode.versions : [];
      if (!versions.includes("11")) {
        unicode.register(createUnicode11Provider());
      }
      unicode.activeVersion = "11";
      return true;
    } catch {
      return false;
    }
  }

  return {
    wcwidth,
    charProperties,
    createUnicode11Provider,
    enableUnicode11,
  };
});
