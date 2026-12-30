"use strict";

/* global DbViews, DbConsole, escapeHtml */

window.DbPanelSources = {
  create(env) {
    const {
      dp, panelEl, renderTree, refreshSources, sourceById, toggleSourceNode, renderSideFoot,
      findNode, openConsoleTab, reloadSource, reloadGroup, openTableTab, renderTabs, renderContent,
      applyAgentPermissions, agentModeOf, AGENT_MODE_LABELS,
      openDesignTab, openObjectsTab, openErTab, openCompareTab, dropOrTruncateFromTree,
    } = env;
  // ---------------------------------------------------------------------------
  // 数据源对话框
  // ---------------------------------------------------------------------------

  function openSourceDialog(source) {
    closeDialog();
    const el = document.createElement("div");
    el.className = "db-dialog-overlay";
    el.innerHTML = DbViews.sourceDialog(source, dp.drivers);
    panelEl().appendChild(el);
    dp.dialog = { type: "source", source, el };
    const nameInput = el.querySelector('[data-field="name"]');
    if (nameInput) nameInput.focus();
  }

  function closeDialog() {
    if (dp.dialog) {
      dp.dialog.el.remove();
      dp.dialog = null;
    }
  }

  // ---------------------------------------------------------------------------
  // 库/schema 可见性选择器（激活子集，性能与排版）
  // ---------------------------------------------------------------------------

  /** 开/关选择器弹层；anchor 为 scope 行元素 */
  function toggleGroupPicker(src, anchor) {
    if (dp.dialog && dp.dialog.type === "groups" && dp.dialog.source.id === src.id) return closeDialog();
    closeDialog();
    const node = dp.nodes.get(src.id);
    if (!node || !node.children) return;
    const el = document.createElement("div");
    el.className = "db-pop db-scope-pop";
    el.innerHTML = DbViews.groupPicker(src, node);
    panelEl().appendChild(el);
    dp.dialog = { type: "groups", source: src, el };
    positionGroupPicker(anchor, el);
    el.addEventListener("pointerdown", (ev) => ev.stopPropagation());
    el.addEventListener("change", onGroupPickerChange);
    el.addEventListener("click", onGroupPickerClick);
    setTimeout(() => document.addEventListener("pointerdown", () => closeDialog(), { once: true }), 0);
  }

  function positionGroupPicker(anchor, el) {
    const r = anchor.getBoundingClientRect();
    const pr = panelEl().getBoundingClientRect();
    const er = el.getBoundingClientRect();
    const maxTop = Math.max(8, pr.height - er.height - 8);
    const maxLeft = Math.max(8, pr.width - er.width - 8);
    el.style.top = Math.max(8, Math.min(r.bottom - pr.top + 4, maxTop)) + "px";
    el.style.left = Math.max(8, Math.min(r.left - pr.left, maxLeft)) + "px";
  }

  function filterGroupPicker(value) {
    if (!dp.dialog || dp.dialog.type !== "groups") return;
    const needle = String(value || "").trim().toLowerCase();
    let visible = 0;
    for (const input of dp.dialog.el.querySelectorAll("input[data-grp-name]")) {
      const row = input.closest(".db-pop-check");
      const matches = !needle || String(input.dataset.grpName || "").toLowerCase().includes(needle);
      if (row) row.hidden = !matches;
      if (matches) visible++;
    }
    const empty = dp.dialog.el.querySelector(".db-scope-empty");
    if (empty) empty.hidden = visible > 0;
  }

  function onGroupPickerChange(e) {
    const input = e.target.closest("input[data-grp-name]");
    if (!input || !dp.dialog) return;
    const src = dp.dialog.source;
    const node = dp.nodes.get(src.id);
    const all = (node && node.children ? node.children : []).map((g) => g.name);
    const selected = new Set(Array.isArray(src.activeGroups) ? src.activeGroups : all);
    if (input.checked) selected.add(input.dataset.grpName);
    else selected.delete(input.dataset.grpName);
    applyGroupSelection(src, all, selected);
  }

  function onGroupPickerClick(e) {
    const btn = e.target.closest("[data-scope]");
    if (!btn || !dp.dialog) return;
    const src = dp.dialog.source;
    const node = dp.nodes.get(src.id);
    const all = (node && node.children ? node.children : []).map((g) => g.name);
    applyGroupSelection(src, all, btn.dataset.scope === "all" ? new Set(all) : new Set());
    syncGroupPickerChecks(src);
  }

  function syncGroupPickerChecks(src) {
    const active = Array.isArray(src.activeGroups) ? new Set(src.activeGroups) : null;
    for (const input of dp.dialog.el.querySelectorAll("input[data-grp-name]")) {
      input.checked = active ? active.has(input.dataset.grpName) : true;
    }
  }

  /** 提交选择：全选 → 存 null（后续新增库自动可见）；子集/空集 → 存数组。乐观渲染 + 持久化 */
  async function applyGroupSelection(src, all, selected) {
    src.activeGroups = selected.size >= all.length ? null : all.filter((n) => selected.has(n));
    renderTree();
    try {
      const res = await env.ctx.api.dbSetActiveGroups(src.id, src.activeGroups);
      if (!res.ok) {
        env.ctx.showErrorToast(`保存库/schema 选择失败：${res.error}`);
        refreshSources(); // 回滚到持久化状态
      }
    } catch (error) {
      env.ctx.showErrorToast(`保存库/schema 选择失败：${error.message || error}`);
      refreshSources(); // 回滚到持久化状态
    }
  }

  function dialogSourcePayload() {
    const d = dp.dialog;
    if (!d) return null;
    const base = { ...d.source };
    for (const input of d.el.querySelectorAll("[data-field]")) {
      const field = input.dataset.field;
      const value = input.type === "checkbox" ? input.checked : input.value;
      if (field.startsWith("ssh.")) {
        base.ssh = base.ssh || {};
        const key = field.slice(4);
        if (key === "password" || key === "passphrase") {
          if (value) base.ssh[key] = value;
          else delete base.ssh[key];
        } else {
          base.ssh[key] = field === "ssh.port" ? Number(value) : value;
        }
      } else if (field.startsWith("ssl.")) {
        base.ssl = base.ssl || {};
        const key = field.slice(4);
        base.ssl[key] = key === "enabled" ? !!value : value;
      } else if (field === "port") {
        base.port = Number(value);
      } else if (field === "password") {
        if (value) base.password = value; // 留空 = 不变
      } else if (field === "savePassword") {
        base.savePassword = value;
        if (!value) base.password = ""; // 取消保存 → 清除
      } else {
        base[field] = value;
      }
    }
    if (base.ssh) base.ssh.enabled = !!base.ssh.enabled;
    return base;
  }

  async function saveSourceFromDialog() {
    const payload = dialogSourcePayload();
    if (!payload) return;
    if (!payload.name || !payload.name.trim()) return env.ctx.toast("请填写名称", "warning");
    if (payload.type === "sqlite" && !payload.filePath) return env.ctx.toast("请选择 SQLite 文件", "warning");
    let res;
    try {
      res = await env.ctx.api.dbSaveSource(payload, payload.id);
    } catch (error) {
      return env.ctx.showErrorToast(`保存失败：${error.message || error}`);
    }
    if (!res.ok) return env.ctx.showErrorToast(`保存失败：${res.error}`);
    closeDialog();
    env.ctx.toast("数据源已保存", "info", 1800);
    refreshSources();
    // 新数据源自动展开连接
    if (res.source && !dp.nodes.get(res.source.id)) {
      dp.nodes.set(res.source.id, { expanded: false, loading: false, children: null });
    }
    if (res.source) {
      const src = sourceById(res.source.id);
      if (src && src.type !== "sqlite") toggleSourceNode(src);
    }
  }

  async function testConnectionInDialog() {
    const payload = dialogSourcePayload();
    const resultEl = dp.dialog.el.querySelector(".db-test-result");
    resultEl.hidden = false;
    resultEl.innerHTML = `<span class="db-mini-spinner"></span><span>连接中…</span>`;
    try {
      const res = await env.ctx.api.dbTestConnection(payload);
      if (res.ok) {
        resultEl.className = "db-test-result ok";
        resultEl.innerHTML = `${DbViews.icon("check")}<span>连接成功 · ${escapeHtml(res.serverVersion || "")} · ${res.latencyMs} ms</span>`;
      } else if (res.driverMissing) {
        resultEl.className = "db-test-result err";
        resultEl.innerHTML = `${DbViews.icon("warn")}<span>驱动未安装</span>
          <button class="db-btn sm accent" data-action="install-driver" data-driver="${res.driverId}">一键安装</button>`;
      } else {
        resultEl.className = "db-test-result err";
        resultEl.innerHTML = `${DbViews.icon("warn")}<span>${escapeHtml(res.error)}</span>`;
      }
    } catch (error) {
      resultEl.className = "db-test-result err";
      resultEl.innerHTML = `${DbViews.icon("warn")}<span>${escapeHtml(error.message || String(error))}</span>`;
    }
  }

  // ---------------------------------------------------------------------------
  // 驱动安装
  // ---------------------------------------------------------------------------

  const driverInstalls = new Map(); // driverId -> { lines: [], opId, resolve }

  async function offerDriverInstall(driverId) {
    const driver = dp.drivers.find((d) => d.id === driverId);
    const ok = await env.ctx.confirmDialog({
      title: "安装数据库驱动",
      message: `${driver ? driver.label : driverId} 驱动未安装。一键安装（npm，约几十秒）？`,
      okText: "安装",
    });
    if (!ok) return false;
    return installDriver(driverId);
  }

  const DRIVER_UI_TIMEOUT_MS = 6 * 60 * 1000;

  function installDriver(driverId) {
    if (driverInstalls.has(driverId)) return driverInstalls.get(driverId).promise;
    const opId = `drv-${Date.now()}`;
    let resolveRef;
    const promise = new Promise((resolve) => (resolveRef = resolve));
    const inst = { lines: [], opId, resolve: resolveRef, promise, timer: null };
    driverInstalls.set(driverId, inst);
    showDriverProgress(driverId);
    // UI 级兜底超时：主进程异常未回包时也不能让安装状态卡死
    inst.timer = setTimeout(() => finishInstall(driverId, { ok: false, error: "安装超时" }), DRIVER_UI_TIMEOUT_MS);
    env.ctx.api.dbInstallDriver(driverId, opId).then((res) => finishInstall(driverId, res));
    return promise;
  }

  function finishInstall(driverId, res) {
    const inst = driverInstalls.get(driverId);
    if (!inst) return;
    clearTimeout(inst.timer);
    inst.phase = res && res.ok ? "done" : "error";
    if (!res || !res.ok) inst.lines.push((res && res.error) || "未知错误");
    showDriverProgress(driverId);
    setTimeout(async () => {
      driverInstalls.delete(driverId);
      if (!driverInstalls.size) {
        const holder = document.getElementById("db-driver-holder");
        if (holder) holder.remove();
      }
      const lst = await env.ctx.api.dbDriverStatus();
      if (lst.ok) {
        dp.drivers = lst.drivers;
        renderSideFoot();
      }
      inst.resolve(!!(res && res.ok));
    }, 1200);
  }

  function onDriverProgress(msg) {
    for (const [driverId, inst] of driverInstalls) {
      if (inst.opId !== msg.opId) continue;
      if (msg.line) inst.lines.push(msg.line);
      if (msg.phase) inst.phase = msg.phase;
      showDriverProgress(driverId);
    }
  }

  function showDriverProgress(driverId) {
    const inst = driverInstalls.get(driverId);
    if (!inst) return;
    const driver = dp.drivers.find((d) => d.id === driverId);
    let holder = document.getElementById("db-driver-holder");
    if (!holder) {
      holder = document.createElement("div");
      holder.id = "db-driver-holder";
      panelEl().appendChild(holder);
    }
    holder.innerHTML = DbViews.driverProgress(
      `安装 ${driver ? driver.label : driverId} 驱动`,
      inst.lines,
      inst.phase || "log"
    );
    if (driverInstalls.size === 0) holder.remove();
    const log = holder.querySelector(".db-driver-log");
    if (log) log.scrollTop = log.scrollHeight;
  }

  // ---------------------------------------------------------------------------
  // 右键菜单
  // ---------------------------------------------------------------------------

  function onPanelContextMenu(e) {
    const node = e.target.closest(".dbt-node");
    if (!node) {
      closeCtxMenu();
      return;
    }
    e.preventDefault();
    closeCtxMenu();
    const src = sourceById(node.dataset.source);
    if (!src) return;
    const items = [];
    if (node.dataset.kind === "source") {
      items.push(
        { id: "connect", label: src.runtime && src.runtime.connected ? "断开连接" : "连接", icon: "plug" },
        { id: "console", label: "SQL 控制台", icon: "console" },
        { id: "reference-chat", label: "在对话中引用", icon: "db" },
        { id: "refresh", label: "刷新", icon: "refresh" },
        { id: "agent-permission", label: `AI 权限：${agentPermissionLabel(src)}…`, icon: "spark" },
        "-",
        { id: "edit", label: "编辑数据源", icon: "edit" },
        { id: "delete", label: "删除数据源", icon: "trash", danger: true }
      );
    } else if (node.dataset.kind === "table") {
      const designable = !!(window.DbDdl && DbDdl.caps(src.type)) && !src.readOnly;
      items.push(
        { id: "open", label: "查看数据", icon: "table" },
        { id: "design", label: designable ? "设计表" : "查看结构", icon: "edit" },
        { id: "reference-chat", label: "在对话中引用", icon: "db" },
        { id: "ddl", label: "查看 DDL", icon: "ddl" },
        { id: "copy-name", label: "复制表名", icon: "copy" }
      );
      if (!src.readOnly) items.push("-", { id: "truncate", label: "清空数据…", icon: "revert", danger: true }, { id: "drop", label: "删除表…", icon: "trash", danger: true });
    } else if (node.dataset.kind === "db" || node.dataset.kind === "schema") {
      const designable = !!(window.DbDdl && DbDdl.caps(src.type)) && !src.readOnly;
      items.push(
        { id: "objects", label: "表清单", icon: "column" },
        ...(designable ? [{ id: "new-table", label: "新建表…", icon: "plus" }] : []),
        { id: "er", label: "ER 图", icon: "link" },
        ...(designable ? [{ id: "compare", label: "结构对比 / 同步…", icon: "compare" }] : []),
        { id: "console", label: "在此打开 SQL 控制台", icon: "console" },
        { id: "reference-chat", label: "在对话中引用", icon: "db" },
        { id: "refresh-grp", label: "刷新表列表", icon: "refresh" }
      );
    }
    if (!items.length) return;
    dp.ctxMenu = { node, src, items, x: e.clientX, y: e.clientY };
    renderCtxMenu(e.clientX, e.clientY);
  }

  function agentPermissionLabel(src) {
    const { mode, origin } = agentModeOf(src);
    if (origin === "protected") return "只读保护";
    if (origin === "fullAccess") return "完全权限";
    return origin === "default" ? `跟随全局（${AGENT_MODE_LABELS[mode]}）` : AGENT_MODE_LABELS[mode];
  }

  /** target = "default"（全局默认）或数据源对象；当前项打勾。 */
  function openAgentPermissionMenu(x, y, target) {
    closeCtxMenu();
    const isDefault = target === "default";
    if (!isDefault && target.readOnly) {
      env.ctx.toast(`「${target.name}」已开启只读保护，AI 不能修改；如需放开，先在「编辑数据源」里关闭只读保护`, "warning", 4200);
      return;
    }
    if (env.ctx.state.fullAccess) {
      env.ctx.toast("请先在「设置 → 工作环境」关闭完全权限，再修改数据库 AI 权限。", "info");
      return;
    }
    const current = isDefault ? dp.agentPermissions.defaultMode || "readonly" : (dp.agentPermissions.sources || {})[target.id] || "inherit";
    const mark = (mode) => (mode === current ? "check" : "");
    const items = [];
    if (!isDefault) items.push({ id: "perm:inherit", label: `跟随全局（${AGENT_MODE_LABELS[dp.agentPermissions.defaultMode || "readonly"]}）`, icon: mark("inherit") }, "-");
    items.push(
      { id: "perm:readonly", label: "只读：AI 只能查询", icon: mark("readonly") },
      { id: "perm:ask", label: "修改需确认：每条修改语句都弹窗确认", icon: mark("ask") },
      { id: "perm:full", label: "允许修改：直接执行，高危语句仍确认", icon: mark("full"), danger: true },
    );
    dp.ctxMenu = { permissionTarget: target, items, x, y };
    renderCtxMenu(x, y);
  }

  async function setAgentPermission(target, mode) {
    const isDefault = target === "default";
    const name = isDefault ? "全局默认" : `「${target.name}」`;
    if (mode === "full") {
      const ok = await env.ctx.confirmDialog({
        title: "允许 AI 直接修改数据库",
        message: isDefault
          ? "所有没有单独设置、也没开只读保护的数据源，都会允许 AI 直接执行 INSERT / UPDATE / DELETE。修改立即提交，无法撤销；DROP、TRUNCATE、无 WHERE 的 UPDATE/DELETE 等高危语句仍会逐条询问。\n\n建议只给测试库单独开启，生产库保持只读或开启只读保护。"
          : `AI 将可以直接修改${name}的数据，修改立即提交，无法撤销；高危语句仍会逐条询问。`,
        okText: "允许修改",
        danger: true,
      });
      if (!ok) return;
    }
    const res = await env.ctx.api.dbSetAgentPermission(isDefault ? "default" : target.id, mode);
    if (!res || !res.ok) {
      env.ctx.toast(`设置 AI 权限失败：${(res && res.error) || "未知错误"}`, "error");
      return;
    }
    applyAgentPermissions(res.settings);
    const label = mode === "inherit" ? `跟随全局（${AGENT_MODE_LABELS[res.settings.defaultMode]}）` : AGENT_MODE_LABELS[mode];
    env.ctx.toast(`${name}的 AI 权限已设为：${label}`, "success", 2400);
  }

  function renderCtxMenu(x, y) {
    closeCtxMenu(true);
    const menu = document.createElement("div");
    menu.className = "db-ctx-wrap";
    menu.innerHTML = DbViews.contextMenu(dp.ctxMenu.items);
    document.body.appendChild(menu);
    const rect = menu.firstElementChild.getBoundingClientRect();
    menu.style.left = Math.min(x, window.innerWidth - rect.width - 8) + "px";
    menu.style.top = Math.min(y, window.innerHeight - rect.height - 8) + "px";
    dp.ctxMenu.el = menu;
    menu.addEventListener("click", onCtxMenuClick);
  }

  function closeCtxMenu(keepState) {
    if (dp.ctxMenu && dp.ctxMenu.el) dp.ctxMenu.el.remove();
    // 兜底清理曾因状态被覆盖而失去引用的菜单，保证全局始终只有一个实例。
    document.querySelectorAll(".db-ctx-wrap").forEach((menu) => menu.remove());
    if (!keepState) dp.ctxMenu = null;
  }

  async function onCtxMenuClick(e) {
    const btn = e.target.closest("[data-ctx]");
    if (!btn) return;
    const id = btn.dataset.ctx;
    if (id.startsWith("perm:")) {
      const target = dp.ctxMenu.permissionTarget;
      closeCtxMenu();
      return setAgentPermission(target, id.slice(5));
    }
    const { node, src, x, y } = dp.ctxMenu;
    closeCtxMenu();
    if (id === "agent-permission") return openAgentPermissionMenu(x, y, src);
    const grpName = node.dataset.grp;
    const tableName = node.dataset.table;
    const grp = grpName ? findNode(src.id, grpName) : null;
    switch (id) {
      case "connect":
        if (src.runtime && src.runtime.connected) {
          await env.ctx.api.dbDisconnect(src.id);
          src.runtime = { connected: false };
          const n = dp.nodes.get(src.id);
          if (n) n.children = null;
          renderTree();
        } else {
          toggleSourceNode(src);
        }
        break;
      case "console": openConsoleTab(src, grpName); break;
      case "reference-chat": {
        if (window.ChatComposer) {
          const nodeKind = node.dataset.kind;
          ChatComposer.addDatabaseReference({
            sourceId: src.id,
            name: src.name,
            type: src.type,
            kind: nodeKind === "source" ? "source" : nodeKind === "table" ? "table" : nodeKind,
            group: grpName || "",
            groupKind: grp ? grp.kind : nodeKind === "schema" ? "schema" : "db",
            table: tableName || "",
          });
          if (window.WorkspaceTabs) WorkspaceTabs.activateCurrentSession();
        }
        break;
      }
      case "refresh": {
        reloadSource(src);
        break;
      }
      case "refresh-grp":
        if (grp) reloadGroup(src, grp);
        break;
      case "edit": openSourceDialog(src); break;
      case "delete": deleteSource(src); break;
      case "open": openTableTab(src, grpName, tableName, "table"); break;
      case "ddl": showTableDdl(src, grp, tableName); break;
      case "design": openDesignTab(src, grpName, tableName); break;
      case "objects": openObjectsTab(src, grpName); break;
      case "new-table": openDesignTab(src, grpName, null); break;
      case "er": openErTab(src, grpName); break;
      case "compare": openCompareTab(src, grpName); break;
      case "truncate": dropOrTruncateFromTree(src, grpName, tableName, "truncate"); break;
      case "drop": dropOrTruncateFromTree(src, grpName, tableName, "drop"); break;
      case "copy-name": copyText(tableName); break;
    }
  }

  async function deleteSource(src) {
    const ok = await env.ctx.confirmDialog({
      title: "删除数据源",
      message: `删除「${src.name}」？${src.type === "pglite" ? "沙箱数据将一并清空。" : "仅删除连接配置，不影响远端数据。"}`,
      okText: "删除",
      danger: true,
    });
    if (!ok) return;
    await env.ctx.api.dbDeleteSource(src.id);
    dp.nodes.delete(src.id);
    dp.tabs = dp.tabs.filter((t) => t.sourceId !== src.id);
    if (!dp.tabs.some((t) => t.id === dp.activeTab)) dp.activeTab = dp.tabs.length ? dp.tabs[0].id : null;
    refreshSources();
    renderTabs();
    renderContent();
  }

  async function showTableDdl(src, grp, tableName) {
    const db = grp && grp.kind === "db" ? grp.name : null;
    const schema = grp && grp.kind === "schema" ? grp.name : null;
    let res;
    try {
      res = await env.ctx.api.dbDdl(src.id, { db, schema, table: tableName });
    } catch (error) {
      return env.ctx.showErrorToast(`获取 DDL 失败：${error.message || error}`);
    }
    if (!res.ok) return env.ctx.showErrorToast(`获取 DDL 失败：${res.error}`);
    const id = `tab-${++dp.tabSeq}`;
    const tab = {
      id, kind: "console", sourceId: src.id, dialect: src.type, db, schema,
      title: `${tableName} DDL`, tooltip: `DDL — ${src.name}`,
    };
    tab.controller = DbConsole.create({ ctx: env.ctx, panel: env.api, tab });
    dp.tabs.push(tab);
    dp.activeTab = id;
    tab.controller.el.querySelector(".dbc-input").value = res.ddl + "\n";
    tab.controller.el.querySelector(".dbc-input").dispatchEvent(new Event("input", { bubbles: true }));
    renderTabs();
    renderContent();
  }


    return {
      openSourceDialog, closeDialog, toggleGroupPicker, filterGroupPicker, saveSourceFromDialog,
      testConnectionInDialog, offerDriverInstall, installDriver, onDriverProgress, onPanelContextMenu,
      closeCtxMenu, deleteSource, showTableDdl, openAgentPermissionMenu,
    };
  },
};
