// AI 写 SQL —— 通过应用内 pi agent（专用 RPC 频道，不污染聊天会话）
"use strict";

/* global escapeHtml, DbViews */

window.DbAi = (() => {
  /** 在控制台上方打开 AI 卡片；opts: { mode: "ask"|"fix", sql?, error? } */
  function open(consoleCtrl, opts) {
    close(consoleCtrl);
    const a = {
      c: consoleCtrl,
      mode: opts.mode,
      fixSql: opts.sql || "",
      fixError: opts.error || "",
      lastQuestion: "",
      el: document.createElement("div"),
    };
    a.el.className = "db-ai-wrap";
    a.el.innerHTML = DbViews.aiDialog(opts.mode);
    consoleCtrl.el.querySelector(".dbc-wrap").prepend(a.el);
    bind(a);
    const input = a.el.querySelector(".db-ai-input");
    if (input) input.focus();
    if (opts.mode === "fix") send(a); // 修复模式直接发起
  }

  function close(consoleCtrl) {
    const old = consoleCtrl.el.querySelector(".db-ai-wrap");
    if (old) old.remove();
  }

  function bind(a) {
    a.el.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-aiaction]");
      if (!btn) return;
      const act = btn.dataset.aiaction;
      if (act === "close") close(a.c);
      else if (act === "send") send(a);
      else if (act === "insert") insertSql(a);
      else if (act === "copy") copyText(a.lastSql || "");
      else if (act === "regen") send(a);
    });
    const input = a.el.querySelector(".db-ai-input");
    if (input) {
      input.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter" && (ev.ctrlKey || ev.metaKey)) {
          ev.preventDefault();
          send(a);
        }
        ev.stopPropagation();
      });
    }
  }

  function setStatus(a, text, busy) {
    const st = a.el.querySelector(".db-ai-status");
    st.innerHTML = busy ? `<span class="db-mini-spinner"></span><span>${escapeHtml(text)}</span>` : escapeHtml(text);
    a.el.classList.toggle("busy", !!busy);
  }

  async function send(a) {
    if (a.busy) return;
    const input = a.el.querySelector(".db-ai-input");
    const question = a.mode === "fix" ? a.lastQuestion : (input ? input.value.trim() : a.lastQuestion);
    if (a.mode === "ask" && !question) {
      setStatus(a, "先描述一下需求", false);
      return;
    }
    a.lastQuestion = question;
    a.busy = true;
    setStatus(a, "pi 正在思考…", true);
    const tab = a.c.tab;
    try {
      const schemaText = await a.c.panel.schemaContext(tab);
      const res = await a.c.ctx.api.dbAiSql({
        question,
        dialect: tab.dialect,
        database: tab.db || tab.schema || "",
        schemaText,
        errorSql: a.mode === "fix" ? a.fixSql : undefined,
        errorMessage: a.mode === "fix" ? a.fixError : undefined,
      });
      if (!a.el.isConnected) return;
      if (!res.ok) {
        setStatus(a, `失败：${res.error}`, false);
        return;
      }
      setStatus(a, "", false);
      a.lastSql = res.sql;
      const resultEl = a.el.querySelector(".db-ai-result");
      resultEl.hidden = false;
      resultEl.innerHTML = DbViews.aiResult(res.sql, res.raw);
    } catch (error) {
      if (a.el.isConnected) setStatus(a, `失败：${error.message || error}`, false);
    } finally {
      a.busy = false;
      if (a.el.isConnected) a.el.classList.remove("busy");
    }
  }

  function insertSql(a) {
    const ta = a.c.input;
    const sql = (a.lastSql || "").trim();
    if (!sql) return;
    ta.value = ta.value.trimEnd() + (ta.value.trim() ? "\n\n" : "") + sql + ";\n";
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;
    ta.dispatchEvent(new Event("input", { bubbles: true }));
    close(a.c);
    a.c.ctx.toast(PiPlatform.shortcutText("SQL 已插入，Ctrl+Enter 运行"), "info", 2200);
  }

  return { open, close };
})();
