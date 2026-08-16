"use strict";

const { webcrypto } = require("node:crypto");

const AES_NAME = "AES-GCM";
const ASSOCIATED_DATA = new TextEncoder().encode("pi-desktop-remote-v1");
const KEY_BYTES = 32;
const IV_BYTES = 12;
const MESSAGE_ID_BYTES = 16;
const MAX_ENCRYPTED_BYTES = 8 * 1024 * 1024;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeBase64Url(value) {
  return Buffer.from(value).toString("base64url");
}

function decodeBase64Url(value) {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new TypeError("远程控制密文格式无效");
  }
  return Buffer.from(value, "base64url");
}

function randomBytes(size) {
  const value = new Uint8Array(size);
  webcrypto.getRandomValues(value);
  return value;
}

function createPairingSecret(random = randomBytes) {
  return encodeBase64Url(random(KEY_BYTES));
}

async function importPairingKey(secret) {
  const raw = decodeBase64Url(secret);
  if (raw.length !== KEY_BYTES) throw new TypeError("远程控制密钥长度无效");
  return webcrypto.subtle.importKey("raw", raw, { name: AES_NAME }, false, ["encrypt", "decrypt"]);
}

function encryptedPayload(value) {
  const bytes = encoder.encode(JSON.stringify(value));
  if (bytes.byteLength > MAX_ENCRYPTED_BYTES) throw new RangeError("远程控制消息超过大小限制");
  return bytes;
}

async function encryptPayload(key, payload, random = randomBytes) {
  const iv = random(IV_BYTES);
  const message = { id: encodeBase64Url(random(MESSAGE_ID_BYTES)), payload };
  const data = await webcrypto.subtle.encrypt(
    { name: AES_NAME, iv, additionalData: ASSOCIATED_DATA },
    key,
    encryptedPayload(message)
  );
  return { v: 1, iv: encodeBase64Url(iv), data: encodeBase64Url(data) };
}

async function decryptPayload(key, envelope) {
  if (!envelope || envelope.v !== 1) throw new TypeError("远程控制协议版本无效");
  const iv = decodeBase64Url(envelope.iv);
  const data = decodeBase64Url(envelope.data);
  if (iv.length !== IV_BYTES || data.length > MAX_ENCRYPTED_BYTES) throw new RangeError("远程控制密文大小无效");
  const plain = await webcrypto.subtle.decrypt(
    { name: AES_NAME, iv, additionalData: ASSOCIATED_DATA },
    key,
    data
  );
  const message = JSON.parse(decoder.decode(plain));
  if (!message || typeof message.id !== "string" || !message.payload || typeof message.payload !== "object") {
    throw new TypeError("远程控制消息无效");
  }
  return message;
}

module.exports = {
  createPairingSecret,
  decodeBase64Url,
  decryptPayload,
  encodeBase64Url,
  encryptPayload,
  importPairingKey,
};
