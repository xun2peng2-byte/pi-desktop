"use strict";

// 数据库导入 / 导出工具 —— 纯函数（无 Electron 依赖，可单测）
// CSV/TSV 解析（RFC4180 风格引号）、CSV / JSON / INSERT 生成、SQL 字面量转义。

const SEPARATORS = ["\t", ",", ";"];

/** 用首行出现次数推断分隔符（Excel 粘贴的 TSV 与常见 CSV 都覆盖） */
function detectDelimiter(text) {
  const firstLine = String(text == null ? "" : text).split(/\r?\n/, 1)[0] || "";
  let best = ",";
  let bestCount = 0;
  for (const sep of SEPARATORS) {
    const count = firstLine.split(sep).length - 1;
    if (count > bestCount) {
      best = sep;
      bestCount = count;
    }
  }
  return best;
}

/** 解析分隔文本：支持引号包裹、双引号转义、字段内换行与分隔符 */
function parseDelimited(text, delimiter) {
  const sep = delimiter || detectDelimiter(text);
  const src = String(text == null ? "" : text).replace(/^\uFEFF/, "");
  const rows = [];
  let row = [];
  let field = "";
  let quoted = false;
  let index = 0;
  while (index < src.length) {
    const ch = src[index];
    if (quoted) {
      if (ch === '"') {
        if (src[index + 1] === '"') {
          field += '"';
          index += 2;
          continue;
        }
        quoted = false;
        index += 1;
        continue;
      }
      field += ch;
      index += 1;
      continue;
    }
    if (ch === '"') {
      quoted = true;
      index += 1;
      continue;
    }
    if (ch === sep) {
      row.push(field);
      field = "";
      index += 1;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      row.push(field);
      rows.push(row);
      row = [];
      field = "";
      if (ch === "\r" && src[index + 1] === "\n") index += 1;
      index += 1;
      continue;
    }
    field += ch;
    index += 1;
  }
  if (field !== "" || row.length) {
    row.push(field);
    rows.push(row);
  }
  return rows.filter((cells) => cells.length > 1 || String(cells[0] == null ? "" : cells[0]).trim() !== "");
}

function rowBoundary(chunk, quoted) {
  let end = 0;
  for (let i = 0; i < chunk.length; i++) {
    const ch = chunk[i];
    if (ch === '"') {
      if (quoted && chunk[i + 1] === '"') i++;
      else quoted = !quoted;
    } else if (!quoted && (ch === "\n" || ch === "\r")) end = i + 1;
  }
  return { end, quoted };
}

/** Only retain the unfinished CSV record between file chunks. */
async function* parseDelimitedStream(chunks, delimiter) {
  let buffer = "";
  let sep = delimiter;
  let quoted = false;
  for await (const part of chunks) {
    const chunk = String(part);
    const boundary = rowBoundary(chunk, quoted);
    quoted = boundary.quoted;
    buffer += chunk;
    if (!boundary.end) continue;
    const end = buffer.length - chunk.length + boundary.end;
    const complete = buffer.slice(0, end);
    sep ||= detectDelimiter(complete);
    for (const row of parseDelimited(complete, sep)) yield row;
    buffer = buffer.slice(end);
  }
  if (buffer) {
    sep ||= detectDelimiter(buffer);
    for (const row of parseDelimited(buffer, sep)) yield row;
  }
}

function csvCell(value) {
  if (value === null || value === undefined) return "";
  const s = typeof value === "object" ? JSON.stringify(value) : String(value);
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
}

function toCsv(columns, rows) {
  const head = columns.map(csvCell).join(",");
  const body = (rows || []).map((row) => columns.map((col) => csvCell(row[col])).join(",")).join("\n");
  return body ? head + "\n" + body : head;
}

function quoteIdent(dialect, name) {
  const s = String(name);
  if (dialect === "mssql") return "[" + s.replace(/]/g, "]]") + "]";
  return dialect === "mysql" || dialect === "clickhouse" ? "`" + s.replace(/`/g, "``") + "`" : '"' + s.replace(/"/g, '""') + '"';
}

function sqlLiteral(dialect, value) {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  const s = typeof value === "object" ? JSON.stringify(value) : String(value);
  const escaped = (dialect === "mysql" ? s.replace(/\\/g, "\\\\") : s).replace(/'/g, "''");
  return (dialect === "mssql" ? "N'" : "'") + escaped + "'";
}

function toInsertSql(dialect, qualifiedName, columns, rows) {
  if (!columns.length) return "";
  return (rows || [])
    .map(
      (row) =>
        `INSERT INTO ${qualifiedName} (${columns.map((c) => quoteIdent(dialect, c)).join(", ")}) VALUES (${columns
          .map((c) => sqlLiteral(dialect, row[c]))
          .join(", ")});`
    )
    .join("\n");
}

/**
 * 把解析出的文本行映射到表列：
 * 首行与列名匹配（≥60%）则当表头，否则按列顺序逐列对应。
 * 空单元格按 NULL 处理（与网格编辑"留空即 NULL"一致）。
 */
function createRowMapper(tableColumns, firstRow) {
  const columns = Array.isArray(tableColumns) ? tableColumns : [];
  const lower = new Map(columns.map((name) => [String(name).toLowerCase(), name]));
  const first = firstRow.map((cell) => String(cell).trim().toLowerCase());
  const hits = first.filter((name) => lower.has(name)).length;
  const headerUsed = hits >= Math.max(1, Math.ceil(first.length * 0.6));
  const header = headerUsed ? first.map((name) => lower.get(name) || null) : columns.slice(0, firstRow.length);
  return {
    headerUsed, mapped: header.filter(Boolean),
    map(cells) {
      const values = {};
      cells.forEach((cell, i) => {
        const column = header[i];
        if (!column) return;
        const text = String(cell);
        values[column] = text === "" ? null : text;
      });
      return values;
    },
  };
}

/**
 * 导入向导给出的显式映射：mapping[i] 是文件第 i 列要写入的表列（null = 跳过）。
 * 只接受表里真实存在的列名；headerRow 为 true 时首行是表头、不导入。
 */
function createExplicitMapper(tableColumns, mapping, headerRow) {
  const allowed = new Set((Array.isArray(tableColumns) ? tableColumns : []).map(String));
  const header = (Array.isArray(mapping) ? mapping : []).map((name) => (typeof name === "string" && allowed.has(name) ? name : null));
  const seen = new Set();
  for (let i = 0; i < header.length; i++) {
    if (!header[i]) continue;
    if (seen.has(header[i])) header[i] = null;
    else seen.add(header[i]);
  }
  return {
    headerUsed: !!headerRow, mapped: header.filter(Boolean),
    map(cells) {
      const values = {};
      header.forEach((column, i) => {
        if (!column) return;
        const text = cells[i] === undefined ? "" : String(cells[i]);
        values[column] = text === "" ? null : text;
      });
      return values;
    },
  };
}

module.exports = { detectDelimiter, parseDelimited, parseDelimitedStream, toCsv, toInsertSql, createRowMapper, createExplicitMapper, quoteIdent, sqlLiteral };
