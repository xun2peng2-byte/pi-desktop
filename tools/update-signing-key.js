"use strict";

const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { UPDATE_PUBLIC_KEY } = require("../src/main/update-signature");

const DEFAULT_KEY_FILE = path.join(os.homedir(), ".pi-desktop", "update-signing-private.pem");

function loadUpdateSigningKey(options = {}) {
  const file = options.file || process.env.PI_UPDATE_SIGNING_KEY || DEFAULT_KEY_FILE;
  if (!fs.existsSync(file)) {
    throw new Error(`更新签名私钥不存在：${file}（可用 PI_UPDATE_SIGNING_KEY 指定）`);
  }
  const privateKey = fs.readFileSync(file, "utf8");
  const actual = crypto.createPublicKey(privateKey).export({ format: "der", type: "spki" });
  const configuredPublicKey = options.publicKey || UPDATE_PUBLIC_KEY;
  const publicKey = configuredPublicKey.type === "public"
    ? configuredPublicKey
    : crypto.createPublicKey(configuredPublicKey);
  const expected = publicKey.export({ format: "der", type: "spki" });
  if (actual.length !== expected.length || !crypto.timingSafeEqual(actual, expected)) {
    throw new Error(`更新签名私钥与客户端内置公钥不匹配：${file}`);
  }
  return privateKey;
}

module.exports = { DEFAULT_KEY_FILE, loadUpdateSigningKey };
