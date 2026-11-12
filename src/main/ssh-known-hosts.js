"use strict";

// ---------------------------------------------------------------------------
// known_hosts 校验（OpenSSH 格式）。
//
// 设计参考 rssh（https://github.com/rssh-org/rssh，MIT）的 core/src/ssh/known_hosts.rs
// 与 client.rs::check_server_key：未知主机需用户确认指纹、密钥变更默认拒绝并给一次
// 替换机会。与 rssh 不同的是：用户的 ~/.ssh/known_hosts 只读不写，新确认的指纹写入
// 应用自己的文件，避免改动用户 OpenSSH 的信任链。
//
// 支持：明文/哈希（|1|salt|hash）主机名、[host]:port、逗号分隔、* ? 通配、! 否定、
// @revoked；@cert-authority 行忽略（不支持证书主机密钥）。
// ---------------------------------------------------------------------------

const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");

const DEFAULT_SSH_PORT = 22;

function hostToken(host, port) {
  const name = String(host || "").trim().toLowerCase();
  return Number(port) && Number(port) !== DEFAULT_SSH_PORT ? `[${name}]:${Number(port)}` : name;
}

function globMatch(pattern, value) {
  const escaped = String(pattern).toLowerCase().replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(value);
}

function hashedMatch(entry, token) {
  const parts = entry.split("|");
  if (parts.length !== 4 || parts[1] !== "1") return false;
  try {
    const salt = Buffer.from(parts[2], "base64");
    const expected = Buffer.from(parts[3], "base64");
    const actual = crypto.createHmac("sha1", salt).update(token).digest();
    return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

/** 主机字段（逗号分隔的模式列表）是否匹配 host:port。否定模式命中即不匹配。 */
function hostsFieldMatches(field, host, port) {
  const token = hostToken(host, port);
  let matched = false;
  for (const raw of String(field || "").split(",")) {
    if (!raw) continue;
    if (raw.startsWith("|")) {
      if (hashedMatch(raw, token)) matched = true;
      continue;
    }
    const negated = raw.startsWith("!");
    const pattern = negated ? raw.slice(1) : raw;
    if (!pattern || !globMatch(pattern, token)) continue;
    if (negated) return false;
    matched = true;
  }
  return matched;
}

function parseLine(line) {
  const text = String(line || "").trim();
  if (!text || text.startsWith("#")) return null;
  const fields = text.split(/\s+/);
  let marker = null;
  if (fields[0].startsWith("@")) marker = fields.shift().toLowerCase();
  if (fields.length < 3) return null;
  const [hosts, keyType, keyData] = fields;
  if (!/^[A-Za-z0-9+/=]+$/.test(keyData)) return null;
  return { marker, hosts, keyType, keyData };
}

function parseKnownHosts(content) {
  const entries = [];
  for (const line of String(content || "").split(/\r?\n/)) {
    const entry = parseLine(line);
    if (entry) entries.push(entry);
  }
  return entries;
}

/** SSH 公钥 blob 开头是 string(keyType)；用它得到 ssh-ed25519 / ecdsa-sha2-nistp256 等。 */
function keyTypeFromBlob(blob) {
  const buffer = Buffer.isBuffer(blob) ? blob : Buffer.from(blob || []);
  if (buffer.length < 4) return "";
  const length = buffer.readUInt32BE(0);
  if (length <= 0 || length > 64 || buffer.length < 4 + length) return "";
  return buffer.subarray(4, 4 + length).toString("latin1");
}

/** 与 `ssh-keygen -lf` 一致：SHA256:<base64 去掉 = 填充>。 */
function fingerprint(blob) {
  const buffer = Buffer.isBuffer(blob) ? blob : Buffer.from(blob || []);
  return `SHA256:${crypto.createHash("sha256").update(buffer).digest("base64").replace(/=+$/, "")}`;
}

/**
 * 判定 host:port 的服务器公钥：
 *   trusted  —— 某个来源里有完全一致的密钥；
 *   revoked  —— 被 @revoked 标记；
 *   changed  —— 有同类型的记录但密钥不同（中间人或重装系统）；
 *   unknown  —— 没有记录，或只有其他类型的记录。
 */
function checkHostKey(sources, host, port, blob) {
  const keyType = keyTypeFromBlob(blob);
  const keyData = Buffer.from(blob).toString("base64");
  const result = { status: "unknown", keyType, fingerprint: fingerprint(blob), knownTypes: [], changedIn: [] };
  for (const source of sources) {
    for (const entry of source.entries) {
      if (entry.marker === "@cert-authority") continue;
      if (!hostsFieldMatches(entry.hosts, host, port)) continue;
      if (entry.marker === "@revoked") {
        if (entry.keyData === keyData) return { ...result, status: "revoked" };
        continue;
      }
      if (entry.marker) continue;
      if (entry.keyType === keyType && entry.keyData === keyData) return { ...result, status: "trusted", source: source.file };
      if (!result.knownTypes.includes(entry.keyType)) result.knownTypes.push(entry.keyType);
      if (entry.keyType === keyType && !result.changedIn.includes(source.file)) result.changedIn.push(source.file);
    }
  }
  if (result.changedIn.length) result.status = "changed";
  return result;
}

class KnownHostsStore {
  /**
   * @param {{ file: string, readOnlyFiles?: string[] }} options
   *   file —— 应用自己的 known_hosts（可写）；readOnlyFiles —— 只读参考来源（如 ~/.ssh/known_hosts）。
   */
  constructor(options) {
    this.file = options.file;
    this.readOnlyFiles = (options.readOnlyFiles || []).filter(Boolean);
  }

  sources() {
    const files = [this.file, ...this.readOnlyFiles.filter((file) => path.resolve(file) !== path.resolve(this.file))];
    const sources = [];
    for (const file of files) {
      let content = "";
      try { content = fs.readFileSync(file, "utf8"); } catch { continue; }
      sources.push({ file, entries: parseKnownHosts(content) });
    }
    return sources;
  }

  check(host, port, blob) {
    return checkHostKey(this.sources(), host, port, blob);
  }

  /** 接受新指纹：写入应用文件；replace=true 时先移除该主机同类型的旧记录。 */
  accept(host, port, blob, options = {}) {
    const keyType = keyTypeFromBlob(blob);
    if (!keyType) throw new Error("无法识别服务器公钥类型");
    const line = `${hostToken(host, port)} ${keyType} ${Buffer.from(blob).toString("base64")}`;
    let lines = [];
    try { lines = fs.readFileSync(this.file, "utf8").split(/\r?\n/); } catch { /* 首次写入 */ }
    if (options.replace) {
      lines = lines.filter((raw) => {
        const entry = parseLine(raw);
        return !(entry && !entry.marker && entry.keyType === keyType && hostsFieldMatches(entry.hosts, host, port));
      });
    }
    lines = lines.filter((raw) => raw.trim());
    lines.push(line);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
    fs.writeFileSync(temp, `${lines.join("\n")}\n`, { encoding: "utf8", mode: 0o600 });
    try {
      fs.renameSync(temp, this.file);
    } catch (error) {
      fs.rmSync(temp, { force: true });
      throw error;
    }
    return line;
  }
}

module.exports = {
  KnownHostsStore,
  checkHostKey,
  fingerprint,
  hostToken,
  hostsFieldMatches,
  keyTypeFromBlob,
  parseKnownHosts,
};
