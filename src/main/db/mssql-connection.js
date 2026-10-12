"use strict";

const fs = require("node:fs");
const { requireDriver } = require("./drivers");
const { openTunnel } = require("./ssh-tunnel");
const { validateReadOnlySql } = require("./agent-tools");
const { quoteIdent } = require("./transfer");

const DEFAULT_PORT = 1433;
const CONNECT_TIMEOUT_MS = 15000;
const REQUEST_TIMEOUT_MS = 120000;
const INT_MIN = -2147483648;
const INT_MAX = 2147483647;

async function createRaw(config) {
  const driver = requireDriver("mssql");
  const server = config.host || "127.0.0.1";
  let port = Number(config.port) || DEFAULT_PORT;
  let tunnel = null;
  let conn;
  try {
    if (config.ssh?.enabled) {
      tunnel = await openTunnel({ ...config.ssh, targetHost: server, targetPort: port });
      port = tunnel.port;
    }
    const ssl = config.ssl || {};
    conn = new driver.Connection({
      server: tunnel ? "127.0.0.1" : server,
      authentication: { type: "default", options: { userName: config.user || "", password: config.password || "" } },
      options: {
        port, database: config.database || "master", appName: "pi-desktop",
        connectTimeout: CONNECT_TIMEOUT_MS, requestTimeout: REQUEST_TIMEOUT_MS,
        encrypt: ssl.enabled !== false, trustServerCertificate: config.trustServerCertificate === true,
        serverName: server, maxRetriesOnTransientErrors: 0,
        cryptoCredentialsDetails: ssl.caPath ? { ca: fs.readFileSync(ssl.caPath) } : {},
      },
    });
    const database = config.database || "master";
    const raw = { conn, driver, tunnel, database, defaultDatabase: database, queue: Promise.resolve(), activeRequest: null, error: null };
    conn.on("error", (error) => { raw.error = error; raw.onError?.(error); });
    conn.on("databaseChange", (name) => { raw.database = name; });
    await new Promise((resolve, reject) => conn.connect((error) => error ? reject(error) : resolve()));
    return raw;
  } catch (error) {
    conn?.close();
    tunnel?.close();
    throw error;
  }
}

function closeRaw(raw) {
  if (!raw) return Promise.resolve();
  raw.tunnel?.close();
  if (raw.conn.closed) return Promise.resolve();
  return new Promise((resolve) => { raw.conn.once("end", resolve); raw.conn.close(); });
}

function attachErrorHandler(raw, callback) {
  raw.onError = callback;
  if (raw.error) callback(raw.error);
}

function enqueue(raw, task) {
  const next = raw.queue.then(task);
  raw.queue = next.catch(() => {}); // A failed request must not block subsequent requests.
  return next;
}

function normalizeValue(value) {
  if (value == null) return null;
  if (Buffer.isBuffer(value)) return `0x${value.toString("hex")}`;
  if (typeof value === "bigint") return value.toString();
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "object") return JSON.stringify(value);
  return value;
}

function parameterType(types, value) {
  if (Buffer.isBuffer(value)) return types.VarBinary;
  if (value instanceof Date) return types.DateTime2;
  if (typeof value === "boolean") return types.Bit;
  if (typeof value === "bigint") return types.BigInt;
  if (typeof value === "number") return Number.isSafeInteger(value) ? (value >= INT_MIN && value <= INT_MAX ? types.Int : types.BigInt) : types.Float;
  return types.NVarChar;
}

function execute(raw, sql, params, options = {}) {
  if (raw.error) return Promise.reject(raw.error);
  return new Promise((resolve, reject) => {
    const sets = [];
    let limited = false;
    const request = new raw.driver.Request(sql, (error, rowCount) => {
      raw.activeRequest = null;
      if (error && !(limited && error.code === "ECANCEL")) return reject(error);
      const first = sets[0] || { columns: [], rows: [], affectedRows: rowCount || 0 };
      resolve(sets.length > 1 ? { ...first, resultSets: sets } : first);
    });
    request.setTimeout(options.timeoutMs || REQUEST_TIMEOUT_MS);
    for (const [index, value] of (params || []).entries()) {
      request.addParameter(`p${index + 1}`, parameterType(raw.driver.TYPES, value), value ?? null);
    }
    request.on("columnMetadata", (columns) => sets.push({
      columns: columns.map((column) => ({ name: column.colName, type: column.type.name })), rows: [],
    }));
    request.on("row", (columns) => {
      const current = sets[sets.length - 1];
      if (options.maxRows && current.rows.length >= options.maxRows) { current.truncated = true; return; }
      current.rows.push(Object.fromEntries(columns.map((column) => [column.metadata.colName, normalizeValue(column.value)])));
      if (options.cancelOnLimit && current.rows.length === options.maxRows) {
        limited = true;
        current.truncated = true;
        request.cancel();
      }
    });
    raw.activeRequest = request;
    if (params?.length) raw.conn.execSql(request);
    else raw.conn.execSqlBatch(request); // Preserve USE, temporary tables and T-SQL batch variable scope.
  });
}

function run(raw, sql, params, options) {
  return enqueue(raw, () => execute(raw, sql, params, options));
}

function runInDatabase(raw, sql, params) {
  return enqueue(raw, async () => {
    if (raw.database !== raw.defaultDatabase) await execute(raw, `USE ${quoteIdent("mssql", raw.defaultDatabase)}`);
    return execute(raw, sql, params);
  });
}

function runReadOnly(raw, sql, options = {}) {
  return run(raw, validateReadOnlySql(sql, "mssql"), undefined, { ...options, cancelOnLimit: true });
}

function cancel(raw) {
  if (!raw.activeRequest) return false;
  raw.activeRequest.cancel();
  return true;
}

function transaction(raw, method) {
  return enqueue(raw, () => new Promise((resolve, reject) => {
    raw.conn[method]((error) => error ? reject(error) : resolve());
  }));
}

async function explain(raw, sql) {
  const statement = validateReadOnlySql(sql, "mssql");
  return enqueue(raw, async () => {
    await execute(raw, "SET SHOWPLAN_XML ON");
    try { return await execute(raw, statement); }
    finally { await execute(raw, "SET SHOWPLAN_XML OFF"); }
  });
}

module.exports = {
  createRaw, closeRaw, attachErrorHandler, run, runInDatabase, runReadOnly, cancel, explain,
  txBegin: (raw) => transaction(raw, "beginTransaction"),
  txCommit: (raw) => transaction(raw, "commitTransaction"),
  txRollback: (raw) => transaction(raw, "rollbackTransaction"),
};
