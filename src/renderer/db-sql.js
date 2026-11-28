// SQL 引擎：词法高亮 / 语句拆分 / 补全上下文 / 轻量格式化
"use strict";

window.DbSql = (() => {
  const KEYWORDS_COMMON = [
    "SELECT", "FROM", "WHERE", "GROUP", "BY", "ORDER", "HAVING", "LIMIT", "OFFSET", "INSERT", "INTO",
    "VALUES", "UPDATE", "SET", "DELETE", "CREATE", "ALTER", "DROP", "TABLE", "VIEW", "INDEX", "JOIN",
    "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "ON", "AS", "AND", "OR", "NOT", "NULL", "IN",
    "EXISTS", "BETWEEN", "LIKE", "ILIKE", "CASE", "WHEN", "THEN", "ELSE", "END", "DISTINCT", "UNION",
    "ALL", "ANY", "ASC", "DESC", "IS", "PRIMARY", "KEY", "FOREIGN", "REFERENCES", "DEFAULT", "UNIQUE",
    "CHECK", "CONSTRAINT", "RETURNING", "WITH", "RECURSIVE", "EXPLAIN", "ANALYZE", "BEGIN", "COMMIT",
    "ROLLBACK", "GRANT", "REVOKE", "TRUNCATE", "REPLACE", "CASCADE", "ADD", "COLUMN", "RENAME", "TO",
    "IF", "TEMPORARY", "TEMP", "TRUE", "FALSE", "INTERVAL", "CAST", "COALESCE", "NULLIF", "COUNT",
    "SUM", "AVG", "MIN", "MAX", "OVER", "PARTITION", "ROW_NUMBER", "RANK", "DENSE_RANK", "LATERAL",
    "FETCH", "FIRST", "NEXT", "ONLY", "USING", "NATURAL", "EXCEPT", "INTERSECT", "ESCAPE",
  ];
  const KEYWORDS_MYSQL = ["AUTO_INCREMENT", "UNSIGNED", "ZEROFILL", "ENGINE", "CHARSET", "COLLATE", "DUAL", "STRAIGHT_JOIN", "SQL_CALC_FOUND_ROWS", "SHOW", "DESCRIBE", "USE"];
  const KEYWORDS_PG = ["SERIAL", "BIGSERIAL", "RETURNING", "MATERIALIZED", "SEQUENCE", "SCHEMA", "VACUUM", "ILIKE", "SIMILAR", "NOWAIT", "CONFLICT", "DO", "NOTHING", "ARRAY", "JSONB"];
  const KEYWORDS_MSSQL = ["TOP", "PERCENT", "TIES", "IDENTITY", "NVARCHAR", "BIT", "DATETIME2", "UNIQUEIDENTIFIER", "APPLY", "OUTPUT", "MERGE", "GO", "DECLARE", "EXEC", "USE", "ISNULL", "GETDATE", "TRY_CAST", "TRY_CONVERT", "DATEADD", "DATEDIFF"];
  const KEYWORDS_ORACLE = ["DUAL", "SYSDATE", "ROWNUM", "ROWID", "MINUS", "CONNECT", "START", "PRIOR", "NOCYCLE", "SIBLINGS", "NVL", "NVL2", "DECODE", "TRUNC", "VARCHAR2", "NVARCHAR2", "NUMBER", "CLOB", "NCLOB", "BLOB", "BFILE", "TIMESTAMP", "MERGE", "DIRECTORY", "SYNONYM", "SEQUENCE", "CURSOR", "FETCH", "BULK", "COLLECT", "PIPELINED", "PRAGMA"];
  const KEYWORDS_CH = ["FINAL", "SAMPLE", "PREWHERE", "ARRAY", "JOIN", "LIMIT", "SETTINGS", "FORMAT", "JSON", "JSONEachRow", "TabSeparated", "TTL", "ENGINE", "MergeTree", "ReplacingMergeTree", "SummingMergeTree", "AggregatingMergeTree", "PARTITION", "ORDER", "PRIMARY", "MATERIALIZED", "ALIAS", "CODEC", "LowCardinality", "Nullable", "DateTime", "UInt8", "UInt16", "UInt32", "UInt64", "Int8", "Int16", "Int32", "Int64", "Float32", "Float64", "String", "FixedString", "UUID", "Enum", "Tuple", "Nested", "AggregateFunction", "SimpleAggregateFunction", "toDate", "toDateTime", "toYYYYMM", "now", "today", "yesterday", "groupArray", "argMax", "uniq", "uniqExact", "quantile", "quantiles", "dictGet", "IN", "GLOBAL", "LOCAL", "DISTRIBUTED", "REPLICATED", "SHARD"];

  const kwSet = new Set(KEYWORDS_COMMON);
  const kwSetMysql = new Set([...KEYWORDS_COMMON, ...KEYWORDS_MYSQL]);
  const kwSetPg = new Set([...KEYWORDS_COMMON, ...KEYWORDS_PG]);
  const kwSetMssql = new Set([...KEYWORDS_COMMON, ...KEYWORDS_MSSQL]);
  const kwSetOracle = new Set([...KEYWORDS_COMMON, ...KEYWORDS_ORACLE]);
  const kwSetCh = new Set([...KEYWORDS_COMMON, ...KEYWORDS_CH]);

  function keywordsFor(dialect) {
    if (dialect === "mysql") return kwSetMysql;
    if (dialect === "postgres" || dialect === "pglite") return kwSetPg;
    if (dialect === "mssql") return kwSetMssql;
    if (dialect === "oracle") return kwSetOracle;
    if (dialect === "clickhouse") return kwSetCh;
    return kwSet;
  }

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  // 单遍词法：注释 / 字符串 / 引号标识符 / 数字 / 关键字 / 函数
  const TOKEN_RE = new RegExp(
    [
      /(?<comment>--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)/,
      /(?<dq>\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)/,
      /(?<str>'(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*")/,
      /(?<qident>`[^`]*`)/,
      /(?<num>\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)/,
      /(?<word>[A-Za-z_][A-Za-z0-9_$]*)/,
      /(?<op><>|!=|>=|<=|::|:=|[-+*/%<>=~!@#&|^?:;,.()])/,
    ]
      .map((r) => r.source)
      .join("|"),
    "g"
  );
  const TSQL_TOKEN_RE = /(?<comment>--[^\n]*|\/\*[\s\S]*?\*\/)|(?<str>[Nn]?'(?:[^']|'')*'|"(?:[^"]|"")*")|(?<qident>\[(?:[^\]]|\]\])*\])|(?<num>0[xX][0-9A-Fa-f]*|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|(?<word>[@#]{0,2}[A-Za-z_][A-Za-z0-9_$]*)|(?<op><>|!=|>=|<=|[-+*/%<>=~!@#&|^?:;,.()])/g;

  function blockCommentEnd(sql, start) {
    const markers = /\/\*|\*\//g;
    markers.lastIndex = start;
    let depth = 0;
    for (let token; (token = markers.exec(sql)); ) {
      depth += token[0] === "/*" ? 1 : -1;
      if (!depth) return markers.lastIndex;
    }
    return sql.length;
  }

  function* tokensFor(sql, dialect) {
    if (dialect !== "mssql") { TOKEN_RE.lastIndex = 0; yield* sql.matchAll(TOKEN_RE); return; }
    TSQL_TOKEN_RE.lastIndex = 0;
    for (let token; (token = TSQL_TOKEN_RE.exec(sql)); ) {
      if (token.groups.comment?.startsWith("/*")) {
        TSQL_TOKEN_RE.lastIndex = blockCommentEnd(sql, token.index);
        token[0] = sql.slice(token.index, TSQL_TOKEN_RE.lastIndex);
      }
      yield token;
    }
  }

  /**
   * highlight(sql, dialect, { knownTables })：knownTables（小写表名 Set）非空时，
   * FROM / JOIN / UPDATE / INTO 后面不存在的表名加波浪线（PyCharm 的 unresolved table）。
   */
  function highlight(sql, dialect, opts) {
    const kws = keywordsFor(dialect);
    const flagged = opts && opts.knownTables && opts.knownTables.size
      ? new Set(unknownTableTokens(sql, dialect, opts.knownTables).map((t) => t.index))
      : null;
    let html = "";
    let last = 0;
    for (const m of tokensFor(sql, dialect)) {
      if (m.index > last) html += esc(sql.slice(last, m.index));
      const g = m.groups || {};
      if (g.comment != null) html += `<span class="sql-cm">${esc(g.comment)}</span>`;
      else if (g.dq != null) html += `<span class="sql-st">${esc(g.dq)}</span>`;
      else if (g.str != null) html += `<span class="sql-st">${esc(g.str)}</span>`;
      else if (g.qident != null) html += `<span class="sql-id">${esc(g.qident)}</span>`;
      else if (g.num != null) html += `<span class="sql-nm">${esc(g.num)}</span>`;
      else if (g.word != null) {
        const up = g.word.toUpperCase();
        if (flagged && flagged.has(m.index)) html += `<span class="sql-unknown">${esc(g.word)}</span>`;
        else if (kws.has(up)) html += `<span class="sql-kw">${esc(g.word)}</span>`;
        else if (sql[m.index + m[0].length] === "(") html += `<span class="sql-fn">${esc(g.word)}</span>`;
        else html += esc(g.word);
      } else if (g.op != null) {
        html += g.op === ";" ? `<span class="sql-punc">${esc(g.op)}</span>` : esc(g.op);
      }
      last = m.index + m[0].length;
    }
    if (last < sql.length) html += esc(sql.slice(last));
    return html;
  }

  /** 去掉字符串/注释，便于语句边界识别（保留位置：用空格等长替换） */
  /** keepIdent：保留双引号 / 方括号标识符（结构解析用；MySQL 的双引号字符串也会被保留，但只影响表名识别） */
  function mask(sql, dialect, keepIdent) {
    if (dialect === "mssql") return maskTsql(sql, keepIdent);
    return sql.replace(TOKEN_RE, (m, ...rest) => {
      const g = rest[rest.length - 1] || {};
      if (keepIdent && g.str != null && m[0] === '"') return m;
      if (g.comment != null || g.str != null || g.dq != null) return " ".repeat(m.length);
      return m;
    });
  }

  /** T-SQL has escaped brackets, nested comments, #temp names and no backslash string escape. */
  function maskTsql(sql, keepIdent) {
    let output = "";
    let end = 0;
    for (const token of tokensFor(sql, "mssql")) {
      output += sql.slice(end, token.index);
      const groups = token.groups;
      const ident = groups.qident != null || (groups.str != null && token[0][0] === '"');
      output += groups.comment != null || groups.str != null || groups.qident != null
        ? (keepIdent && ident ? token[0] : token[0].replace(/[^\r\n]/g, " ")) : token[0];
      end = token.index + token[0].length;
    }
    return output + sql.slice(end);
  }

  function splitTsqlBatches(sql) {
    const out = [];
    let start = 0;
    for (const match of mask(sql, "mssql").matchAll(/^[\t ]*GO[\t ]*(?:\r?\n|$)/gim)) {
      pushStmt(out, sql, start, match.index);
      start = match.index + match[0].length;
    }
    pushStmt(out, sql, start, sql.length);
    return out;
  }

  /** 语句拆分：Oracle 匿名块/存储过程的内部分号不作为语句边界。 */
  function splitStatements(sql, dialect) {
    if (dialect === "mssql") return splitTsqlBatches(sql);
    const masked = mask(sql, dialect);
    const out = [];
    let start = 0;
    for (let i = 0; i < masked.length; i++) {
      if (dialect === "oracle" && i === start) {
        const head = masked.slice(i).match(/^\s*(?:BEGIN\b|DECLARE\b|CREATE\s+(?:OR\s+REPLACE\s+)?(?:PROCEDURE|FUNCTION|TRIGGER)\b)/i);
        if (head) {
          const stack = /^\s*BEGIN\b/i.test(head[0]) ? ["BEGIN"] : [];
          let begun = stack.length > 0;
          const words = /\b(BEGIN|CASE|END)\b|;/gi;
          words.lastIndex = i + head[0].length;
          let token;
          while ((token = words.exec(masked))) {
            if (token[1]?.toUpperCase() === "BEGIN") { stack.push("BEGIN"); begun = true; }
            else if (token[1]?.toUpperCase() === "CASE") stack.push("CASE");
            else if (token[1]?.toUpperCase() === "END") {
              const suffix = /^\s*(IF|LOOP|CASE)\b/i.exec(masked.slice(words.lastIndex));
              if (!suffix || suffix[1].toUpperCase() === "CASE") stack.pop();
              if (suffix?.[1].toUpperCase() === "CASE") words.lastIndex += suffix[0].length;
            }
            else if (token[0] === ";" && begun && stack.length === 0) {
              pushStmt(out, sql, start, words.lastIndex);
              start = words.lastIndex;
              const slash = /^\s*\/\s*(?=\r?\n|$)/.exec(masked.slice(start));
              if (slash) start += slash[0].length;
              i = start - 1;
              break;
            }
          }
          if (!token) break;
          continue;
        }
      }
      if (masked[i] === ";") {
        pushStmt(out, sql, start, i);
        start = i + 1;
      }
    }
    pushStmt(out, sql, start, sql.length);
    return out;
  }

  function pushStmt(out, sql, start, end) {
    const text = sql.slice(start, end).trim();
    if (text) out.push({ text, start, end });
  }

  /** 光标所在语句（落在空白/分号间隙时取上一条未结束的语句） */
  function statementAt(sql, pos, dialect) {
    const stmts = splitStatements(sql, dialect);
    if (!stmts.length) return null;
    for (const s of stmts) {
      if (pos >= s.start && pos <= s.end) return s;
    }
    let nearest = stmts[0];
    for (const s of stmts) {
      if (s.start <= pos) nearest = s;
    }
    return nearest;
  }

  /** 只做运行前保护，不改写 SQL；忽略注释/字符串里的 WHERE。 */
  function dangerousStatement(sql, dialect) {
    const text = mask(sql, dialect).trim();
    if (dialect === "mssql" && /\b(?:UPDATE|DELETE|DROP|TRUNCATE|EXEC(?:UTE)?)\b/i.test(text)) return "T-SQL 写入 / 执行批处理";
    const beginning = /^([A-Za-z]+)/.exec(text)?.[1]?.toUpperCase();
    if (!["WITH", "UPDATE", "DELETE", "DROP", "TRUNCATE", "BEGIN", "DECLARE"].includes(beginning)) return "";
    let first = beginning;
    let from = 0;
    if (first === "WITH") {
      first = "";
      let level = 0;
      const tokens = /\b(?:UPDATE|DELETE|DROP|TRUNCATE)\b|[()]/gi;
      let token;
      while ((token = tokens.exec(text))) {
        if (token[0] === "(") level++;
        else if (token[0] === ")") level--;
        else if (level === 0) { first = token[0].toUpperCase(); from = token.index; break; }
      }
    }
    if (!first) return "";
    if (["DROP", "TRUNCATE", "BEGIN", "DECLARE"].includes(first)) return first;
    let depth = 0;
    for (let i = from + first.length; i < text.length; i++) {
      if (text[i] === "(") depth++;
      else if (text[i] === ")") depth--;
      else if (!depth && /^WHERE\b/i.test(text.slice(i))) return "";
    }
    return `${first}（无 WHERE）`;
  }

  /**
   * 补全上下文：光标前最近 token 决定模式。
   * 返回 { mode: "table"|"column"|"any", prefix, table? }
   */
  const CLAUSE_WORDS = new Set([
    "WHERE", "ON", "GROUP", "ORDER", "LIMIT", "OFFSET", "HAVING", "UNION", "EXCEPT", "INTERSECT",
    "SET", "VALUES", "USING", "LEFT", "RIGHT", "INNER", "OUTER", "FULL", "CROSS", "JOIN", "AS",
    "RETURNING", "WITH", "SELECT", "STRAIGHT_JOIN", "NATURAL", "LATERAL", "FINAL", "PREWHERE",
  ]);

  /** 表引用表：table、别名、db.table 的短名都映射到真实表名（PyCharm 式别名解析） */
  function tableRefs(masked) {
    const aliases = new Map();
    const qualified = new Set();
    const re = /\b(?:FROM|JOIN|UPDATE|INTO)\s+([A-Za-z_][A-Za-z0-9_$.]*)(?:\s+(?:AS\s+)?([A-Za-z_][A-Za-z0-9_$]*))?/gi;
    let m;
    while ((m = re.exec(masked))) {
      const ref = m[1];
      const parts = ref.split(".");
      const table = parts.pop();
      if (!table) continue;
      aliases.set(table.toLowerCase(), table);
      aliases.set(ref.toLowerCase(), table);
      if (parts.length) qualified.add(parts[0].toLowerCase());
      const alias = m[2];
      if (alias && !CLAUSE_WORDS.has(alias.toUpperCase())) aliases.set(alias.toLowerCase(), table);
    }
    return { aliases, qualified };
  }

  function completionContext(sql, pos) {
    const before = sql.slice(0, pos);
    const masked = mask(before);
    const dotMatch = /([A-Za-z_][A-Za-z0-9_$]*)\.([A-Za-z_][A-Za-z0-9_$]*)?$/.exec(masked);
    if (dotMatch) {
      // 别名/表定义可能在光标之后（SELECT u. FROM users u），因此用整条 SQL 解析引用
      const { aliases, qualified } = tableRefs(mask(sql));
      const key = dotMatch[1].toLowerCase();
      if (aliases.has(key)) return { mode: "column", table: aliases.get(key), prefix: dotMatch[2] || "" };
      if (qualified.has(key)) return { mode: "table", prefix: "" };
      return { mode: "any", prefix: "" };
    }
    const wordMatch = /([A-Za-z_][A-Za-z0-9_$]*)$/.exec(masked);
    const prefix = wordMatch ? wordMatch[1] : "";
    const head = masked.slice(0, masked.length - prefix.length).trimEnd();
    const prevWord = /([A-Za-z]+)$/.exec(head);
    const prev = prevWord ? prevWord[1].toUpperCase() : "";
    if (prev === "JOIN") return { mode: "join", prefix, prev };
    if (["FROM", "INTO", "UPDATE", "TABLE", "DESC", "DESCRIBE"].includes(prev)) {
      return { mode: "table", prefix, prev };
    }
    if (prev === "ON") return { mode: "on", prefix, prev };
    return { mode: "any", prefix, prev };
  }

  // ---------------------------------------------------------------------------
  // 表引用（有序）：补全的 JOIN / ON 推荐、未知表标记、单表结果可编辑判断共用
  // ---------------------------------------------------------------------------

  const TABLE_LEAD = new Set(["FROM", "JOIN", "UPDATE", "INTO"]);

  /** 去引号：`a` / "a" / [a] → a */
  function unquote(name) {
    const s = String(name || "");
    if (/^`.*`$/.test(s) || /^".*"$/.test(s)) return s.slice(1, -1);
    if (/^\[.*\]$/.test(s)) return s.slice(1, -1).replace(/]]/g, "]");
    return s;
  }

  /** 语句里按出现顺序的表引用：[{ table, alias, qualifier, index }]（只认 FROM/JOIN/UPDATE/INTO 后的名字） */
  function tableList(sql, dialect) {
    const masked = mask(sql, dialect);
    const out = [];
    const ident = '(?:[A-Za-z_][A-Za-z0-9_$]*|`[^`]+`|"[^"]+"|\\[[^\\]]+\\])';
    const re = new RegExp(`\\b(?:FROM|JOIN|UPDATE|INTO)\\s+(${ident}(?:\\s*\\.\\s*${ident})?)(?:\\s+(?:AS\\s+)?([A-Za-z_][A-Za-z0-9_$]*))?`, "gi");
    // mask 会把 "x" 当字符串抹掉：在原文上匹配，用 masked 判断位置是否在注释/字符串里
    for (const m of sql.matchAll(re)) {
      if (masked.slice(m.index, m.index + 4).trim() === "") continue;
      const parts = m[1].split(/\s*\.\s*/).map(unquote);
      const table = parts.pop();
      if (!table || CLAUSE_WORDS.has(table.toUpperCase())) continue;
      const alias = m[2] && !CLAUSE_WORDS.has(m[2].toUpperCase()) && !keywordsFor(dialect).has(m[2].toUpperCase()) ? m[2] : "";
      out.push({ table, alias, qualifier: parts[0] || "", index: m.index });
    }
    return out;
  }

  /** 由表名生成别名：order_items → oi，customers → c；与已用别名冲突时加数字 */
  function makeAlias(table, used) {
    const words = String(table).split(/[_\s]+|(?<=[a-z])(?=[A-Z])/).filter(Boolean);
    let base = words.map((w) => w[0]).join("").toLowerCase() || "t";
    if (!/^[a-z_]/.test(base)) base = "t" + base;
    const taken = new Set([...(used || [])].map((s) => String(s).toLowerCase()));
    if (!taken.has(base) && !kwSet.has(base.toUpperCase())) return base;
    for (let i = 2; i < 100; i++) if (!taken.has(base + i)) return base + i;
    return base + "_x";
  }

  const SYSTEM_TABLE_RE = /^(?:dual|sqlite_\w+|pg_\w+|information_schema|sys\w*|all_\w+|user_\w+|dba_\w+|v\$\w+|gv\$\w+)$/i;

  /** FROM / JOIN / UPDATE / INTO 后面、未加限定且不在 known（小写 Set）里的表名 token */
  function unknownTableTokens(sql, dialect, known) {
    if (!known || !known.size) return [];
    const kws = keywordsFor(dialect);
    const masked = mask(sql, dialect);
    const ctes = new Set();
    for (const m of masked.matchAll(/\bWITH\s+(?:RECURSIVE\s+)?([A-Za-z_][A-Za-z0-9_$]*)/gi)) ctes.add(m[1].toLowerCase());
    for (const m of masked.matchAll(/,\s*([A-Za-z_][A-Za-z0-9_$]*)\s+AS\s*\(/gi)) ctes.add(m[1].toLowerCase());
    const out = [];
    let expect = false;
    for (const m of tokensFor(sql, dialect)) {
      const g = m.groups || {};
      if (g.comment != null) continue;
      if (g.word != null) {
        const up = g.word.toUpperCase();
        if (TABLE_LEAD.has(up)) { expect = true; continue; }
        if (expect) {
          expect = false;
          const next = sql[m.index + m[0].length];
          const lower = g.word.toLowerCase();
          if (next === "." || next === "(" || kws.has(up) || ctes.has(lower) || known.has(lower) || SYSTEM_TABLE_RE.test(g.word)) continue;
          if (m.index > 0 && sql[m.index - 1] === ".") continue;
          out.push({ name: g.word, index: m.index });
        }
        continue;
      }
      expect = false;
    }
    return out;
  }

  /**
   * 单表 SELECT（DataGrip 的可编辑结果集）：SELECT 列 FROM 表 [别名] [WHERE …] [ORDER BY …] [LIMIT …]
   * 列只能是 * 或普通列名（可带别名前缀，不能改名、不能是表达式）；不含 JOIN / GROUP BY / DISTINCT / UNION / 子查询。
   * 返回 { table, qualifier } 或 null。
   */
  function singleTableSelect(sql, dialect) {
    let text = mask(sql, dialect, true).trim().replace(/;\s*$/, "");
    if (!/^SELECT\b/i.test(text)) return null;
    if (/\b(?:JOIN|GROUP\s+BY|HAVING|UNION|INTERSECT|EXCEPT|MINUS|DISTINCT|INTO|FOR\s+UPDATE|CONNECT\s+BY|PIVOT|WINDOW|LATERAL)\b/i.test(text)) return null;
    if (/\(\s*SELECT\b/i.test(text)) return null;
    text = text.replace(/^SELECT\s+(?:TOP\s*\(?\s*\d+\s*\)?\s+(?:PERCENT\s+)?)?/i, "");
    const fromAt = text.search(/\bFROM\b/i);
    if (fromAt < 0) return null;
    const cols = text.slice(0, fromAt).trim();
    const items = cols.split(",").map((s) => s.trim());
    const simple = /^(?:[A-Za-z_][\w$]*\.)?(?:\*|[A-Za-z_][\w$]*|`[^`]+`|"[^"]+"|\[[^\]]+\])$/;
    if (!items.length || !items.every((s) => simple.test(s))) return null;
    const rest = text.slice(fromAt + 4);
    const ident = '(?:[A-Za-z_][\\w$]*|`[^`]+`|"[^"]+"|\\[[^\\]]+\\])';
    const m = new RegExp(`^\\s+(${ident}(?:\\.${ident})?)(?:\\s+(?:AS\\s+)?([A-Za-z_][\\w$]*))?\\s*([\\s\\S]*)$`, "i").exec(rest);
    if (!m) return null;
    let tail = m[3] || "";
    if (m[2] && /^(?:WHERE|ORDER|LIMIT|OFFSET|FETCH|SAMPLE|FINAL|PREWHERE|SETTINGS)$/i.test(m[2])) tail = m[2] + " " + tail;
    if (tail.trim() && !/^(?:WHERE|ORDER\s+BY|LIMIT|OFFSET|FETCH)\b/i.test(tail.trim())) return null; // FROM a, b / 其它子句
    const parts = m[1].split(/\s*\.\s*/);
    const quoted = /^[`"[]/.test(parts[parts.length - 1]);
    const table = unquote(parts.pop());
    return { table, qualifier: parts.length ? unquote(parts[0]) : "", quoted };
  }

  /** 只读语句（可以安全地重复执行刷新结果） */
  function isReadQuery(sql, dialect) {
    const text = mask(sql, dialect).trim();
    const first = (/^([A-Za-z]+)/.exec(text) || [])[1];
    const up = first ? first.toUpperCase() : "";
    if (up === "SELECT") return !/\bINTO\b/i.test(text) && !/\bFOR\s+UPDATE\b/i.test(text);
    if (up === "EXPLAIN") return !(/\bANALYZE\b/i.test(text) && /\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i.test(text));
    if (["SHOW", "DESC", "DESCRIBE", "VALUES", "TABLE"].includes(up)) return true;
    if (up === "PRAGMA") return !/=/.test(text);
    if (up === "WITH") return !/\b(?:INSERT|UPDATE|DELETE|MERGE)\b/i.test(text);
    return false;
  }

  // ---------------------------------------------------------------------------
  // 轻量格式化：关键字大写 + 主句换行缩进（不重排表达式，保守不破坏语义）
  // ---------------------------------------------------------------------------

  const CLAUSE_BREAKS = ["SELECT", "FROM", "WHERE", "GROUP BY", "ORDER BY", "HAVING", "LIMIT", "OFFSET", "VALUES", "SET", "RETURNING", "UNION", "EXCEPT", "INTERSECT"];
  const JOIN_BREAKS = ["LEFT JOIN", "RIGHT JOIN", "INNER JOIN", "FULL JOIN", "CROSS JOIN", "LEFT OUTER JOIN", "RIGHT OUTER JOIN", "JOIN"];

  function format(sql, dialect) {
    const kws = keywordsFor(dialect);
    const tokens = [];
    for (const m of tokensFor(sql, dialect)) {
      const g = m.groups || {};
      if (g.comment != null) { tokens.push({ t: "comment", v: m[0] }); continue; }
      if (g.word != null && kws.has(g.word.toUpperCase())) tokens.push({ t: "kw", v: g.word.toUpperCase() });
      else if (g.op === ",") tokens.push({ t: "comma", v: "," });
      else if (g.op === "(") tokens.push({ t: "open", v: "(" });
      else if (g.op === ")") tokens.push({ t: "close", v: ")" });
      else if (g.op === ";") tokens.push({ t: "semi", v: ";" });
      else tokens.push({ t: "raw", v: m[0] });
    }
    // 合并相邻词判断两词子句（GROUP BY / LEFT JOIN 等）
    const lines = [];
    let line = "";
    const emit = () => {
      // 收尾标点间距：token 间统一空格，再在行级修正 , . ( ) :: 的多余空格
      const fixed = line
        .replace(/ ([,.;:)])/g, "$1")
        .replace(/(?<=[A-Za-z0-9_]) \(/g, "(") // 函数调用不留空格：COUNT(*)
        .replace(/\( /g, "(")
        .replace(/ :: /g, "::")
        .trimEnd();
      if (fixed.trim()) lines.push(fixed);
      line = "";
    };
    for (let i = 0; i < tokens.length; i++) {
      const tk = tokens[i];
      if (tk.t === "comment") {
        // 注释原样保留（格式化不得丢注释）：先结束当前行，再按原样成行输出
        emit();
        for (const part of tk.v.split("\n")) {
          const lineText = part.trimEnd();
          if (lineText.trim()) lines.push(lineText);
        }
        continue;
      }
      const two = tk.t === "kw" && tokens[i + 1] && tokens[i + 1].t === "kw" ? tk.v + " " + tokens[i + 1].v : null;
      if (two && (CLAUSE_BREAKS.includes(two) || JOIN_BREAKS.includes(two))) {
        emit();
        line = (JOIN_BREAKS.includes(two) ? "  " : "") + two + " ";
        i++;
        continue;
      }
      if (tk.t === "kw" && (CLAUSE_BREAKS.includes(tk.v) || JOIN_BREAKS.includes(tk.v))) {
        emit();
        line = (JOIN_BREAKS.includes(tk.v) ? "  " : "") + tk.v + " ";
        continue;
      }
      if (tk.t === "semi") {
        line += ";";
        emit();
        continue;
      }
      line += tk.v + " ";
    }
    emit();
    return lines.join("\n");
  }

  return {
    highlight, splitStatements, statementAt, dangerousStatement, completionContext, format, keywordsFor, KEYWORDS_COMMON,
    tableList, makeAlias, unknownTableTokens, singleTableSelect, isReadQuery, unquote,
  };
})();
