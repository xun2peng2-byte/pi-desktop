"use strict";

// ---------------------------------------------------------------------------
// 全局快捷键注册表：一个 keydown 监听按注册顺序分发，快捷键速查面板由同一份注册数据生成，
// 免得「说明」和「实现」两份手写清单各改各的。
// keys 写法与提示文案一致：Ctrl+K / Ctrl+Shift+F / Ctrl+Alt+B / Ctrl+` / Ctrl+/
// ---------------------------------------------------------------------------

const Shortcuts = (() => {
  const entries = [];
  // 与 platform.js 的显示规则一致：Ctrl+` / Ctrl+Tab / Ctrl+Space 在 macOS 上仍是 Control，不是 ⌘。
  const LITERAL_CONTROL_KEYS = new Set(["`", "tab", "space"]);
  const CODE_BY_KEY = { "`": "Backquote", "/": "Slash", "=": "Equal", "-": "Minus", "0": "Digit0", space: "Space" };

  function parse(keys) {
    const parts = String(keys).split("+");
    const key = parts.pop().toLowerCase();
    const wantsCtrl = parts.includes("Ctrl");
    const literalControl = wantsCtrl && LITERAL_CONTROL_KEYS.has(key);
    return {
      key,
      code: CODE_BY_KEY[key] || (/^[a-z]$/.test(key) ? `Key${key.toUpperCase()}` : ""),
      literalControl,
      mod: wantsCtrl && !literalControl,
      shift: parts.includes("Shift"),
      alt: parts.includes("Alt"),
    };
  }

  function matches(event, want) {
    if (want.literalControl) {
      if (!event.ctrlKey || event.metaKey) return false;
    } else if (want.mod ? !PiPlatform.isModKey(event) : event.ctrlKey || event.metaKey) return false;
    if (!!event.shiftKey !== want.shift || !!event.altKey !== want.alt) return false;
    // e.key 跟随键盘布局（中文输入法、非拉丁布局下可能不是拉丁字母），e.code 是物理键位，命中任一即可。
    return String(event.key || "").toLowerCase() === want.key || (!!want.code && event.code === want.code);
  }

  /** 注册一个全局快捷键。desc 给了就进速查面板；when 返回 false 时不消费按键。 */
  function register(entry) {
    entries.push({ ...entry, parsed: parse(entry.keys) });
  }

  function onKeyDown(event) {
    if (event.defaultPrevented) return;
    for (const entry of entries) {
      if (!matches(event, entry.parsed)) continue;
      if (entry.when && !entry.when(event)) continue;
      event.preventDefault();
      entry.run(event);
      return;
    }
  }

  /** 焦点在终端模式里：⌘G / ⌘F 归终端的多行输入与查找，全局快捷键让位。 */
  function inTerminalWorkspace(event) {
    return !!(event.target && event.target.closest && event.target.closest("#terminal-workspace-panel"));
  }

  /** 是否有模态弹层开着（可排除指定 overlay）。 */
  function dialogOpen(except) {
    return [...document.querySelectorAll(".modal-overlay")]
      .some((element) => element !== except && !element.hidden && !element.classList.contains("hidden"));
  }

  /** 速查面板用：带 desc 的注册项按 group 聚合，组序与组内顺序都跟注册顺序一致。 */
  function groups() {
    const out = [];
    for (const entry of entries) {
      if (!entry.desc) continue;
      let group = out.find((item) => item.label === entry.group);
      if (!group) out.push((group = { label: entry.group, items: [] }));
      group.items.push([entry.keys, entry.desc]);
    }
    return out;
  }

  document.addEventListener("keydown", onKeyDown, true);

  return { register, dialogOpen, inTerminalWorkspace, groups };
})();
