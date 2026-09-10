"use strict";

const crypto = require("node:crypto");

const UPDATE_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEApQeqvrVtHHmdsMD2ZTUbs+fTRNKyiaaIhrkjVFe4z80=
-----END PUBLIC KEY-----
`;

function canonicalJson(value) {
  if (value === null || typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
  if (typeof value === "number" && Number.isFinite(value)) return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new TypeError("更新清单包含不支持的值");
  }
  const fields = Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`);
  return `{${fields.join(",")}}`;
}

function unsignedManifest(manifest) {
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) throw new TypeError("更新清单格式不正确");
  const body = { ...manifest };
  delete body.signature;
  return body;
}

function validateManifestFields(manifest) {
  if (!/^\d+\.\d+\.\d+$/.test(String(manifest.version || ""))) throw new Error("更新清单版本号无效");
  if (!manifest.platform || !manifest.arch || !manifest.url) throw new Error("更新清单缺少平台、架构或下载地址");
  if (!/^[a-f0-9]{64}$/i.test(String(manifest.sha256 || ""))) throw new Error("更新清单 SHA-256 无效");
  if (!Number.isSafeInteger(manifest.size) || manifest.size <= 0) throw new Error("更新清单包大小无效");
}

function payload(manifest) {
  const body = unsignedManifest(manifest);
  validateManifestFields(body);
  return Buffer.from(canonicalJson(body));
}

function signManifest(manifest, privateKey) {
  const body = unsignedManifest(manifest);
  const signature = crypto.sign(null, payload(body), privateKey).toString("base64");
  return { ...body, signature };
}

function verifyManifest(manifest, publicKey = UPDATE_PUBLIC_KEY) {
  const signature = Buffer.from(String(manifest && manifest.signature || ""), "base64");
  if (signature.length !== 64 || !crypto.verify(null, payload(manifest), publicKey, signature)) {
    throw new Error("更新清单签名无效");
  }
  return manifest;
}

module.exports = { UPDATE_PUBLIC_KEY, canonicalJson, signManifest, verifyManifest };
