// ============================================================================
// pi desktop — 视图图标与右键菜单展示层（纯函数，无状态）
// 侧栏会话 / 项目、Artifact、消息等处的右键菜单共用 ctxMenuHtml；SVGS 是各视图的图标集。
// ============================================================================

window.TabsView = (() => {
  "use strict";

  const SVGS = {
    session:
      '<svg viewBox="0 0 16 16"><path d="M2.5 3.5a2 2 0 012-2h7a2 2 0 012 2v6a2 2 0 01-2 2H6l-3.5 3v-11z" stroke-linejoin="round"/></svg>',
    git:
      '<svg viewBox="0 0 16 16"><circle cx="4.5" cy="4" r="1.8"/><circle cx="4.5" cy="12" r="1.8"/><circle cx="11.5" cy="6" r="1.8"/><path d="M4.5 5.8v4.4M11.5 7.8c0 2.4-2.4 3-4.6 2.2" stroke-linecap="round"/></svg>',
    db:
      '<svg viewBox="0 0 16 16"><ellipse cx="8" cy="3.6" rx="5.4" ry="2.2"/><path d="M2.6 3.6v8.8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2V3.6"/><path d="M2.6 8c0 1.2 2.4 2.2 5.4 2.2s5.4-1 5.4-2.2"/></svg>',
    usage:
      '<svg viewBox="0 0 16 16"><path d="M3 12.5V8.8M6.3 12.5V5.6M9.7 12.5V3.5M13 12.5v-6" stroke-linecap="round"/><path d="M2 13.5h12" stroke-linecap="round"/></svg>',
    subagent:
      '<svg viewBox="0 0 16 16"><circle cx="4" cy="3.5" r="1.5"/><circle cx="12" cy="6.5" r="1.5"/><circle cx="4" cy="12.5" r="1.5"/><path d="M4 5v6M5.5 10.7c3.3 0 5-1.2 5-2.7" stroke-linecap="round"/></svg>',
    artifacts:
      '<svg viewBox="0 0 16 16"><rect x="2" y="2" width="5" height="5" rx="1.2"/><rect x="9" y="2" width="5" height="5" rx="1.2"/><rect x="2" y="9" width="5" height="5" rx="1.2"/><rect x="9" y="9" width="5" height="5" rx="1.2"/></svg>',
    artifact:
      '<svg viewBox="0 0 16 16"><rect x="2" y="2.5" width="12" height="11" rx="1.8"/><path d="M2 5.5h12" stroke-linecap="round"/><path d="M6.6 8.2L5 9.8l1.6 1.6M9.4 8.2L11 9.8l-1.6 1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>',
    close:
      '<svg viewBox="0 0 16 16"><path d="M4.5 4.5l7 7M11.5 4.5l-7 7" stroke-linecap="round"/></svg>',
    pin:
      '<svg viewBox="0 0 16 16"><path d="M9.6 2.2l4.2 4.2-1.1 1.1-1.7-.4-2.3 2.3.4 1.7-1.1 1.1-4.2-4.2 1.1-1.1 1.7.4 2.3-2.3-.4-1.7z" stroke-linejoin="round"/><path d="M5.2 10.8L2.4 13.6" stroke-linecap="round"/></svg>',
    popout:
      '<svg viewBox="0 0 16 16"><path d="M6.5 2.5h6a1 1 0 011 1v6" stroke-linecap="round"/><rect x="2.5" y="5" width="8" height="8" rx="1.5"/></svg>',
  };

  function icon(kind) {
    return `<span class="wtab-icon">${SVGS[kind] || SVGS.session}</span>`;
  }


  /** 右键菜单。items: [{act, label, icon?, disabled?, danger?, hint?} | {sep: true}] */
  function ctxMenuHtml(items) {
    return items
      .map((it) =>
        it.sep
          ? `<div class="wtab-menu-sep"></div>`
          : `<button class="wtab-menu-item${it.disabled ? " disabled" : ""}${it.danger ? " danger" : ""}" data-act="${escapeHtml(it.act)}"${it.disabled ? " disabled" : ""}>` +
            (it.icon ? `<span class="wtab-menu-ic">${it.icon}</span>` : "") +
            `<span>${escapeHtml(it.label)}</span>` +
            (it.hint ? `<span class="wtab-menu-hint">${escapeHtml(it.hint)}</span>` : "") +
            `</button>`
      )
      .join("");
  }

  return { icon, ctxMenuHtml, SVGS };
})();
