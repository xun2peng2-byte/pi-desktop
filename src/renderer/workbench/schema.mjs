import { panel, button, box, el, checked, field } from "./ui.mjs";

export function compareObjects(left, right) {
  const rows = new Map();
  for (const [side, list] of [["left", left], ["right", right]]) {
    for (const object of list) {
      const key = JSON.stringify([object.kind, object.name]);
      if (!rows.has(key)) rows.set(key, { name: object.name, kind: object.kind });
      rows.get(key)[side] = object;
    }
  }
  const normalize = sql => String(sql).replace(/\r\n?/g, "\n").trim();
  for (const item of rows.values()) {
    item.status = !item.left ? "目标多出" : !item.right ? "目标缺少" : item.kind === "table" ? "查看表" :
      item.left.deferred || item.right.deferred ? "按需读取" : !item.left.ddl || !item.right.ddl ? "定义不可见" : normalize(item.left.ddl) === normalize(item.right.ddl) ? "相同" : "不同";
  }
  return [...rows.values()].sort((a, b) => Number(a.status === "相同") - Number(b.status === "相同") || a.name.localeCompare(b.name));
}

export function alignedLines(left, right) {
  const a = left.split(/\r?\n/, 10001), b = right.split(/\r?\n/, 10001);
  if (a.length * b.length > 2000000) return Array.from({ length: Math.max(a.length, b.length) }, (_, i) => [a[i], b[i]]);
  const grid = Array.from({ length: a.length + 1 }, () => new Uint32Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--)
    grid[i][j] = a[i] === b[j] ? grid[i + 1][j + 1] + 1 : Math.max(grid[i + 1][j], grid[i][j + 1]);
  const lines = [];
  let x = 0, y = 0;
  while (x < a.length || y < b.length) {
    if (x < a.length && y < b.length && a[x] === b[y]) lines.push([a[x++], b[y++]]);
    else if (x < a.length && (y === b.length || grid[x + 1][y] >= grid[x][y + 1])) lines.push([a[x++], undefined]);
    else lines.push([undefined, b[y++]]);
  }
  return lines;
}

export async function inspectSchema(api, left, right) {
  const { body, status } = panel("结构对比 · 双栏 DDL");
  const load = async scope => {
    const [catalog, tables] = await Promise.all([
      checked(api.dbSchemaObjects(scope.sourceId, { db: scope.db, schema: scope.schema })),
      checked(api.dbListTables(scope.sourceId, scope.db, scope.schema)),
    ]);
    return { ...catalog, objects: [...catalog.objects, ...tables.tables.filter(t => t.kind !== "view").map(t => ({ kind: "table", name: t.name }))] };
  };
  status.textContent = "正在读取表、视图、触发器和存储过程…";
  try {
    const [source, destination] = await Promise.all([load(left), load(right)]);
    const all = compareObjects(source.objects, destination.objects);
    const query = field("名称或对象类型");
    const list = box("wb-list");
    const diff = box("wb-preview wb-ddl");
    const labels = { table: "表", view: "视图", trigger: "触发器", procedure: "存储过程", function: "函数", "materialized view": "物化视图" };
    body.append(box("wb-row", query, el("strong", left.name + " / " + left.group + "   →   " + right.name + " / " + right.group)),
      box("wb-columns wb-schema", list, diff));
    let version = 0;
    const show = async (row, trigger) => {
      const step = ++version;
      const read = async (scope, entry) => {
        if (!entry) return "（不存在）";
        if (entry.deferred) {
          const { objects } = await checked(api.dbSchemaObjects(scope.sourceId, { db: scope.db, schema: scope.schema,
            object: { name: entry.name, kind: entry.kind } }));
          return objects[0]?.ddl || "（无权读取定义或驱动未返回内容）";
        }
        if (entry.kind !== "table") return entry.ddl || "（无权读取定义或驱动未返回内容）";
        return (await checked(api.dbDdl(scope.sourceId, { db: scope.db, schema: scope.schema, table: entry.name }))).ddl || "";
      };
      diff.replaceChildren(el("small", "读取定义中…"));
      let a, b;
      try { [a, b] = await Promise.all([read(left, row.left), read(right, row.right)]); }
      catch (error) {
        if (version === step) diff.replaceChildren(el("p", error.message));
        return;
      }
      if (version !== step) return;
      const result = document.createDocumentFragment();
      if (row.left && row.right && (row.kind === "table" || row.left.deferred || row.right.deferred)) {
        row.status = [a, b].some(text => !text || text.startsWith("（无权")) ? "定义不可见" :
          a.trim().replace(/\r\n?/g, "\n") === b.trim().replace(/\r\n?/g, "\n") ? "相同" : "不同";
        trigger.textContent = label(row);
      }
      const lines = alignedLines(a, b);
      if (lines.length > 10000) result.append(el("small", "仅显示前 10,000 行差异。"));
      for (const [l, r] of lines.slice(0, 10000)) {
        result.append(box("wb-ddl-line", el("pre", l || " ", l !== r && l != null ? "wb-plus" : ""),
          el("pre", r || " ", l !== r && r != null ? "wb-minus" : "")));
      }
      diff.replaceChildren(result);
    };
    const label = row => (labels[row.kind] || row.kind) + " · " + row.name + " · " + row.status;
    const render = () => {
      list.replaceChildren();
      for (const row of all) {
        const text = label(row);
        if (!(text + row.kind).toLowerCase().includes(query.value.toLowerCase())) continue;
        list.append(button(text, event => show(row, event.currentTarget)));
      }
    };
    query.oninput = render;
    render();
    status.textContent = all.length + " 个对象 · 左侧来源，右侧目标。此视图只读。" +
      (source.truncated || destination.truncated ? "对象定义过多，部分已截断。" : "");
    list.firstElementChild?.click();
  } catch (error) { status.textContent = error.message; }
}
