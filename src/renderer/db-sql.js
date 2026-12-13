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

  const ESC_RE = /[&<>]/;
  function esc(s) {
    const str = String(s);
    if (!ESC_RE.test(str)) return str;
    return str.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  }

  // 单遍词法：注释 / 字符串 / 引号标识符 / 数字 / 关键字 / 函数
  // 使用位置捕获组替代命名捕获组（避免为每个 token 分配 m.groups 对象）
  // 标准 SQL：1=comment, 2=dq, 3=str, 4=qident, 5=num, 6=word, 7=op
  const TOKEN_RE = /(--[^\n]*|#[^\n]*|\/\*[\s\S]*?\*\/)|(\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$[\s\S]*?\$(?:[A-Za-z_][A-Za-z0-9_]*)?\$)|('(?:[^'\\]|\\.|'')*'|"(?:[^"\\]|\\.|"")*")|(`[^`]*`)|(\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([A-Za-z_][A-Za-z0-9_$]*)|(<>|!=|>=|<=|::|:=|[-+*/%<>=~!@#&|^?:;,.()])/g;
  // T-SQL：1=comment, 2=str, 3=qident, 4=num, 5=word, 6=op
  const TSQL_TOKEN_RE = /(--[^\n]*|\/\*[\s\S]*?\*\/)|([Nn]?'(?:[^']|'')*'|"(?:[^"]|"")*")|(\[(?:[^\]]|\]\])*\])|(0[xX][0-9A-Fa-f]*|\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b)|([@#]{0,2}[A-Za-z_][A-Za-z0-9_$]*)|(<>|!=|>=|<=|[-+*/%<>=~!@#&|^?:;,.()])/g;
  const HAS_WITH_RE = /\bWITH\b/i;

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

  function collectCteNames(sql, dialect) {
    if (!HAS_WITH_RE.test(sql)) return null;
    const masked = mask(sql, dialect);
    const ctes = new Set();
    const withRe = /\bWITH\s+(?:RECURSIVE\s+)?([A-Za-z_][A-Za-z0-9_$]*)/gi;
    let m;
    while ((m = withRe.exec(masked))) ctes.add(m[1].toLowerCase());
    const commaRe = /,\s*([A-Za-z_][A-Za-z0-9_$]*)\s+AS\s*\(/gi;
    while ((m = commaRe.exec(masked))) ctes.add(m[1].toLowerCase());
    return ctes.size ? ctes : null;
  }

  /**
   * highlight(sql, dialect, { knownTables, outUnknown })：knownTables（小写表名 Set）非空时，
   * FROM / JOIN / UPDATE / INTO 后面不存在的表名加波浪线（PyCharm 的 unresolved table）。
   * 单遍词法完成高亮与未知表收集，避免重复扫全文与分配 named groups 对象。
   */
  function highlight(sql, dialect, opts) {
    const kws = keywordsFor(dialect);
    const known = opts && opts.knownTables && opts.knownTables.size ? opts.knownTables : null;
    const outUnknown = opts && Array.isArray(opts.outUnknown) ? opts.outUnknown : null;
    const ctes = known ? collectCteNames(sql, dialect) : null;
    const isMssql = dialect === "mssql";
    const re = isMssql ? TSQL_TOKEN_RE : TOKEN_RE;
    re.lastIndex = 0;
    const chunks = [];
    let last = 0;
    let expect = false;
    let m;
    while ((m = re.exec(sql))) {
      const idx = m.index;
      let raw = m[0];
      let comment = m[1];
      let dq;
      let str;
      let qident;
      let num;
      let word;
      let op;
      if (isMssql) {
        if (comment !== undefined && comment.charCodeAt(0) === 47 && comment.charCodeAt(1) === 42) {
          re.lastIndex = blockCommentEnd(sql, idx);
          raw = sql.slice(idx, re.lastIndex);
          comment = raw;
        }
        str = m[2];
        qident = m[3];
        num = m[4];
        word = m[5];
        op = m[6];
      } else {
        dq = m[2];
        str = m[3];
        qident = m[4];
        num = m[5];
        word = m[6];
        op = m[7];
      }
      if (idx > last) chunks.push(esc(sql.slice(last, idx)));
      if (comment !== undefined) {
        chunks.push(`<span class="sql-cm">${esc(comment)}</span>`);
      } else if (dq !== undefined) {
        expect = false;
        chunks.push(`<span class="sql-st">${esc(dq)}</span>`);
      } else if (str !== undefined) {
        expect = false;
        chunks.push(`<span class="sql-st">${esc(str)}</span>`);
      } else if (qident !== undefined) {
        expect = false;
        chunks.push(`<span class="sql-id">${esc(qident)}</span>`);
      } else if (num !== undefined) {
        expect = false;
        chunks.push(`<span class="sql-nm">${esc(num)}</span>`);
      } else if (word !== undefined) {
        const up = word.toUpperCase();
        let isUnknown = false;
        if (known) {
          if (TABLE_LEAD.has(up)) {
            expect = true;
          } else if (expect) {
            expect = false;
            const next = sql[idx + raw.length];
            const lower = word.toLowerCase();
            if (
              next !== "." && next !== "(" &&
              !kws.has(up) &&
              !(ctes && ctes.has(lower)) &&
              !known.has(lower) &&
              !SYSTEM_TABLE_RE.test(word) &&
              !(idx > 0 && sql[idx - 1] === ".")
            ) {
              isUnknown = true;
              if (outUnknown) outUnknown.push({ name: word, index: idx });
            }
          }
        }
        if (isUnknown) chunks.push(`<span class="sql-unknown">${esc(word)}</span>`);
        else if (kws.has(up)) chunks.push(`<span class="sql-kw">${esc(word)}</span>`);
        else if (sql[idx + raw.length] === "(") chunks.push(`<span class="sql-fn">${esc(word)}</span>`);
        else chunks.push(esc(word));
      } else if (op !== undefined) {
        expect = false;
        chunks.push(op === ";" ? `<span class="sql-punc">;</span>` : esc(op));
      }
      last = idx + raw.length;
    }
    if (last < sql.length) chunks.push(esc(sql.slice(last)));
    return chunks.join("");
  }

  /** 去掉字符串/注释，便于语句边界识别（保留位置：用空格等长替换） */
  /** keepIdent：保留双引号 / 方括号标识符（结构解析用；MySQL 的双引号字符串也会被保留，但只影响表名识别） */
  function mask(sql, dialect, keepIdent) {
    if (dialect === "mssql") return maskTsql(sql, keepIdent);
    TOKEN_RE.lastIndex = 0;
    return sql.replace(TOKEN_RE, (m, comment, dq, str) => {
      if (keepIdent && str !== undefined && m.charCodeAt(0) === 34) return m;
      if (comment !== undefined || str !== undefined || dq !== undefined) return " ".repeat(m.length);
      return m;
    });
  }

  /** T-SQL has escaped brackets, nested comments, #temp names and no backslash string escape. */
  function maskTsql(sql, keepIdent) {
    const chunks = [];
    let end = 0;
    TSQL_TOKEN_RE.lastIndex = 0;
    let token;
    while ((token = TSQL_TOKEN_RE.exec(sql))) {
      const idx = token.index;
      let raw = token[0];
      const comment = token[1];
      if (comment !== undefined && comment.charCodeAt(0) === 47 && comment.charCodeAt(1) === 42) {
        TSQL_TOKEN_RE.lastIndex = blockCommentEnd(sql, idx);
        raw = sql.slice(idx, TSQL_TOKEN_RE.lastIndex);
      }
      const str = token[2];
      const qident = token[3];
      if (idx > end) chunks.push(sql.slice(end, idx));
      const ident = qident !== undefined || (str !== undefined && raw.charCodeAt(0) === 34);
      chunks.push(
        comment !== undefined || str !== undefined || qident !== undefined
          ? (keepIdent && ident ? raw : raw.replace(/[^\r\n]/g, " "))
          : raw
      );
      end = idx + raw.length;
    }
    if (end < sql.length) chunks.push(sql.slice(end));
    return chunks.join("");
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
    const ctes = collectCteNames(sql, dialect);
    const isMssql = dialect === "mssql";
    const re = isMssql ? TSQL_TOKEN_RE : TOKEN_RE;
    re.lastIndex = 0;
    const out = [];
    let expect = false;
    let m;
    while ((m = re.exec(sql))) {
      const comment = m[1];
      if (comment !== undefined) {
        if (isMssql && comment.charCodeAt(0) === 47 && comment.charCodeAt(1) === 42) {
          re.lastIndex = blockCommentEnd(sql, m.index);
        }
        continue;
      }
      const word = isMssql ? m[5] : m[6];
      if (word !== undefined) {
        const up = word.toUpperCase();
        if (TABLE_LEAD.has(up)) { expect = true; continue; }
        if (expect) {
          expect = false;
          const next = sql[m.index + m[0].length];
          const lower = word.toLowerCase();
          if (next === "." || next === "(" || kws.has(up) || (ctes && ctes.has(lower)) || known.has(lower) || SYSTEM_TABLE_RE.test(word)) continue;
          if (m.index > 0 && sql[m.index - 1] === ".") continue;
          out.push({ name: word, index: m.index });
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
    const isMssql = dialect === "mssql";
    const re = isMssql ? TSQL_TOKEN_RE : TOKEN_RE;
    re.lastIndex = 0;
    const tokens = [];
    let m;
    while ((m = re.exec(sql))) {
      let raw = m[0];
      const comment = m[1];
      if (comment !== undefined) {
        if (isMssql && comment.charCodeAt(0) === 47 && comment.charCodeAt(1) === 42) {
          re.lastIndex = blockCommentEnd(sql, m.index);
          raw = sql.slice(m.index, re.lastIndex);
        }
        tokens.push({ t: "comment", v: raw });
        continue;
      }
      const word = isMssql ? m[5] : m[6];
      const op = isMssql ? m[6] : m[7];
      if (word !== undefined && kws.has(word.toUpperCase())) tokens.push({ t: "kw", v: word.toUpperCase() });
      else if (op === ",") tokens.push({ t: "comma", v: "," });
      else if (op === "(") tokens.push({ t: "open", v: "(" });
      else if (op === ")") tokens.push({ t: "close", v: ")" });
      else if (op === ";") tokens.push({ t: "semi", v: ";" });
      else tokens.push({ t: "raw", v: raw });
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
