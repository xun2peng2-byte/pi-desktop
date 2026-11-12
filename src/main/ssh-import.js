"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const PRIVATE_KEY_PATTERN = /-----BEGIN (?:(?:OPENSSH|RSA|DSA|EC|ENCRYPTED) )?PRIVATE KEY-----/;
const DEFAULT_IDENTITY_NAMES = ["id_ed25519", "id_ecdsa", "id_ecdsa_sk", "id_rsa", "id_dsa"];
const MAX_KEY_BYTES = 4 * 1024 * 1024;

function stableId(type, value) {
  return crypto.createHash("sha256").update(`${type}\0${value}`).digest("hex").slice(0, 20);
}

function defaultSshDirectory(options = {}) {
  const home = options.home || os.homedir();
  return path.join(home, ".ssh");
}

function parseWords(value) {
  const words = [];
  let word = "";
  let quote = "";
  let escaped = false;
  let started = false;
  const input = String(value || "");
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (escaped) {
      word += character;
      escaped = false;
      started = true;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      const next = input[index + 1];
      if (next && (/\s/.test(next) || ["\\", "\"", "'", "#"].includes(next))) {
        escaped = true;
        started = true;
        continue;
      }
      word += character;
      started = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = "";
      else word += character;
      started = true;
      continue;
    }
    if (character === "\"" || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (character === "#") break;
    if (/\s/.test(character)) {
      if (started) {
        words.push(word);
        word = "";
        started = false;
      }
      continue;
    }
    word += character;
    started = true;
  }
  if (escaped) word += "\\";
  if (started) words.push(word);
  return words;
}

function parseDirective(line) {
  const match = /^\s*([A-Za-z][\w-]*)\s*(?:=\s*|\s+)(.*?)\s*$/.exec(String(line || ""));
  if (!match) return null;
  const values = parseWords(match[2]);
  return values.length ? { key: match[1].toLocaleLowerCase(), values } : null;
}

function parseOpenSshConfig(content) {
  const sections = [{ patterns: ["*"], directives: [] }];
  const aliases = new Set();
  let section = sections[0];
  for (const line of String(content || "").split(/\r?\n/)) {
    const directive = parseDirective(line);
    if (!directive) continue;
    if (directive.key === "host") {
      section = { patterns: directive.values, directives: [] };
      sections.push(section);
      for (const alias of directive.values) {
        if (alias && !alias.startsWith("!") && !/[?*]/.test(alias)) aliases.add(alias);
      }
      continue;
    }
    if (directive.key === "match") {
      section = { patterns: [], directives: [] };
      sections.push(section);
      continue;
    }
    section.directives.push(directive);
  }
  return { aliases: [...aliases], sections };
}

function globPattern(pattern) {
  const escaped = String(pattern || "").replace(/[.+^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
}

function sectionMatches(patterns, alias) {
  let positive = false;
  for (const rawPattern of patterns || []) {
    const negated = rawPattern.startsWith("!");
    const pattern = negated ? rawPattern.slice(1) : rawPattern;
    if (!pattern || !globPattern(pattern).test(alias)) continue;
    if (negated) return false;
    positive = true;
  }
  return positive;
}

function resolveAlias(parsed, alias) {
  const resolved = {};
  const identities = [];
  for (const section of parsed.sections) {
    if (!sectionMatches(section.patterns, alias)) continue;
    for (const directive of section.directives) {
      const value = directive.values.join(" ");
      if (directive.key === "identityfile") {
        if (!identities.includes(value)) identities.push(value);
      } else if (["hostname", "user", "port", "proxyjump"].includes(directive.key) && resolved[directive.key] === undefined) {
        resolved[directive.key] = value;
      }
    }
  }
  return { ...resolved, identities };
}

function privateKeyFile(file) {
  let stat;
  try { stat = fs.statSync(file); } catch { return false; }
  if (!stat.isFile() || stat.size < 32 || stat.size > MAX_KEY_BYTES) return false;
  try {
    const descriptor = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(Math.min(stat.size, 8192));
      const bytes = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
      return PRIVATE_KEY_PATTERN.test(buffer.subarray(0, bytes).toString("utf8"));
    } finally {
      fs.closeSync(descriptor);
    }
  } catch {
    return false;
  }
}

function scanPrivateKeys(directory) {
  let entries;
  try { entries = fs.readdirSync(directory, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((entry) => entry.isFile() && !entry.name.toLocaleLowerCase().endsWith(".pub"))
    .map((entry) => path.join(directory, entry.name))
    .filter(privateKeyFile)
    .map((file) => ({ id: stableId("key", file), name: path.basename(file), path: file }))
    .sort((left, right) => {
      const leftIndex = DEFAULT_IDENTITY_NAMES.indexOf(left.name.toLocaleLowerCase());
      const rightIndex = DEFAULT_IDENTITY_NAMES.indexOf(right.name.toLocaleLowerCase());
      if (leftIndex >= 0 || rightIndex >= 0) return (leftIndex < 0 ? 999 : leftIndex) - (rightIndex < 0 ? 999 : rightIndex);
      return left.name.localeCompare(right.name);
    });
}

function expandIdentityFile(value, context) {
  let expanded = String(value || "")
    .replace(/^~(?=$|[\\/])/, context.home)
    .replace(/%d/g, context.home)
    .replace(/%h/g, context.host)
    .replace(/%r/g, context.username)
    .replace(/%p/g, String(context.port))
    .replace(/%u/g, context.localUsername);
  if (!path.isAbsolute(expanded)) expanded = path.resolve(context.directory, expanded);
  return path.normalize(expanded);
}

function discoverSshDirectory(directory, options = {}) {
  const home = options.home || os.homedir();
  const localUsername = options.username || (() => {
    try { return os.userInfo().username; } catch { return process.env.USERNAME || process.env.USER || ""; }
  })();
  const resolvedDirectory = path.resolve(directory || defaultSshDirectory({ home }));
  let exists = false;
  try { exists = fs.statSync(resolvedDirectory).isDirectory(); } catch { /* missing or inaccessible */ }
  if (!exists) {
    return { directory: resolvedDirectory, exists: false, configPath: null, connections: [], keys: [] };
  }

  const keys = scanPrivateKeys(resolvedDirectory);
  const configPath = path.join(resolvedDirectory, "config");
  let parsed = null;
  try { parsed = parseOpenSshConfig(fs.readFileSync(configPath, "utf8")); } catch { /* config is optional */ }
  const connections = [];
  if (parsed) {
    for (const alias of parsed.aliases) {
      const resolved = resolveAlias(parsed, alias);
      const port = Number(resolved.port) || 22;
      if (!Number.isInteger(port) || port < 1 || port > 65535) continue;
      const host = resolved.hostname || alias;
      const username = resolved.user || localUsername;
      if (!host || !username || /\s/.test(host) || /\s/.test(username)) continue;
      const identityPaths = resolved.identities.map((identity) => expandIdentityFile(identity, {
        directory: resolvedDirectory,
        home,
        host,
        username,
        port,
        localUsername,
      }));
      let keyPath = identityPaths.find(privateKeyFile) || "";
      if (!keyPath && !identityPaths.length && keys.length) keyPath = keys[0].path;
      const fingerprint = `${configPath}\0${alias}\0${host}\0${port}\0${username}\0${keyPath}`;
      connections.push({
        id: stableId("connection", fingerprint),
        name: alias,
        host,
        port,
        username,
        authType: "key",
        keyPath,
        keyName: keyPath ? path.basename(keyPath) : "SSH Agent",
        // 只保留单跳且不是 none 的 ProxyJump；导入时按别名落成 jumpHostId。
        proxyJump: resolved.proxyjump && !/^none$/i.test(resolved.proxyjump) && !/[,\s]/.test(resolved.proxyjump) ? resolved.proxyjump : "",
        source: configPath,
      });
    }
  }
  return { directory: resolvedDirectory, exists: true, configPath: parsed ? configPath : null, connections, keys };
}

module.exports = {
  defaultSshDirectory,
  discoverSshDirectory,
  parseOpenSshConfig,
  privateKeyFile,
  resolveAlias,
  scanPrivateKeys,
};
