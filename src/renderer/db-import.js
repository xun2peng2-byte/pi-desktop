// 导入向导（Navicat 导入向导的精简版）：选文件 → 自动识别编码 / 分隔符 / 表头 → 自动对应字段 → 预览 → 导入。
// 字段按「同名 → 忽略大小写 → 列注释 → 近似名」依次自动对应，中文表头靠列注释也能对上；每一列都能手动改。
// 文件路径留在主进程，这里只拿一次性令牌和前几十行样本。
"use strict";

/* global escapeHtml, DbViews, UiSelect */

window.DbImport = (() => {
  const ENCODINGS = [["", "自动"], ["utf-8", "UTF-8"], ["gbk", "GBK / GB2312"]];
  const DELIMITERS = [[",", "逗号 ,"], ["\t", "制表符 Tab"], [";", "分号 ;"], ["|", "竖线 |"]];
  const PREVIEW_ROWS = 5;

  const isNum = (v) => /^-?\d+(\.\d+)?$/.test(String(v == null ? "" : v).trim());
  /** 近似名：驼峰拆开、去掉分隔符和大小写，Customer Name ≈ customer_name ≈ customerName */
  const normName = (s) => String(s || "").replace(/([a-z0-9])([A-Z])/g, "$1_$2").toLowerCase().replace(/[^a-z0-9一-鿿]/g, "");
  /** 注释里常带说明：「客户名称（必填）」「状态: 0 正常 1 停用」只取前面的名字 */
  const commentName = (s) => String(s || "").trim().split(/[（(，,:：;；\s]/)[0];

  /**
   * 自动对应：headers 为文件第一行；columns 为表列（{ name, comment, generated }）。
   * 没有表头时按列顺序一一对应。返回与 headers 等长的 [{ column, how }]。
   */
  function autoMap(headers, columns, headerRow) {
    const targets = columns.filter((c) => !c.generated);
    const out = headers.map(() => ({ column: null, how: "" }));
    if (!headerRow) {
      headers.forEach((_, i) => { if (targets[i]) out[i] = { column: targets[i].name, how: "按顺序" }; });
      return out;
    }
    const used = new Set();
    const passes = [
      ["同名", (h, c) => h === c.name],
      ["同名", (h, c) => h.toLowerCase() === c.name.toLowerCase()],
      ["按注释", (h, c) => !!c.comment && (c.comment.trim() === h || commentName(c.comment) === h)],
      ["近似", (h, c) => !!normName(h) && normName(h) === normName(c.name)],
      ["按注释", (h, c) => {
        const name = commentName(c.comment);
        return h.length >= 2 && name.length >= 2 && (name.includes(h) || h.includes(name));
      }],
    ];
    for (const [how, test] of passes) {
      headers.forEach((raw, i) => {
        if (out[i].column) return;
        const h = String(raw == null ? "" : raw).trim();
        if (!h) return;
        const hit = targets.find((c) => !used.has(c.name) && test(h, c));
        if (hit) {
          out[i] = { column: hit.name, how };
          used.add(hit.name);
        }
      });
    }
    return out;
  }

  /** 第一行像不像表头：能对上不少列名 / 注释，或者第一行全是文字而下面有数字 */
  function guessHeader(rows, columns) {
    const first = rows[0] || [];
    if (!first.length) return false;
    const hits = autoMap(first, columns, true).filter((m) => m.column).length;
    if (hits >= Math.max(1, Math.ceil(first.length * 0.4))) return true;
    const texty = first.every((v) => String(v).trim() && !isNum(v));
    return texty && (rows[1] || []).some(isNum);
  }

  /** 表里必须有值、文件里又没对应的列（无默认值、非自增、非生成列） */
  function missingRequired(columns, mapping) {
    const mapped = new Set(mapping.map((m) => m.column).filter(Boolean));
    return columns.filter((c) => {
      if (mapped.has(c.name) || c.generated || c.nullable !== false) return false;
      if (c.defaultValue != null && String(c.defaultValue) !== "") return false;
      if (/auto_increment|identity/i.test(c.extra || "")) return false;
      if (c.isPk && /int/i.test(c.type || "")) return false;
      return true;
    }).map((c) => c.name);
  }

  const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} B`);

  /**
   * 打开向导；导入成功时 resolve { imported }，取消 resolve null。
   * opts: { ctx, tab, host }，tab 需有 sourceId / db / schema / table / dialect
   */
  async function open({ ctx, tab, host }) {
    const picked = await ctx.api.dbPickImportFile(tab.sourceId);
    if (!picked || picked.canceled) return null;
    if (!picked.ok) {
      ctx.showErrorToast(`读取文件失败：${picked.error}`);
      return null;
    }
    const meta = await ctx.api.dbListColumns(tab.sourceId, tab.db, tab.schema, tab.table).catch(() => null);
    const columns = meta && meta.ok ? meta.columns : [];
    if (!columns.length) {
      ctx.showErrorToast("读不到表的列信息，无法导入");
      return null;
    }
    return new Promise((resolve) => {
      const w = { ctx, tab, host, columns, file: picked, encoding: "", delimiter: picked.delimiter, mode: "append", busy: false, resolve };
      w.headerRow = guessHeader(picked.rows, columns);
      w.mapping = autoMap(picked.rows[0] || [], columns, w.headerRow);
      build(w);
    });
  }

  function build(w) {
    const el = document.createElement("div");
    el.className = "db-dialog-overlay dbi-overlay";
    el.innerHTML = `
      <div class="db-dialog dbi" role="dialog" aria-label="导入数据">
        <div class="db-dialog-head"><span class="db-dialog-title">导入到 <code>${escapeHtml(w.tab.table)}</code></span>
          <button class="db-icon-btn" data-iact="close" aria-label="关闭">${DbViews.icon("close")}</button></div>
        <div class="dbi-file"></div>
        <div class="dbi-opts"></div>
        <div class="dbi-section"><span class="dbi-section-title">字段对应</span><span class="dbi-map-sum"></span><span class="db-flex-spacer"></span>
          <button class="db-btn sm ghost" data-iact="automap" data-tip="按列名和列注释重新自动对应">自动对应</button>
          <button class="db-btn sm ghost" data-iact="skip-all">全部跳过</button></div>
        <div class="dbi-map"></div>
        <div class="dbi-section"><span class="dbi-section-title">预览</span><span class="dbi-preview-note"></span></div>
        <div class="dbi-preview"></div>
        <div class="dbi-warn" hidden></div>
        <div class="db-dialog-foot"><span class="dbi-foot-note"></span><span class="db-flex-spacer"></span>
          <button class="db-btn" data-iact="close">取消</button>
          <button class="db-btn accent" data-iact="import"></button></div>
      </div>`;
    w.el = el;
    (w.host || document.body).appendChild(el);
    renderAll(w);
    bind(w);
    el.querySelector('[data-iact="import"]').focus();
  }

  function close(w, result) {
    if (w.closed) return;
    w.closed = true;
    w.el.remove();
    w.resolve(result || null);
  }

  function renderAll(w) {
    renderFile(w);
    renderOpts(w);
    renderMap(w);
    renderPreview(w);
    renderFoot(w);
  }

  function renderFile(w) {
    const f = w.file;
    const rows = Math.max(0, (f.totalRows || 0) - (w.headerRow ? 1 : 0));
    w.el.querySelector(".dbi-file").innerHTML = `${DbViews.icon("importRow")}<span class="dbi-file-name">${escapeHtml(f.name)}</span>
      <span class="dbi-file-meta">${fmtSize(f.size)} · ${f.estimated ? "约 " : ""}${rows.toLocaleString()} 行 · ${(f.rows[0] || []).length} 列</span>
      <span class="db-flex-spacer"></span><button class="db-btn sm" data-iact="pick">更换文件</button>`;
  }

  function renderOpts(w) {
    const detected = w.file.encoding === "gbk" ? "GBK" : "UTF-8";
    const select = (cls, value, options, label) => UiSelect.markup({
      value, className: "db-select dbi-opt-select", inputClass: cls, ariaLabel: label, menuId: `dbi-${cls}`,
      options: options.map(([v, l]) => ({ value: v, label: v === "" ? `${l}（${detected}）` : l })),
    });
    const modes = [["append", "追加到表"], ...(w.tab.dialect === "clickhouse" ? [] : [["replace", "先清空表再导入"]])];
    w.el.querySelector(".dbi-opts").innerHTML = `
      <label class="dbi-opt"><span>编码</span>${select("dbi-encoding", w.encoding, ENCODINGS, "编码")}</label>
      <label class="dbi-opt"><span>分隔符</span>${select("dbi-delimiter", w.delimiter, DELIMITERS, "分隔符")}</label>
      <label class="dbi-opt"><span>方式</span>${select("dbi-mode", w.mode, modes, "导入方式")}</label>
      <label class="dbi-check"><input type="checkbox" class="dbi-header" ${w.headerRow ? "checked" : ""}/> 第一行是表头</label>`;
  }

  function renderMap(w) {
    const rows = w.file.rows;
    const first = rows[0] || [];
    const samples = rows.slice(w.headerRow ? 1 : 0, (w.headerRow ? 1 : 0) + 3);
    const options = [{ value: "", label: "— 跳过 —" }, ...w.columns.filter((c) => !c.generated).map((c) => ({
      value: c.name, label: c.comment ? `${c.name}（${commentName(c.comment)}）` : c.name,
    }))];
    const body = first.map((cell, i) => {
      const m = w.mapping[i] || { column: null, how: "" };
      const title = w.headerRow ? String(cell) : `第 ${i + 1} 列`;
      const sample = samples.map((r) => r[i]).filter((v) => v != null && v !== "").slice(0, 3).join(" · ");
      const col = w.columns.find((c) => c.name === m.column);
      return `<tr data-i="${i}" class="${m.column ? "" : "skip"}">
        <td class="src"><span class="dbi-src-name">${escapeHtml(title || `第 ${i + 1} 列`)}</span><span class="dbi-sample">${escapeHtml(sample)}</span></td>
        <td class="arrow">→</td>
        <td class="dst">${UiSelect.markup({ value: m.column || "", options, className: "db-select dbi-map-select", inputClass: "dbi-map-input", menuId: `dbi-map-${i}`, ariaLabel: `第 ${i + 1} 列写入到` })}</td>
        <td class="how">${m.column ? `<span class="dbi-how">${escapeHtml(m.how || "手动")}</span>${col ? `<span class="dbi-type">${escapeHtml(String(col.type || "").toLowerCase())}</span>` : ""}` : ""}</td>
      </tr>`;
    }).join("");
    w.el.querySelector(".dbi-map").innerHTML = `<table class="dbi-table"><thead><tr><th>文件列</th><th></th><th>写入表列</th><th></th></tr></thead><tbody>${body}</tbody></table>`;
    const mapped = w.mapping.filter((m) => m.column).length;
    w.el.querySelector(".dbi-map-sum").textContent = `已对应 ${mapped} / ${first.length} 列`;
  }

  function renderPreview(w) {
    const used = w.mapping.map((m, i) => ({ ...m, i })).filter((m) => m.column);
    const data = w.file.rows.slice(w.headerRow ? 1 : 0, (w.headerRow ? 1 : 0) + PREVIEW_ROWS);
    const box = w.el.querySelector(".dbi-preview");
    w.el.querySelector(".dbi-preview-note").textContent = used.length ? `前 ${data.length} 行写入后的样子（空单元格写入 NULL）` : "";
    if (!used.length) {
      box.innerHTML = `<div class="dbi-empty">还没有对应任何列。</div>`;
    } else {
      const cell = (v) => (v == null || v === "" ? '<span class="dbi-null">NULL</span>' : escapeHtml(String(v)));
      box.innerHTML = `<table class="dbi-table preview"><thead><tr>${used.map((m) => `<th>${escapeHtml(m.column)}</th>`).join("")}</tr></thead>
        <tbody>${data.map((r) => `<tr>${used.map((m) => `<td>${cell(r[m.i])}</td>`).join("")}</tr>`).join("")}</tbody></table>`;
    }
    const warn = w.el.querySelector(".dbi-warn");
    const missing = missingRequired(w.columns, w.mapping);
    const notes = [];
    if (missing.length) notes.push(`必填列 ${missing.join("、")} 没有对应的文件列，导入很可能失败。`);
    if (w.mode === "replace") notes.push(`会先删除「${w.tab.table}」里的全部现有数据，再写入文件内容（同一事务，失败会回滚）。`);
    warn.hidden = !notes.length;
    warn.innerHTML = notes.map((n) => `<div>${DbViews.icon("warn")}<span>${escapeHtml(n)}</span></div>`).join("");
  }

  function renderFoot(w) {
    const rows = Math.max(0, (w.file.totalRows || 0) - (w.headerRow ? 1 : 0));
    const btn = w.el.querySelector('[data-iact="import"]');
    const mapped = w.mapping.some((m) => m.column);
    btn.disabled = w.busy || !mapped;
    btn.innerHTML = w.busy ? `<span class="db-mini-spinner"></span><span>导入中…</span>` : `${DbViews.icon("importRow")}<span>导入${rows ? ` ${w.file.estimated ? "约 " : ""}${rows.toLocaleString()} 行` : ""}</span>`;
    w.el.querySelector(".dbi-foot-note").textContent = w.tab.dialect === "clickhouse"
      ? "ClickHouse 没有事务，只支持单行导入"
      : "整批在一个事务里写入，失败自动回滚";
  }

  /** 映射表在滚动容器里：下拉菜单改成 fixed 定位，避免被裁掉；下方空间不够就向上展开 */
  function placeMenu(trigger) {
    const menu = trigger.closest(".pv-select").querySelector(".pv-select-menu");
    if (!menu || menu.classList.contains("hidden")) return;
    const r = trigger.getBoundingClientRect();
    // fixed 定位下百分比 min-width 会按视口算，这里改成固定像素
    Object.assign(menu.style, { position: "fixed", left: `${r.left}px`, width: `${Math.max(r.width, 200)}px`, minWidth: "0", maxWidth: "none", right: "auto" });
    if (window.innerHeight - r.bottom < 260 && r.top > window.innerHeight - r.bottom) {
      Object.assign(menu.style, { top: "auto", bottom: `${window.innerHeight - r.top + 6}px` });
    } else {
      Object.assign(menu.style, { top: `${r.bottom + 6}px`, bottom: "auto" });
    }
  }

  async function repreview(w, opts) {
    const res = await w.ctx.api.dbPreviewImportFile(w.tab.sourceId, w.file.token, opts).catch((e) => ({ ok: false, error: e.message }));
    if (w.closed) return;
    if (!res || !res.ok) return w.ctx.showErrorToast(`重新读取文件失败：${(res && res.error) || ""}`);
    w.file = { ...res, token: w.file.token };
    w.delimiter = res.delimiter;
    w.mapping = autoMap(w.file.rows[0] || [], w.columns, w.headerRow);
    renderAll(w);
  }

  async function pickAgain(w) {
    const picked = await w.ctx.api.dbPickImportFile(w.tab.sourceId);
    if (w.closed || !picked || picked.canceled) return;
    if (!picked.ok) return w.ctx.showErrorToast(`读取文件失败：${picked.error}`);
    w.file = picked;
    w.encoding = "";
    w.delimiter = picked.delimiter;
    w.headerRow = guessHeader(picked.rows, w.columns);
    w.mapping = autoMap(picked.rows[0] || [], w.columns, w.headerRow);
    renderAll(w);
  }

  async function runImport(w) {
    if (w.busy) return;
    const { ctx, tab } = w;
    if (w.mode === "replace") {
      const ok = await ctx.confirmDialog({
        title: "清空后导入",
        message: `将先删除「${tab.table}」里的全部数据，再导入文件内容。\n失败会整体回滚；成功后原数据不能恢复。确认？`,
        okText: "清空并导入", danger: true,
      });
      if (!ok || w.closed) return;
    }
    w.busy = true;
    renderFoot(w);
    const req = {
      db: tab.db, schema: tab.schema, table: tab.table, dialect: tab.dialect,
      columns: w.columns.map((c) => c.name), token: w.file.token,
      mapping: (w.file.rows[0] || []).map((_, i) => (w.mapping[i] && w.mapping[i].column) || null),
      headerRow: w.headerRow, encoding: w.encoding || w.file.encoding, delimiter: w.delimiter, mode: w.mode,
    };
    const r = await ctx.api.dbImportFile(tab.sourceId, req).catch((e) => ({ ok: false, error: e.message }));
    w.busy = false;
    if (w.closed) return;
    if (!r || !r.ok) {
      renderFoot(w);
      const unsure = r && r.transactional === false;
      ctx.showErrorToast(`导入失败（${unsure ? "无法确认是否已写入，请刷新核对" : "已回滚，表里数据没有变化"}）：${(r && r.error) || "未知错误"}`);
      if (unsure) close(w, { imported: 0, failed: true });
      return;
    }
    ctx.toast(`已导入 ${r.imported.toLocaleString()} 行到「${tab.table}」${w.mode === "replace" ? "（已先清空原数据）" : ""}`, "success", 3600);
    close(w, { imported: r.imported });
  }

  function bind(w) {
    const el = w.el;
    el.addEventListener("click", (ev) => {
      if (ev.target === el) return close(w);
      const trigger = ev.target.closest(".dbi-map .pv-select-trigger");
      if (trigger) requestAnimationFrame(() => placeMenu(trigger));
      const btn = ev.target.closest("[data-iact]");
      if (!btn) return;
      const act = btn.dataset.iact;
      if (act === "close") close(w);
      else if (act === "pick") pickAgain(w);
      else if (act === "import") runImport(w);
      else if (act === "automap") {
        w.mapping = autoMap(w.file.rows[0] || [], w.columns, w.headerRow);
        renderMap(w); renderPreview(w); renderFoot(w);
      } else if (act === "skip-all") {
        w.mapping = (w.file.rows[0] || []).map(() => ({ column: null, how: "" }));
        renderMap(w); renderPreview(w); renderFoot(w);
      }
    });
    el.addEventListener("keydown", (ev) => {
      const trigger = ev.target.closest && ev.target.closest(".dbi-map .pv-select-trigger");
      if (trigger && ["Enter", " ", "ArrowDown", "ArrowUp"].includes(ev.key)) requestAnimationFrame(() => placeMenu(trigger));
      if (ev.key === "Escape" && !el.querySelector(".pv-select-trigger[aria-expanded=\"true\"]")) {
        ev.preventDefault();
        ev.stopPropagation();
        close(w);
      }
    });
    el.addEventListener("scroll", (ev) => {
      if (ev.target instanceof Element && ev.target.closest(".pv-select-menu")) return;
      UiSelect.closeAll(document);
    }, true);
    el.addEventListener("change", (ev) => {
      const t = ev.target;
      if (t.classList.contains("dbi-map-input")) {
        const i = Number(t.closest("tr").dataset.i);
        const column = t.value || null;
        // 一个表列只能来自一个文件列：被抢走的那一列改成跳过
        if (column) w.mapping.forEach((m, j) => { if (j !== i && m.column === column) w.mapping[j] = { column: null, how: "" }; });
        w.mapping[i] = { column, how: column ? "手动" : "" };
        renderMap(w); renderPreview(w); renderFoot(w);
      } else if (t.classList.contains("dbi-header")) {
        w.headerRow = t.checked;
        w.mapping = autoMap(w.file.rows[0] || [], w.columns, w.headerRow);
        renderAll(w);
      } else if (t.classList.contains("dbi-mode")) {
        w.mode = t.value;
        renderPreview(w);
      } else if (t.classList.contains("dbi-encoding")) {
        w.encoding = t.value;
        repreview(w, { encoding: t.value || undefined, delimiter: w.delimiter });
      } else if (t.classList.contains("dbi-delimiter")) {
        w.delimiter = t.value;
        repreview(w, { encoding: w.encoding || undefined, delimiter: t.value });
      }
    });
  }

  return { open, autoMap, guessHeader, missingRequired };
})();
