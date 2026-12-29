// 结构对比 / 同步（Navicat 的结构同步）：以「来源」为准比较「目标」，列出新增 / 修改 / 多余的表，
// 勾选后自动生成让目标与来源一致的脚本；可复制、在目标控制台打开，或确认后直接执行。
// 只比较结构（列 / 索引 / 外键 / 注释），不碰数据；目标多出来的表默认不删。
"use strict";

/* global escapeHtml, DbViews, DbDdl, DbDesign */

window.DbCompare = (() => {
  const family = (type) => (type === "pglite" ? "postgres" : type);

  function create({ ctx, panel, tab }) {
    const c = {
      ctx, panel, tab,
      el: document.createElement("div"),
      left: { sourceId: tab.sourceId, group: tab.group || "" },
      right: { sourceId: "", group: "" },
      groups: new Map(), // sourceId -> [{ name, kind }]
      items: [],
      running: false,
      seq: 0,
    };
    c.el.className = "dbx";
    c.el.innerHTML = `
      <div class="dbx-pick">
        <div class="dbx-side" data-side="left"><span class="dbx-label">来源 <small>以它为准</small></span><span class="dbx-selects"></span></div>
        <button class="db-btn sm dbx-swap" data-xact="swap" data-tip="交换来源和目标" aria-label="交换来源和目标">${DbViews.icon("compare")}</button>
        <div class="dbx-side" data-side="right"><span class="dbx-label">目标 <small>要被修改的库</small></span><span class="dbx-selects"></span></div>
        <span class="db-flex-spacer"></span>
        <button class="db-btn sm" data-xact="objects" data-tip="比较表、视图、触发器、函数和存储过程">对象与双栏 DDL</button>
        <button class="db-btn sm accent" data-xact="compare">${DbViews.icon("search")}<span>比较</span></button>
      </div>
      <div class="dbx-body">
        <div class="dbx-list"><div class="dbx-empty">选好来源和目标后点「比较」。常见用法：开发库 → 测试库 / 生产库，把表结构改动同步过去。</div></div>
        <div class="dbx-script">
          <div class="dbx-script-bar"><span class="dbx-script-title">同步脚本</span><span class="db-flex-spacer"></span>
            <button class="db-btn sm" data-xact="copy" disabled>${DbViews.icon("copy")}<span>复制</span></button>
            <button class="db-btn sm" data-xact="console" disabled data-tip="在目标库的 SQL 控制台里打开，可以先改再执行">${DbViews.icon("console")}<span>在控制台打开</span></button>
            <button class="db-btn sm accent" data-xact="run" disabled>${DbViews.icon("play")}<span>执行到目标</span></button>
          </div>
          <div class="dbx-script-body"><div class="dbx-empty">还没有要同步的内容。</div></div>
        </div>
      </div>`;
    bind(c);
    renderPickers(c);
    const other = panel.sources().find((s) => s.id !== tab.sourceId && family(s.type) === family(tab.dialect));
    if (other) c.right.sourceId = other.id;
    loadGroups(c, c.left.sourceId).then(() => renderPickers(c));
    if (c.right.sourceId) loadGroups(c, c.right.sourceId).then(() => { pickDefaultGroup(c, "right"); renderPickers(c); });
    return { el: c.el, refresh: () => compare(c), dispose: () => {}, isDirty: () => false, focus: () => {} };
  }

  async function loadGroups(c, sourceId) {
    if (!sourceId || c.groups.has(sourceId)) return;
    const list = await c.panel.groupsOf(sourceId).catch(() => []);
    c.groups.set(sourceId, list || []);
  }

  function pickDefaultGroup(c, side) {
    const s = c[side];
    const list = c.groups.get(s.sourceId) || [];
    if (list.some((g) => g.name === s.group)) return;
    const same = list.find((g) => g.name === c.left.group);
    s.group = same ? same.name : list[0] ? list[0].name : "";
  }

  function renderPickers(c) {
    const sources = c.panel.sources();
    for (const side of ["left", "right"]) {
      const s = c[side];
      const host = c.el.querySelector(`.dbx-side[data-side="${side}"] .dbx-selects`);
      const groups = c.groups.get(s.sourceId) || [];
      host.innerHTML = DbViews.dbSelect({
        value: s.sourceId, inputClass: `dbx-src-${side}`, ariaLabel: "数据源",
        options: [{ value: "", label: "选择数据源" }, ...sources.map((src) => ({ value: src.id, label: `${src.name}（${(DbViews.TYPE_META[src.type] || {}).label || src.type}）` }))],
      }) + DbViews.dbSelect({
        value: s.group, inputClass: `dbx-grp-${side}`, ariaLabel: "库 / schema",
        options: groups.length ? groups.map((g) => ({ value: g.name, label: g.name })) : [{ value: "", label: s.sourceId ? "读取中…" : "库 / schema" }],
      });
    }
  }

  function scopeOf(c, side) {
    const s = c[side];
    const src = c.panel.sources().find((x) => x.id === s.sourceId);
    if (!src) return null;
    const g = (c.groups.get(s.sourceId) || []).find((x) => x.name === s.group);
    const kind = g ? g.kind : ["mysql", "sqlite", "clickhouse"].includes(src.type) ? "db" : "schema";
    return {
      sourceId: src.id, name: src.name, dialect: src.type, readOnly: !!src.readOnly, group: s.group,
      db: kind === "db" ? s.group || null : null, schema: kind === "schema" ? s.group || null : null,
    };
  }

  // ---------------------------------------------------------------------------
  // 比较
  // ---------------------------------------------------------------------------

  function normType(dialect, t) {
    let s = String(t || "").toLowerCase().replace(/\s+/g, " ").trim();
    if (dialect === "mysql") s = s.replace(/^(tinyint|smallint|mediumint|int|bigint)\(\d+\)/, "$1");
    return s;
  }

  function normDefault(v) {
    const s = v == null ? "" : String(v).trim();
    if (/^nextval\(/i.test(s)) return "nextval";
    return s.replace(/^\((.*)\)$/, "$1").toLowerCase();
  }

  function fkSig(fk) {
    return `${fk.columns.join(",").toLowerCase()}>${String(fk.refTable).toLowerCase()}(${fk.refColumns.join(",").toLowerCase()})`;
  }

  /** 以目标为原结构、来源为期望结构，键按名字对齐后交给 DbDdl.alterTable */
  function diffModels(dialect, dst, src) {
    const orig = {
      table: dst.table, comment: dst.comment,
      columns: dst.columns.map((col) => ({ ...col, key: `c:${col.name.toLowerCase()}` })),
      indexes: dst.indexes.filter((i) => !i.primary && !i.constraint).map((i) => ({ ...i, key: `i:${i.name.toLowerCase()}` })),
      fks: dst.fks.map((f) => ({ ...f, key: `f:${fkSig(f)}` })),
    };
    const origCols = new Map(orig.columns.map((col) => [col.key, col]));
    const next = {
      table: dst.table, comment: src.comment,
      columns: src.columns.map((col) => {
        const key = `c:${col.name.toLowerCase()}`;
        const o = origCols.get(key);
        const out = { ...col, key, name: o ? o.name : col.name };
        if (o) {
          if (normType(dialect, o.type) === normType(dialect, col.type)) out.type = o.type;
          if (normDefault(o.defaultValue) === normDefault(col.defaultValue)) out.defaultValue = o.defaultValue;
          out.isPk = o.isPk;
          out.autoIncrement = o.autoIncrement;
          out.extra = o.extra;
        }
        return out;
      }),
      indexes: src.indexes.filter((i) => !i.primary && !i.constraint).map((i) => ({ ...i, key: `i:${i.name.toLowerCase()}` })),
      fks: src.fks.map((f) => ({ ...f, key: `f:${fkSig(f)}` })),
    };
    const has = (list, key) => list.some((x) => x.key === key);
    for (const col of orig.columns) if (!has(next.columns, col.key)) next.columns.push({ ...col, dropped: true });
    for (const i of orig.indexes) if (!has(next.indexes, i.key)) next.indexes.push({ ...i, dropped: true });
    for (const f of orig.fks) if (!has(next.fks, f.key)) next.fks.push({ ...f, dropped: true });
    // 索引只按「列 + 唯一」比较：同名不同定义才重建
    for (const i of next.indexes) {
      const o = orig.indexes.find((x) => x.key === i.key);
      if (o && !i.dropped && o.columns.join(",").toLowerCase() === i.columns.join(",").toLowerCase() && !!o.unique === !!i.unique) Object.assign(i, { name: o.name, columns: o.columns });
    }
    // FK 名字可能不同（自动命名），签名一致就当同一个
    for (const f of next.fks) {
      const o = orig.fks.find((x) => x.key === f.key);
      if (o && !f.dropped) Object.assign(f, { name: o.name, refGroup: o.refGroup, columns: o.columns, refColumns: o.refColumns, refTable: o.refTable });
    }
    if (!(DbDdl.caps(dialect) || {}).tableComment || (src.comment || "") === (dst.comment || "")) next.comment = orig.comment;
    return { orig, next };
  }

  function describe(orig, next) {
    const parts = [];
    const origCols = new Map(orig.columns.map((x) => [x.key, x]));
    const added = next.columns.filter((x) => !x.dropped && !origCols.has(x.key)).map((x) => x.name);
    const dropped = next.columns.filter((x) => x.dropped).map((x) => x.name);
    const changed = next.columns.filter((x) => !x.dropped && origCols.has(x.key)).filter((x) => {
      const o = origCols.get(x.key);
      return x.type !== o.type || !!x.nullable !== !!o.nullable || (x.defaultValue || "") !== (o.defaultValue || "") || (x.comment || "") !== (o.comment || "");
    }).map((x) => x.name);
    if (added.length) parts.push(`加列 ${added.join("、")}`);
    if (changed.length) parts.push(`改列 ${changed.join("、")}`);
    if (dropped.length) parts.push(`删列 ${dropped.join("、")}`);
    const idxAdd = next.indexes.filter((i) => !i.dropped && !orig.indexes.some((o) => o.key === i.key)).length;
    const idxDrop = next.indexes.filter((i) => i.dropped).length;
    if (idxAdd || idxDrop) parts.push(`索引 +${idxAdd} −${idxDrop}`);
    const fkAdd = next.fks.filter((f) => !f.dropped && !orig.fks.some((o) => o.key === f.key)).length;
    const fkDrop = next.fks.filter((f) => f.dropped).length;
    if (fkAdd || fkDrop) parts.push(`外键 +${fkAdd} −${fkDrop}`);
    if ((next.comment || "") !== (orig.comment || "")) parts.push("表注释");
    return parts.join(" · ");
  }

  async function compare(c) {
    const L = scopeOf(c, "left");
    const R = scopeOf(c, "right");
    if (!L || !R) return c.ctx.toast("先选好来源和目标", "warning", 2000);
    if (L.sourceId === R.sourceId && L.group === R.group) return c.ctx.toast("来源和目标是同一个库", "warning", 2000);
    invalidate(c);
    const seq = ++c.seq;
    c.L = L;
    c.R = R;
    c.sameFamily = family(L.dialect) === family(R.dialect);
    const list = c.el.querySelector(".dbx-list");
    list.innerHTML = `<div class="dbx-empty"><span class="db-mini-spinner"></span> 正在读取两边的表结构…</div>`;
    const [lt, rt] = await Promise.all([
      c.ctx.api.dbListTables(L.sourceId, L.db, L.schema).catch((e) => ({ ok: false, error: e.message })),
      c.ctx.api.dbListTables(R.sourceId, R.db, R.schema).catch((e) => ({ ok: false, error: e.message })),
    ]);
    if (seq !== c.seq) return;
    if (!lt.ok || !rt.ok) {
      list.innerHTML = `<div class="dbx-empty err">读取失败：${escapeHtml((!lt.ok ? lt.error : rt.error) || "")}</div>`;
      return;
    }
    const lTables = lt.tables.filter((t) => t.kind !== "view");
    const rTables = rt.tables.filter((t) => t.kind !== "view");
    const rMap = new Map(rTables.map((t) => [t.name.toLowerCase(), t]));
    const lMap = new Map(lTables.map((t) => [t.name.toLowerCase(), t]));
    const items = [];
    const queue = [];
    for (const t of lTables) {
      const other = rMap.get(t.name.toLowerCase());
      const item = { name: t.name, status: other ? "pending" : "create", dstName: other ? other.name : t.name, srcComment: t.comment, dstComment: other ? other.comment : "" };
      items.push(item);
      queue.push(item);
    }
    for (const t of rTables) if (!lMap.has(t.name.toLowerCase())) items.push({ name: t.name, dstName: t.name, status: "extra", checked: false });
    c.items = items;
    renderList(c);
    let done = 0;
    const worker = async () => {
      while (queue.length && seq === c.seq) {
        const item = queue.shift();
        item.src = await DbDesign.loadModel(c.ctx, L, item.name, item.srcComment);
        if (item.status !== "create") item.dst = await DbDesign.loadModel(c.ctx, R, item.dstName, item.dstComment);
        evaluate(c, item);
        done++;
        if (done % 6 === 0 || !queue.length) renderList(c);
      }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    if (seq !== c.seq) return;
    renderList(c);
    renderScript(c);
  }

  /** 外键指向本库时去掉库名：来源库里的 FK 指向 dev.orders，同步到目标后应指向目标库自己的 orders */
  function localizeFks(model, group) {
    if (!model) return;
    const own = String(group || "").toLowerCase();
    for (const f of model.fks) if (f.refGroup && String(f.refGroup).toLowerCase() === own) f.refGroup = "";
  }

  function evaluate(c, item) {
    const { R } = c;
    localizeFks(item.src, c.L.group);
    localizeFks(item.dst, R.group);
    if (!item.src) { item.status = "error"; item.note = "读不到来源表结构"; return; }
    if (item.status === "create") {
      item.checked = true;
      item.note = `${item.src.columns.length} 列`;
      if (c.sameFamily) {
        // SQLite 的外键没有名字（读出来是 fk_0 / fk_1），建表时换成可读的 fk_<表>_<引用表>
        const used = new Set();
        const fks = item.src.fks.map((f) => {
          if (!/^fk_\d+$/.test(f.name)) return f;
          let name = `fk_${item.src.table}_${f.refTable}`;
          for (let k = 2; used.has(name); k++) name = `fk_${item.src.table}_${f.refTable}_${k}`;
          used.add(name);
          return { ...f, name };
        });
        const model = { ...item.src, columns: item.src.columns.map((x) => ({ ...x, key: `c:new:${x.name}` })), indexes: item.src.indexes.filter((i) => !i.primary && !i.constraint), fks };
        const plan = DbDdl.createTable(R.dialect, R, model);
        item.statements = plan.statements;
        item.warnings = plan.errors;
      }
      return;
    }
    if (!item.dst) { item.status = "error"; item.note = "读不到目标表结构"; return; }
    const { orig, next } = diffModels(R.dialect, item.dst, item.src);
    const plan = c.sameFamily ? DbDdl.alterTable(R.dialect, R, orig, next) : { statements: [], warnings: [], errors: [] };
    item.note = describe(orig, next);
    item.statements = plan.statements;
    item.warnings = [...(plan.warnings || []), ...(plan.errors || [])];
    item.destructive = plan.destructive || [];
    item.status = item.note ? "alter" : "same";
    item.checked = item.status === "alter";
  }

  const STATUS = {
    pending: ["比较中", "dim"], same: ["相同", "same"], create: ["目标缺少", "create"], alter: ["结构不同", "alter"],
    extra: ["目标多出", "extra"], error: ["读取失败", "error"],
  };

  function renderList(c) {
    const list = c.el.querySelector(".dbx-list");
    const order = { create: 0, alter: 1, extra: 2, error: 3, pending: 4, same: 5 };
    const items = c.items.slice().sort((a, b) => order[a.status] - order[b.status] || a.name.localeCompare(b.name));
    const count = (st) => c.items.filter((i) => i.status === st).length;
    const summary = `<div class="dbx-summary">
      <span class="dbx-chip create">目标缺少 ${count("create")}</span><span class="dbx-chip alter">结构不同 ${count("alter")}</span>
      <span class="dbx-chip extra">目标多出 ${count("extra")}</span><span class="dbx-chip same">相同 ${count("same")}</span>
      ${c.sameFamily === false ? '<span class="dbx-warn">两边数据库类型不同：只列出差异，不生成脚本</span>' : ""}</div>`;
    list.innerHTML = summary + (items.length ? items.map((it) => {
      const [label, cls] = STATUS[it.status];
      const selectable = c.sameFamily && ["create", "alter", "extra"].includes(it.status);
      const note = it.status === "extra" ? "来源里没有这张表；勾选会在目标删除它" : it.note || "";
      return `<label class="dbx-item ${cls}" data-name="${escapeHtml(it.name)}">
        <input type="checkbox" ${selectable ? "" : "disabled"} ${it.checked && selectable ? "checked" : ""} />
        <span class="dbx-badge ${cls}">${label}</span>
        <span class="dbx-name">${escapeHtml(it.name)}</span>
        <span class="dbx-note">${escapeHtml(note)}</span>
        ${it.warnings && it.warnings.length ? `<span class="dbx-item-warn" data-tip="${escapeHtml(it.warnings.join("；"))}">${DbViews.icon("warn")}</span>` : ""}
      </label>`;
    }).join("") : `<div class="dbx-empty">两边都没有表。</div>`);
  }

  /** 选中项的脚本：先建表（被引用的先建），再改表，最后删表 */
  function scriptOf(c) {
    const chosen = c.items.filter((i) => i.checked && c.sameFamily);
    const creates = chosen.filter((i) => i.status === "create");
    const names = new Set(creates.map((i) => i.name.toLowerCase()));
    const ordered = [];
    const visit = (item, stack = new Set()) => {
      if (ordered.includes(item) || stack.has(item)) return;
      stack.add(item);
      for (const fk of item.src.fks) {
        const dep = creates.find((x) => x.name.toLowerCase() === String(fk.refTable).toLowerCase() && x !== item);
        if (dep && names.has(dep.name.toLowerCase())) visit(dep, stack);
      }
      ordered.push(item);
    };
    creates.forEach((i) => visit(i));
    const out = [];
    for (const i of ordered) out.push({ item: i, sql: i.statements || [] });
    for (const i of chosen.filter((x) => x.status === "alter")) out.push({ item: i, sql: i.statements || [] });
    for (const i of chosen.filter((x) => x.status === "extra")) out.push({ item: i, sql: [`DROP TABLE ${DbDdl.tableRef(c.R.dialect, c.R, i.dstName)}`] });
    return out;
  }

  function renderScript(c) {
    const body = c.el.querySelector(".dbx-script-body");
    const blocks = scriptOf(c).filter((b) => b.sql.length);
    const total = blocks.reduce((n, b) => n + b.sql.length, 0);
    c.statements = blocks.flatMap((b) => b.sql);
    for (const act of ["copy", "console", "run"]) c.el.querySelector(`[data-xact="${act}"]`).disabled = !total || c.running;
    if (c.R && c.R.readOnly) c.el.querySelector('[data-xact="run"]').disabled = true;
    const title = c.el.querySelector(".dbx-script-title");
    title.textContent = total ? `同步脚本 · ${total} 条语句` : "同步脚本";
    title.dataset.tip = total ? `执行目标：${c.R.name} / ${c.R.group}` : "";
    if (!total) {
      body.innerHTML = `<div class="dbx-empty">${c.items.length ? "勾选左侧要同步的表。" : "还没有要同步的内容。"}</div>`;
      return;
    }
    const hl = (sql) => (window.DbSql ? DbSql.highlight(sql, c.R.dialect) : escapeHtml(sql));
    body.innerHTML = blocks.map((b) => `<div class="dbx-block"><div class="dbx-block-title">-- ${escapeHtml(b.item.name)}（${STATUS[b.item.status][0]}）</div><pre>${hl(b.sql.map((s) => s + ";").join("\n"))}</pre></div>`).join("");
  }

  async function run(c) {
    if (!c.statements || !c.statements.length || c.running) return;
    const drops = c.items.filter((i) => i.checked && i.status === "extra").map((i) => i.name);
    const destructive = c.items.filter((i) => i.checked && i.status === "alter").flatMap((i) => i.destructive || []);
    const cap = DbDdl.caps(c.R.dialect) || {};
    const lines = [];
    if (drops.length) lines.push(`• 删除表：${drops.join("、")}`);
    for (const d of destructive) lines.push(`• ${d}`);
    const seq = c.seq;
    const statements = c.statements;
    const ok = await c.ctx.confirmDialog({
      title: "执行同步脚本",
      message: `将在「${c.R.name} / ${c.R.group}」上执行 ${c.statements.length} 条语句。${lines.length ? `\n\n会影响已有数据：\n${lines.join("\n")}` : ""}\n\n${cap.transactional ? "整体在一个事务里执行，失败会回滚。" : "这个数据库的结构修改不能回滚，失败时前面已执行的语句会保留。"}确认执行？`,
      okText: "执行", danger: true,
    });
    if (!ok || seq !== c.seq || c.statements !== statements || c.running || c.R.readOnly) return;
    c.running = true;
    renderScript(c);
    const res = await DbDesign.runStatements(c.ctx, { sourceId: c.R.sourceId, db: c.R.db, schema: c.R.schema }, c.statements, !!cap.transactional);
    c.running = false;
    if (!res.ok) {
      c.ctx.showErrorToast(`第 ${res.index + 1} 条执行失败：${res.error}${res.tx ? "（已回滚）" : res.applied ? `（前 ${res.applied} 条已生效）` : ""}`);
      renderScript(c);
      return;
    }
    c.ctx.toast(`已同步：执行 ${res.applied} 条语句`, "success", 2600);
    c.panel.afterStructureChange(c.R.sourceId, c.R.group);
    compare(c);
  }

  function invalidate(c) {
    c.seq++;
    c.items = [];
    c.statements = [];
    c.el.querySelector(".dbx-list").replaceChildren();
    renderScript(c);
  }

  function bind(c) {
    c.el.addEventListener("change", async (ev) => {
      const t = ev.target;
      for (const side of ["left", "right"]) {
        if (t.classList.contains(`dbx-src-${side}`)) {
          invalidate(c);
          c[side].sourceId = t.value;
          c[side].group = "";
          renderPickers(c);
          await loadGroups(c, t.value);
          pickDefaultGroup(c, side);
          renderPickers(c);
          return;
        }
        if (t.classList.contains(`dbx-grp-${side}`)) {
          invalidate(c);
          c[side].group = t.value;
          return;
        }
      }
      const box = t.closest(".dbx-item input[type=checkbox]");
      if (box) {
        const item = c.items.find((i) => i.name === box.closest(".dbx-item").dataset.name);
        if (item) item.checked = box.checked;
        renderScript(c);
      }
    });
    c.el.addEventListener("click", (ev) => {
      const btn = ev.target.closest("[data-xact]");
      if (!btn) return;
      const act = btn.dataset.xact;
      if (act === "objects") {
        const L = scopeOf(c, "left"), R = scopeOf(c, "right");
        if (!L || !R || (L.sourceId === R.sourceId && L.group === R.group)) return c.ctx.toast("请先选好不同的来源和目标", "warning");
        import("./workbench/schema.mjs").then(mod => mod.inspectSchema(c.ctx.api, L, R)).catch(error => c.ctx.showErrorToast(error.message));
      } else if (act === "compare") compare(c);
      else if (act === "swap") {
        invalidate(c);
        [c.left, c.right] = [c.right, c.left];
        renderPickers(c);
      } else if (act === "copy") copyText(c.statements.map((s) => s + ";").join("\n"), "脚本已复制", 1500);
      else if (act === "console") c.panel.openSqlInConsole({ sourceId: c.R.sourceId, group: c.R.group }, c.statements.map((s) => s + ";").join("\n\n"));
      else if (act === "run") run(c);
    });
  }

  return { create, diffModels };
})();
