"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const COL_META = [
  { name: "id", type: "bigint", comment: "数据库主键，自增ID" },
  { name: "user_code", type: "varchar(255)", comment: "业务唯一ID" },
  { name: "username", type: "varchar(255)", comment: "用户登录名" },
  { name: "id_card", type: "varchar(255)", comment: "身份证号码" },
  { name: "phone_number", type: "varchar(255)", comment: "手机号码" },
  { name: "status", type: "tinyint", comment: "状态" },
  { name: "deleted_at", type: "datetime", comment: "删除时间" },
  { name: "created_at", type: "datetime", comment: "创建时间" },
];

function createMiniElement(tag = "div") {
  const listeners = new Map();
  const children = [];
  const classes = new Set();
  const el = {
    tagName: tag.toUpperCase(),
    className: "",
    innerHTML: "",
    textContent: "",
    value: "",
    hidden: false,
    disabled: false,
    tabIndex: 0,
    selectionStart: 0,
    selectionEnd: 0,
    style: {},
    dataset: {},
    parentNode: null,
    isConnected: true,
    children,
    classList: {
      add: (...names) => names.forEach((n) => classes.add(n)),
      remove: (...names) => names.forEach((n) => classes.delete(n)),
      toggle: (n, force) => (force === undefined ? (classes.has(n) ? classes.delete(n) : classes.add(n)) : (force ? classes.add(n) : classes.delete(n))),
      contains: (n) => classes.has(n),
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    dispatch(type, ev = {}) {
      const event = {
        type,
        target: el,
        defaultPrevented: false,
        propagationStopped: false,
        preventDefault() { this.defaultPrevented = true; },
        stopPropagation() { this.propagationStopped = true; },
        ...ev,
      };
      for (const fn of listeners.get(type) || []) fn(event);
      return event;
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    focus() {},
    select() {},
    scrollIntoView() {},
    getBoundingClientRect() { return { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30 }; },
    closest() { return null; },
    querySelector(sel) {
      if (el._map && el._map[sel]) return el._map[sel];
      for (const c of children) {
        if (sel.startsWith(".") && c.className && c.className.split(/\s+/).includes(sel.slice(1))) return c;
        const found = c.querySelector && c.querySelector(sel);
        if (found) return found;
      }
      if (sel === ".active" && el.innerHTML && el.innerHTML.includes('class="dbw-item active"')) {
        return createMiniElement("div");
      }
      return null;
    },
    querySelectorAll() { return []; },
  };
  return el;
}

function loadDbGrid() {
  const src = fs.readFileSync(path.join(__dirname, "..", "src", "renderer", "db-panel-grid.js"), "utf8");
  const escapeHtml = (s) => String(s == null ? "" : s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
  const whereInput = createMiniElement("input");
  whereInput.className = "dbg-where";
  const whereClear = createMiniElement("button");
  whereClear.className = "dbg-where-clear";
  const toolbar = createMiniElement("div");
  toolbar.className = "dbg-toolbar";
  toolbar.appendChild(whereInput);
  toolbar.appendChild(whereClear);
  const root = createMiniElement("div");
  root.appendChild(toolbar);
  const editBar = createMiniElement("div");
  editBar._map = {
    ".dbg-pending-label": createMiniElement("span"),
    '[data-gaction="submit"]': createMiniElement("button"),
    '[data-gaction="revert"]': createMiniElement("button"),
  };
  root._map = {
    ".dbg-where": whereInput,
    ".dbg-where-clear": whereClear,
    ".dbg-toolbar": toolbar,
    ".dbg-find-input": null,
    ".dbg-table": createMiniElement("table"),
    ".dbg-empty": createMiniElement("div"),
    ".dbg-scroll": createMiniElement("div"),
    ".dbg-status": createMiniElement("div"),
    ".dbg-page-info": createMiniElement("span"),
    ".dbg-editbar": editBar,
    ".dbg-loading": createMiniElement("div"),
    ".dbg-body": createMiniElement("div"),
    ".dbg-filter-bar": createMiniElement("div"),
    ".dbg-record": createMiniElement("div"),
    '[data-gaction="page-prev"]': createMiniElement("button"),
    '[data-gaction="page-first"]': createMiniElement("button"),
    '[data-gaction="page-next"]': createMiniElement("button"),
    '[data-gaction="page-last"]': createMiniElement("button"),
    '.dbg-toolbar [data-gaction="add-row"]': createMiniElement("button"),
    '.dbg-toolbar [data-gaction="delete-row"]': createMiniElement("button"),
  };

  let createdRoot = false;
  const document = {
    createElement(tag) {
      if (!createdRoot && tag === "div") {
        createdRoot = true;
        return root;
      }
      return createMiniElement(tag);
    },
    querySelectorAll: () => [],
  };
  const window = { document, localStorage: { getItem: () => null, setItem: () => {} } };
  const ctx = {
    window,
    document,
    localStorage: window.localStorage,
    escapeHtml,
    DbViews: {
      gridShell: () => "",
      orderLabel: () => "排序",
      icon: () => "",
    },
    DbSql: {},
    PiTooltip: { setText: () => {} },
    PiPlatform: { shortcut: (s) => s },
    setTimeout,
    clearTimeout,
    Intl,
    Map,
    Set,
    Promise,
    CSS: { escape: (x) => x },
    Element: Object,
  };
  window.DbGridModel = require("../src/renderer/db-grid-model");
  vm.runInNewContext(src, ctx, { filename: "db-panel-grid.js" });
  return { DbGrid: window.DbGrid, root, toolbar, whereInput, whereClear };
}

test("whereContext：输入完条件（字符串/数字/括号/IS NULL）与操作符待填值时不推荐字段", () => {
  const { DbGrid } = loadDbGrid();
  const { whereContext } = DbGrid._where;
  const tab = { colMeta: COL_META };

  // 截图复现：user_code='' 光标在末尾
  assert.equal(whereContext(tab, "user_code=''", 12), null);
  assert.equal(whereContext(tab, "user_code='abc'", 15), null);
  assert.equal(whereContext(tab, "user_code='abc' ", 16), null);
  assert.equal(whereContext(tab, "user_code='a''b'", 16), null);
  assert.equal(whereContext(tab, "user_code='a\\'b'", 16), null);
  assert.equal(whereContext(tab, "user_code='unclosed", 19), null);
  assert.equal(whereContext(tab, 'user_code=""', 12), null);

  // 比较操作符后待输入值
  assert.equal(whereContext(tab, "user_code=", 10), null);
  assert.equal(whereContext(tab, "user_code = ", 12), null);
  assert.equal(whereContext(tab, "user_code = foo", 15), null);
  assert.equal(whereContext(tab, "id > ", 5), null);
  assert.equal(whereContext(tab, "username LIKE ", 14), null);
  assert.equal(whereContext(tab, "status IN (", 11), null);
  assert.equal(whereContext(tab, "status IN (1, ", 14), null);
  assert.equal(whereContext(tab, "created_at BETWEEN '2025-01-01' AND ", 36), null);

  // 数值 / IN 闭合 / IS NULL / 列与列比较 均属于已完成条件
  assert.equal(whereContext(tab, "id = 123", 8), null);
  assert.equal(whereContext(tab, "id = 123 ", 9), null);
  assert.equal(whereContext(tab, "status IN (1, 2)", 16), null);
  assert.equal(whereContext(tab, "status IN (1, 2) ", 17), null);
  assert.equal(whereContext(tab, "deleted_at IS NULL ", 19), null);
  assert.equal(whereContext(tab, "id = status ", 12), null);
  // 条件后未空一格紧贴字符不推荐 AND/OR
  assert.equal(whereContext(tab, "user_code='1'a", 14), null);
});

test("whereContext & whereItems：表达式起点、列名后、连接词与中文注释补全准确", () => {
  const { DbGrid } = loadDbGrid();
  const { whereContext, whereItems } = DbGrid._where;
  const tab = { colMeta: COL_META };

  const plain = (x) => (x == null ? x : JSON.parse(JSON.stringify(x)));

  // 空输入框：列模式但不预选（避免按回车误插入 id）
  assert.deepEqual(plain(whereContext(tab, "", 0)), { mode: "column", prefix: "", preselect: false });
  const allCols = whereItems(tab, { mode: "column", prefix: "" });
  assert.equal(allCols.every((x) => x.kind === "col"), true);

  // 键入前缀：列模式并预选
  const usCtx = whereContext(tab, "us", 2);
  assert.deepEqual(plain(usCtx), { mode: "column", prefix: "us", preselect: true });
  assert.deepEqual(plain(whereItems(tab, usCtx).map((x) => x.label)), ["user_code", "username"]);

  // 中文注释匹配
  const cnCtx = whereContext(tab, "手机", 2);
  assert.deepEqual(plain(whereItems(tab, cnCtx).map((x) => x.label)), ["phone_number"]);

  // 列名后加空格：操作符模式但不预选
  assert.deepEqual(plain(whereContext(tab, "user_code ", 10)), { mode: "operator", prefix: "", preselect: false });
  assert.deepEqual(plain(whereContext(tab, "`user_code` ", 12)), { mode: "operator", prefix: "", preselect: false });

  // 列名后键入操作符前缀
  const liCtx = whereContext(tab, "username li", 11);
  assert.deepEqual(plain(liCtx), { mode: "operator", prefix: "li", preselect: true });
  assert.deepEqual(plain(whereItems(tab, liCtx).map((x) => x.label)), ["LIKE"]);

  const isCtx = whereContext(tab, "deleted_at IS ", 14);
  assert.deepEqual(plain(isCtx), { mode: "is_rhs", prefix: "", preselect: false });
  assert.deepEqual(plain(whereItems(tab, isCtx).map((x) => x.label)), ["NULL", "NOT NULL"]);

  const isNotCtx = whereContext(tab, "deleted_at IS NOT ", 18);
  assert.deepEqual(plain(isNotCtx), { mode: "is_not_rhs", prefix: "", preselect: false });
  assert.deepEqual(plain(whereItems(tab, isNotCtx).map((x) => x.label)), ["NULL"]);

  const notCtx = whereContext(tab, "username NOT ", 13);
  assert.deepEqual(plain(notCtx), { mode: "not_op", prefix: "", preselect: false });
  assert.deepEqual(plain(whereItems(tab, notCtx).map((x) => x.label)), ["LIKE", "IN", "BETWEEN"]);

  // 条件完成后空一格键入 a -> 仅推荐 AND
  const logicCtx = whereContext(tab, "user_code='' a", 14);
  assert.deepEqual(plain(logicCtx), { mode: "logic", prefix: "a", preselect: true });
  assert.deepEqual(plain(whereItems(tab, logicCtx).map((x) => x.label)), ["AND"]);

  // AND / OR / 布尔括号后 -> 列模式不预选
  assert.deepEqual(plain(whereContext(tab, "user_code='' AND ", 17)), { mode: "column", prefix: "", preselect: false });
  assert.deepEqual(plain(whereContext(tab, "created_at BETWEEN '2025-01-01' AND '2025-12-31' AND ", 53)), { mode: "column", prefix: "", preselect: false });
  assert.deepEqual(plain(whereContext(tab, "(", 1)), { mode: "column", prefix: "", preselect: false });

  // Ctrl+Space 手动触发可在等号后推荐列（支持列对比）
  assert.deepEqual(plain(whereContext(tab, "id = ", 5, { manual: true })), { mode: "column", prefix: "", preselect: false });
});

test("键盘交互：输完 user_code='' 按回车直接发起搜索，不插入字段；补全与导航正常", async () => {
  const { DbGrid, toolbar, whereInput } = loadDbGrid();
  const queries = [];
  const tab = {
    sourceId: "s1",
    db: "auth_service",
    schema: "",
    table: "sys_user",
    where: "",
    orderBy: [],
    page: 0,
    pageSize: 500,
    colMeta: COL_META,
    columns: COL_META,
    rows: [],
    total: 0,
    pk: ["id"],
    edits: new Map(),
    newRows: [],
    deleted: new Set(),
    hiddenCols: new Set(),
  };
  const grid = DbGrid.create({
    ctx: {
      api: {
        dbOpenTable: async (_sid, req) => {
          queries.push(req.where);
          return { ok: true, data: { columns: COL_META, rows: [], total: 0, pk: ["id"] } };
        },
        dbListColumns: async () => ({ ok: true, columns: COL_META }),
        dbListForeignKeys: async () => ({ ok: true, fks: [] }),
      },
      toast: () => {},
      showErrorToast: () => {},
    },
    panel: { updateTabDirty: () => {} },
    tab,
  });
  await new Promise((r) => setImmediate(r));
  queries.length = 0;

  const setInput = (val, pos = val.length) => {
    whereInput.value = val;
    whereInput.selectionStart = whereInput.selectionEnd = pos;
    whereInput.dispatch("input");
  };
  const pop = () => toolbar.querySelector(".dbg-where-pop");

  // 1. 聚焦空框 -> 弹层打开但不预选，直接回车提交空过滤而非插入 id
  whereInput.dispatch("focus");
  assert.equal(pop().hidden, false);
  assert.equal(pop().innerHTML.includes('class="dbw-item active"'), false);
  whereInput.dispatch("keydown", { key: "Enter" });
  await new Promise((r) => setImmediate(r));
  assert.equal(whereInput.value, "");
  assert.deepEqual(queries, [""]);
  assert.equal(pop().hidden, true);

  // 2. 键入 us -> 预选 user_code -> 回车接受 -> 链式操作符弹层（不预选）
  setInput("us");
  assert.equal(pop().hidden, false);
  assert.equal(pop().innerHTML.includes('class="dbw-item active"'), true);
  whereInput.dispatch("keydown", { key: "Enter" });
  assert.equal(whereInput.value, "user_code");
  assert.equal(pop().hidden, false);
  assert.equal(pop().innerHTML.includes('class="dbw-item active"'), false);

  // 3. 接着键入 ='' -> 弹层立即关闭 -> 按回车直接搜索 user_code=''
  setInput("user_code=");
  assert.equal(pop().hidden, true);
  setInput("user_code='");
  assert.equal(pop().hidden, true);
  setInput("user_code=''");
  assert.equal(pop().hidden, true);
  whereInput.dispatch("keydown", { key: "Enter" });
  await new Promise((r) => setImmediate(r));
  assert.equal(whereInput.value, "user_code=''");
  assert.deepEqual(queries, ["", "user_code=''"]);

  // 4. 已有非空条件时点击/聚焦输入框不会弹窗
  whereInput.dispatch("focus");
  whereInput.dispatch("click");
  assert.equal(pop().hidden, true);

  // 5. 条件后空格 + a -> Tab 接受 AND（带空格并链式开列列表但不预选）-> 键入 id（有兄弟列 id_card，不预选 id）
  setInput("user_code='' a");
  assert.equal(pop().hidden, false);
  whereInput.dispatch("keydown", { key: "Tab" });
  assert.equal(whereInput.value, "user_code='' AND ");
  assert.equal(pop().hidden, false);
  assert.equal(pop().innerHTML.includes('class="dbw-item active"'), false);

  setInput("user_code='' AND id");
  assert.equal(pop().hidden, false);
  // 已完整匹配首项 id 时不预选，方向键下两次选到 id_card 再回车接受
  assert.equal(pop().innerHTML.includes('class="dbw-item active"'), false);
  whereInput.dispatch("keydown", { key: "ArrowDown" });
  whereInput.dispatch("keydown", { key: "ArrowDown" });
  whereInput.dispatch("keydown", { key: "Enter" });
  assert.equal(whereInput.value, "user_code='' AND id_card");

  // 6. IS NULL 终结符接受后不加尾随空格也不弹窗，直接回车搜索
  setInput("deleted_at is");
  assert.equal(pop().hidden, false);
  whereInput.dispatch("keydown", { key: "Tab" });
  assert.equal(whereInput.value, "deleted_at IS NULL");
  assert.equal(pop().hidden, true);
  whereInput.dispatch("keydown", { key: "Enter" });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(queries, ["", "user_code=''", "deleted_at IS NULL"]);

  grid.dispose();
});
