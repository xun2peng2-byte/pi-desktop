"use strict";

// ---------------------------------------------------------------------------
// 项目数据库配置自动发现
//
// 只读扫描项目根目录下常见的配置文件，把能认出来的数据库连接整理成候选：
//   - .env 系列：DATABASE_URL / *_DATABASE_URL / *_DSN，以及 DB_HOST、POSTGRES_*、MYSQL_*、PG* 等分散变量
//   - docker-compose / compose：postgres、mysql/mariadb、mssql、clickhouse、oracle 镜像的端口映射与账号
//   - prisma/schema.prisma 的 datasource、Spring application.properties / application.yml、Rails config/database.yml
//   - 根目录及 db/、data/ 等目录下的 SQLite 文件
// 不联网、不写文件、不跟进子目录递归；结果只用于预填「新建数据源」表单，保存与否由用户决定。
// ---------------------------------------------------------------------------

const fs = require("fs");
const path = require("path");
let yamlModule = null;
function loadYaml() {
  if (!yamlModule) yamlModule = require("js-yaml");
  return yamlModule;
}

const MAX_FILE_BYTES = 256 * 1024;
const MAX_CANDIDATES = 20;
const ENV_FILES = [".env", ".env.local", ".env.development", ".env.development.local", ".env.dev", ".env.example", ".env.sample"];
const COMPOSE_FILES = ["docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml", "docker-compose.dev.yml", "docker-compose.override.yml"];
const SQLITE_DIRS = [".", "db", "data", "prisma", "database", "storage", "instance", "var"];
const SQLITE_EXT = /\.(sqlite3?|db)$/i;
const DEFAULT_PORTS = { mysql: 3306, postgres: 5432, mssql: 1433, oracle: 1521, clickhouse: 8123 };
const SCHEME_TYPES = {
  postgres: "postgres", postgresql: "postgres", pg: "postgres", pgsql: "postgres",
  mysql: "mysql", mysql2: "mysql", mariadb: "mysql",
  sqlserver: "mssql", mssql: "mssql", sqlsrv: "mssql",
  clickhouse: "clickhouse", oracle: "oracle",
  sqlite: "sqlite", sqlite3: "sqlite", file: "sqlite",
};
const URL_KEY = /(^|_)(DATABASE_URL|DB_URL|DSN|DATABASE_URI|DB_URI)$|^(POSTGRES|POSTGRESQL|PG|MYSQL|MARIADB|MSSQL|CLICKHOUSE)(_[A-Z0-9]+)*_(URL|URI)$/;
const PLACEHOLDER = /\$\{|<[^>]*>|^(changeme|your[_-]?password|password|secret|xxx+|\*+)$/i;

function readText(file) {
  try {
    const stat = fs.statSync(file);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return null;
    return fs.readFileSync(file, "utf8");
  } catch {
    return null;
  }
}

/** KEY=VALUE（支持 export 前缀、引号、未加引号时的行尾注释） */
function parseEnv(text) {
  const env = new Map();
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const match = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_.]*)\s*=\s*(.*)$/.exec(line);
    if (!match) continue;
    let value = match[2].trim();
    const quote = value[0];
    if ((quote === '"' || quote === "'") && value.lastIndexOf(quote) > 0) value = value.slice(1, value.lastIndexOf(quote));
    else value = value.replace(/\s+#.*$/, "");
    env.set(match[1], value);
  }
  return env;
}

/** ${VAR} / ${VAR:-default} / $VAR 用同目录 .env 展开（docker compose 的行为） */
function expandVars(value, env) {
  return String(value == null ? "" : value).replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::?-([^}]*))?\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (all, name, fallback, bare) => {
    const key = name || bare;
    if (env.has(key) && env.get(key) !== "") return env.get(key);
    return fallback !== undefined ? fallback : all;
  });
}

function isPlaceholder(value) {
  return !value || PLACEHOLDER.test(String(value).trim());
}

function cleanSecret(value) {
  return isPlaceholder(value) ? "" : String(value);
}

/** postgres://u:p@h:5432/db、jdbc:mysql://h/db、sqlserver://h:1433;database=x、file:./dev.db、sqlite:///abs.db */
function parseConnectionUrl(input, baseDir) {
  let url = String(input || "").trim();
  if (!url) return null;
  if (url.toLowerCase().startsWith("jdbc:")) url = url.slice(5);
  const scheme = (/^([a-z][a-z0-9+.-]*):/i.exec(url) || [])[1];
  if (!scheme) return null;
  const type = SCHEME_TYPES[scheme.toLowerCase().split("+")[0]];
  if (!type) return null;
  if (type === "sqlite") {
    let file = url.slice(scheme.length + 1).replace(/^\/\/(?=\/)/, "").replace(/^\/\//, "");
    file = file.split("?")[0];
    if (!file || file === ":memory:" || isPlaceholder(file)) return null;
    return { type, filePath: path.resolve(baseDir, decodeURIComponent(file)) };
  }
  // Oracle JDBC：oracle:thin:@//host:1521/SERVICE、oracle:thin:@host:1521:SID
  if (type === "oracle") {
    const m = /@\/{0,2}([^:/@?]+)(?::(\d+))?(?:[:/]([\w.$-]+))?/.exec(url);
    if (!m || isPlaceholder(m[1])) return null;
    return { type, host: m[1], port: Number(m[2]) || DEFAULT_PORTS.oracle, user: "", password: "", database: "", serviceName: m[3] || "" };
  }
  // SQL Server JDBC：sqlserver://host:1433;databaseName=x;user=sa;password=...
  const semi = url.indexOf(";");
  const params = {};
  if (semi > 0) {
    for (const part of url.slice(semi + 1).split(";")) {
      const eq = part.indexOf("=");
      if (eq > 0) params[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
    }
    url = url.slice(0, semi);
  }
  let parsed;
  try {
    parsed = new URL(url.replace(/^[a-z][a-z0-9+.-]*:/i, "http:"));
  } catch {
    return null;
  }
  const database = decodeURIComponent(parsed.pathname.replace(/^\/+/, "").split("/")[0] || "")
    || params.databasename || params.database || "";
  const host = parsed.hostname.replace(/^\[|\]$/g, "");
  if (!host || isPlaceholder(host)) return null;
  return {
    type,
    host,
    port: Number(parsed.port) || DEFAULT_PORTS[type],
    user: decodeURIComponent(parsed.username || "") || params.user || params.username || "",
    password: cleanSecret(decodeURIComponent(parsed.password || "") || params.password || ""),
    database: isPlaceholder(database) ? "" : database,
  };
}

/** 分散变量：Laravel DB_*、通用 DB_*、POSTGRES_*、MYSQL_*、libpq 的 PG* */
function candidatesFromDiscreteEnv(env) {
  const out = [];
  const pick = (...keys) => {
    for (const key of keys) if (env.has(key) && env.get(key) !== "") return env.get(key);
    return "";
  };
  const laravel = { mysql: "mysql", mariadb: "mysql", pgsql: "postgres", postgres: "postgres", sqlsrv: "mssql", sqlite: "sqlite" }[pick("DB_CONNECTION").toLowerCase()];
  const dbHost = pick("DB_HOST");
  if (laravel === "sqlite") {
    const file = pick("DB_DATABASE");
    if (file && !isPlaceholder(file)) out.push({ type: "sqlite", filePath: file, key: "DB_CONNECTION=sqlite" });
  } else if (dbHost || laravel) {
    const type = laravel || { 5432: "postgres", 3306: "mysql", 1433: "mssql", 8123: "clickhouse", 1521: "oracle" }[Number(pick("DB_PORT"))] || "";
    if (type && dbHost && !isPlaceholder(dbHost)) {
      out.push({
        type, host: dbHost, port: Number(pick("DB_PORT")) || DEFAULT_PORTS[type],
        user: pick("DB_USERNAME", "DB_USER"), password: cleanSecret(pick("DB_PASSWORD", "DB_PASS")),
        database: pick("DB_DATABASE", "DB_NAME"), key: "DB_HOST",
      });
    }
  }
  const pgHost = pick("POSTGRES_HOST", "PGHOST");
  if (pgHost && !isPlaceholder(pgHost)) {
    out.push({
      type: "postgres", host: pgHost, port: Number(pick("POSTGRES_PORT", "PGPORT")) || 5432,
      user: pick("POSTGRES_USER", "PGUSER"), password: cleanSecret(pick("POSTGRES_PASSWORD", "PGPASSWORD")),
      database: pick("POSTGRES_DB", "PGDATABASE"), key: pick("POSTGRES_HOST") ? "POSTGRES_HOST" : "PGHOST",
    });
  }
  const myHost = pick("MYSQL_HOST");
  if (myHost && !isPlaceholder(myHost)) {
    const user = pick("MYSQL_USER") || (pick("MYSQL_ROOT_PASSWORD") ? "root" : "");
    out.push({
      type: "mysql", host: myHost, port: Number(pick("MYSQL_PORT")) || 3306, user,
      password: cleanSecret(user === "root" && !pick("MYSQL_PASSWORD") ? pick("MYSQL_ROOT_PASSWORD") : pick("MYSQL_PASSWORD")),
      database: pick("MYSQL_DATABASE", "MYSQL_DB"), key: "MYSQL_HOST",
    });
  }
  return out;
}

function imageType(image) {
  const name = String(image || "").toLowerCase();
  if (/postgres|postgis|timescale|pgvector|supabase\/postgres/.test(name)) return "postgres";
  if (/mysql|mariadb|percona/.test(name)) return "mysql";
  if (/mssql|sql-server|azure-sql-edge/.test(name)) return "mssql";
  if (/clickhouse/.test(name)) return "clickhouse";
  if (/oracle|gvenzl\/oracle/.test(name)) return "oracle";
  return "";
}

/** "5433:5432"、"127.0.0.1:5433:5432"、{ published, target }；没有映射到宿主机时返回 0 */
function publishedPort(ports, target) {
  for (const entry of Array.isArray(ports) ? ports : []) {
    if (entry && typeof entry === "object") {
      if (Number(entry.target) === target && Number(entry.published)) return Number(entry.published);
      continue;
    }
    const parts = String(entry).split("/")[0].split(":");
    if (parts.length < 2) continue;
    const container = Number(parts[parts.length - 1]);
    const host = Number(parts[parts.length - 2]);
    if (container === target && host) return host;
  }
  return 0;
}

function composeEnvironment(service, dotenv) {
  const env = new Map();
  const raw = service && service.environment;
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const text = String(item);
      const eq = text.indexOf("=");
      if (eq > 0) env.set(text.slice(0, eq), expandVars(text.slice(eq + 1), dotenv));
    }
  } else if (raw && typeof raw === "object") {
    for (const [key, value] of Object.entries(raw)) env.set(key, expandVars(value == null ? "" : value, dotenv));
  }
  return env;
}

/** compose 里每个数据库服务一个候选；同时返回「服务名 → 宿主机端口」用来改写 .env 里的容器内地址 */
function candidatesFromCompose(text, dotenv) {
  let doc;
  try {
    doc = loadYaml().load(text);
  } catch {
    return { candidates: [], services: new Map() };
  }
  const services = new Map();
  const candidates = [];
  for (const [name, service] of Object.entries((doc && doc.services) || {})) {
    if (!service || typeof service !== "object") continue;
    const type = imageType(expandVars(service.image, dotenv));
    if (!type) continue;
    const env = composeEnvironment(service, dotenv);
    const ports = Array.isArray(service.ports)
      ? service.ports.map((entry) => (entry && typeof entry === "object" ? { ...entry, published: expandVars(entry.published, dotenv) } : expandVars(entry, dotenv)))
      : [];
    const port = publishedPort(ports, DEFAULT_PORTS[type]);
    services.set(name, { type, port });
    if (!port) continue; // 没映射到宿主机：本机连不上，只用于改写 .env 地址
    const get = (...keys) => {
      for (const key of keys) if (env.get(key)) return env.get(key);
      return "";
    };
    let user = "";
    let password = "";
    let database = "";
    if (type === "postgres") {
      user = get("POSTGRES_USER") || "postgres";
      password = get("POSTGRES_PASSWORD");
      database = get("POSTGRES_DB") || user;
    } else if (type === "mysql") {
      user = get("MYSQL_USER", "MARIADB_USER") || "root";
      password = user === "root" ? get("MYSQL_ROOT_PASSWORD", "MARIADB_ROOT_PASSWORD") : get("MYSQL_PASSWORD", "MARIADB_PASSWORD");
      database = get("MYSQL_DATABASE", "MARIADB_DATABASE");
    } else if (type === "mssql") {
      user = "sa";
      password = get("MSSQL_SA_PASSWORD", "SA_PASSWORD");
    } else if (type === "clickhouse") {
      user = get("CLICKHOUSE_USER") || "default";
      password = get("CLICKHOUSE_PASSWORD");
      database = get("CLICKHOUSE_DB");
    } else if (type === "oracle") {
      user = get("APP_USER") || "system";
      password = get("APP_USER_PASSWORD", "ORACLE_PASSWORD");
    }
    candidates.push({ type, host: "127.0.0.1", port, user, password: cleanSecret(password), database, key: `services.${name}` });
  }
  return { candidates, services };
}

function candidateFromPrisma(text, prismaDir, env) {
  const block = /datasource\s+\w+\s*\{([\s\S]*?)\}/.exec(String(text || ""));
  if (!block) return null;
  const body = block[1];
  const literal = /url\s*=\s*"([^"]+)"/.exec(body);
  const fromEnv = /url\s*=\s*env\(\s*"([^"]+)"\s*\)/.exec(body);
  const url = literal ? literal[1] : fromEnv && env.get(fromEnv[1]);
  if (!url) return null;
  // Prisma 的 file: 相对路径以 schema 所在目录为基准
  const parsed = parseConnectionUrl(url, prismaDir);
  return parsed ? { ...parsed, key: literal ? "datasource.url" : `env("${fromEnv[1]}")` } : null;
}

function candidatesFromSpring(text, isYaml) {
  let props = {};
  if (isYaml) {
    try {
      const doc = loadYaml().load(text);
      const ds = doc && doc.spring && doc.spring.datasource;
      if (ds) props = { url: ds.url, username: ds.username, password: ds.password };
    } catch {
      return [];
    }
  } else {
    const env = parseEnv(text);
    props = { url: env.get("spring.datasource.url"), username: env.get("spring.datasource.username"), password: env.get("spring.datasource.password") };
  }
  const parsed = props.url && parseConnectionUrl(props.url, ".");
  if (!parsed || parsed.type === "sqlite") return [];
  return [{ ...parsed, user: parsed.user || String(props.username || ""), password: parsed.password || cleanSecret(props.password), key: "spring.datasource" }];
}

function candidatesFromRails(text, root) {
  let doc;
  try {
    doc = loadYaml().load(String(text || "").replace(/<%=?[\s\S]*?%>/g, ""));
  } catch {
    return [];
  }
  const env = doc && (doc.development || doc.default);
  if (!env || typeof env !== "object") return [];
  const type = { postgresql: "postgres", postgis: "postgres", mysql2: "mysql", trilogy: "mysql", sqlserver: "mssql", sqlite3: "sqlite" }[String(env.adapter || "").toLowerCase()];
  if (!type) return [];
  if (type === "sqlite") return env.database ? [{ type, filePath: path.resolve(root, String(env.database)), key: "development" }] : [];
  return [{
    type, host: String(env.host || "127.0.0.1"), port: Number(env.port) || DEFAULT_PORTS[type],
    user: String(env.username || ""), password: cleanSecret(env.password), database: String(env.database || ""), key: "development",
  }];
}

function sqliteFiles(root) {
  const out = [];
  for (const dir of SQLITE_DIRS) {
    const abs = path.join(root, dir);
    let entries = [];
    try {
      entries = fs.readdirSync(abs, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile() || !SQLITE_EXT.test(entry.name)) continue;
      const file = path.join(abs, entry.name);
      try {
        const fd = fs.openSync(file, "r");
        const header = Buffer.alloc(16);
        fs.readSync(fd, header, 0, 16, 0);
        fs.closeSync(fd);
        // 只认真正的 SQLite 文件头，避免把同名的其它文件当成数据库
        if (header.toString("latin1") !== "SQLite format 3\u0000") continue;
      } catch {
        continue;
      }
      out.push({ type: "sqlite", filePath: file, rel: path.relative(root, file) });
    }
  }
  return out;
}

function candidateKey(c) {
  return c.type === "sqlite"
    ? `sqlite|${path.resolve(c.filePath || "")}`
    : `${c.type}|${String(c.host || "").toLowerCase()}|${c.port}|${c.database || ""}|${c.user || ""}`;
}

/** 容器内地址（如 db:5432）若对应 compose 里映射到宿主机的服务，改写成 127.0.0.1:映射端口 */
function mapComposeHost(candidate, services) {
  if (!candidate.host || candidate.type === "sqlite") return candidate;
  const service = services.get(candidate.host);
  if (!service || !service.port) return candidate;
  return { ...candidate, host: "127.0.0.1", port: service.port };
}

/**
 * 扫描一个项目根目录。
 * @returns {Array<{type,host?,port?,user?,password?,database?,filePath?,source,example}>}
 */
function discoverProject(root) {
  const resolved = path.resolve(String(root || ""));
  try {
    if (!fs.statSync(resolved).isDirectory()) return [];
  } catch {
    return [];
  }
  const found = [];
  const add = (candidate, file, example = false) => {
    if (!candidate) return;
    found.push({ ...candidate, source: `${file}${candidate.key ? ` · ${candidate.key}` : ""}`, example });
  };

  // .env：先合并成一张表（compose 展开变量要用），候选按文件分别记来源
  const dotenv = new Map();
  const envFiles = [];
  for (const name of ENV_FILES) {
    const text = readText(path.join(resolved, name));
    if (text == null) continue;
    const env = parseEnv(text);
    envFiles.push({ name, env, example: /example|sample/.test(name) });
    if (!/example|sample/.test(name)) for (const [key, value] of env) if (!dotenv.has(key)) dotenv.set(key, value);
  }

  let services = new Map();
  for (const name of COMPOSE_FILES) {
    const text = readText(path.join(resolved, name));
    if (text == null) continue;
    const result = candidatesFromCompose(text, dotenv);
    for (const [key, value] of result.services) services.set(key, value);
    for (const candidate of result.candidates) add(candidate, name);
  }

  for (const { name, env, example } of envFiles) {
    for (const [key, value] of env) {
      if (!URL_KEY.test(key)) continue;
      const parsed = parseConnectionUrl(expandVars(value, env), resolved);
      if (parsed) add(mapComposeHost({ ...parsed, key }, services), name, example);
    }
    for (const candidate of candidatesFromDiscreteEnv(env)) {
      const filePath = candidate.type === "sqlite" ? path.resolve(resolved, candidate.filePath) : undefined;
      add(mapComposeHost(filePath ? { ...candidate, filePath } : candidate, services), name, example);
    }
  }

  for (const rel of ["prisma/schema.prisma", "schema.prisma"]) {
    const file = path.join(resolved, rel);
    const text = readText(file);
    if (text != null) add(mapComposeHost(candidateFromPrisma(text, path.dirname(file), dotenv) || null, services), rel);
  }
  for (const rel of ["src/main/resources/application.properties", "src/main/resources/application.yml", "src/main/resources/application.yaml", "application.properties", "application.yml"]) {
    const text = readText(path.join(resolved, rel));
    if (text != null) for (const candidate of candidatesFromSpring(text, /\.ya?ml$/.test(rel))) add(mapComposeHost(candidate, services), rel);
  }
  const rails = readText(path.join(resolved, "config/database.yml"));
  if (rails != null) for (const candidate of candidatesFromRails(rails, resolved)) add(candidate, "config/database.yml");
  for (const { rel, ...candidate } of sqliteFiles(resolved)) add(candidate, rel);

  // 合并重复：同一个库多处出现时保留有密码、非示例的那条，来源合并展示
  const merged = new Map();
  for (const candidate of found) {
    if (candidate.type === "sqlite" && candidate.filePath && !fs.existsSync(candidate.filePath)) continue;
    const key = candidateKey(candidate);
    const prev = merged.get(key);
    if (!prev) {
      merged.set(key, { ...candidate, sources: [candidate.source] });
      continue;
    }
    if (!prev.sources.includes(candidate.source)) prev.sources.push(candidate.source);
    if ((!prev.password && candidate.password) || (prev.example && !candidate.example)) {
      merged.set(key, { ...candidate, sources: prev.sources });
    }
  }
  // 实际配置在前，.env.example 之类的示例模板排后面
  const ordered = [...merged.values()].sort((a, b) => Number(a.example) - Number(b.example));
  return ordered.slice(0, MAX_CANDIDATES).map((candidate, index) => {
    const { key: _key, source: _source, ...rest } = candidate;
    return {
      ...rest,
      id: `${index}-${candidateKey(candidate)}`,
      project: resolved,
      name: candidate.type === "sqlite"
        ? path.basename(candidate.filePath)
        : `${path.basename(resolved)} · ${candidate.database || candidate.type}`,
      hasPassword: !!candidate.password,
    };
  });
}

/** 多个项目一起扫（当前项目在前），按连接去重 */
function discoverProjects(roots) {
  const seen = new Set();
  const out = [];
  for (const root of [...new Set((roots || []).filter(Boolean).map((item) => path.resolve(String(item))))].slice(0, 8)) {
    for (const candidate of discoverProject(root)) {
      const key = candidateKey(candidate);
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(candidate);
      if (out.length >= MAX_CANDIDATES) return out;
    }
  }
  return out;
}

module.exports = { discoverProject, discoverProjects, parseConnectionUrl, parseEnv, candidatesFromCompose, expandVars };
