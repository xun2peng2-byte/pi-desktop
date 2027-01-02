"use strict";

const crypto = require("node:crypto");
const zlib = require("node:zlib");

const AES_NAME = "AES-GCM";
const CIPHER_ALGO = "aes-256-gcm";
const ASSOCIATED_DATA_V1 = Buffer.from("pi-desktop-remote-v1");
const ASSOCIATED_DATA_V2 = Buffer.from("pi-desktop-remote-v2");
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const MESSAGE_ID_BYTES = 16;
const MAX_ENCRYPTED_BYTES = 8 * 1024 * 1024;
const COMPRESS_MIN_BYTES = 1024;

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
  return crypto.randomBytes(size);
}

function createPairingSecret(random = randomBytes) {
  return encodeBase64Url(random(KEY_BYTES));
}

function isRawKey(key) {
  return Buffer.isBuffer(key) && key.length === KEY_BYTES;
}

async function importPairingKey(secret) {
  const raw = decodeBase64Url(secret);
  if (raw.length !== KEY_BYTES) throw new TypeError("远程控制密钥长度无效");
  return Buffer.from(raw);
}

function serializePlainMessage(value) {
  const bytes = Buffer.from(JSON.stringify(value), "utf8");
  if (bytes.byteLength > MAX_ENCRYPTED_BYTES) throw new RangeError("远程控制消息超过大小限制");
  return bytes;
}

async function aesGcmEncrypt(key, iv, aad, plain) {
  if (isRawKey(key)) {
    const cipher = crypto.createCipheriv(CIPHER_ALGO, key, iv);
    cipher.setAAD(aad);
    return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  }
  const data = await crypto.webcrypto.subtle.encrypt(
    { name: AES_NAME, iv, additionalData: aad },
    key,
    plain
  );
  return Buffer.from(data);
}

async function aesGcmDecrypt(key, iv, aad, data) {
  if (data.length < TAG_BYTES) throw new RangeError("远程控制密文大小无效");
  if (isRawKey(key)) {
    const body = data.subarray(0, data.length - TAG_BYTES);
    const tag = data.subarray(data.length - TAG_BYTES);
    const decipher = crypto.createDecipheriv(CIPHER_ALGO, key, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  }
  const plain = await crypto.webcrypto.subtle.decrypt(
    { name: AES_NAME, iv, additionalData: aad },
    key,
    data
  );
  return Buffer.from(plain);
}

async function encryptPayloadWithSize(key, payload, random = randomBytes, options = null) {
  const iv = Buffer.from(random(IV_BYTES));
  const id = encodeBase64Url(random(MESSAGE_ID_BYTES));
  const rawPlain = serializePlainMessage({ id, payload });
  let version = 1;
  let aad = ASSOCIATED_DATA_V1;
  let toEncrypt = rawPlain;
  if (options && options.compress === true && rawPlain.byteLength > COMPRESS_MIN_BYTES) {
    const deflated = zlib.deflateRawSync(rawPlain, { level: zlib.constants.Z_BEST_SPEED });
    if (deflated.byteLength < rawPlain.byteLength) {
      version = 2;
      aad = ASSOCIATED_DATA_V2;
      toEncrypt = deflated;
    }
  }
  const encrypted = await aesGcmEncrypt(key, iv, aad, toEncrypt);
  const envelope = version === 2
    ? { v: 2, z: 1, iv: encodeBase64Url(iv), data: encodeBase64Url(encrypted) }
    : { v: 1, iv: encodeBase64Url(iv), data: encodeBase64Url(encrypted) };
  return { envelope, plainBytes: rawPlain.byteLength };
}

async function encryptPayload(key, payload, random = randomBytes, options = null) {
  const { envelope } = await encryptPayloadWithSize(key, payload, random, options);
  return envelope;
}

async function decryptPayload(key, envelope) {
  if (!envelope || (envelope.v !== 1 && envelope.v !== 2)) throw new TypeError("远程控制协议版本无效");
  const iv = decodeBase64Url(envelope.iv);
  const data = decodeBase64Url(envelope.data);
  if (iv.length !== IV_BYTES || data.length > MAX_ENCRYPTED_BYTES) throw new RangeError("远程控制密文大小无效");
  const aad = envelope.v === 2 ? ASSOCIATED_DATA_V2 : ASSOCIATED_DATA_V1;
  let plain = await aesGcmDecrypt(key, iv, aad, data);
  if (envelope.v === 2) {
    if (envelope.z !== 1) throw new TypeError("远程控制压缩格式无效");
    plain = zlib.inflateRawSync(plain, { maxOutputLength: MAX_ENCRYPTED_BYTES });
  }
  const message = JSON.parse(plain.toString("utf8"));
  if (!message || typeof message.id !== "string" || !message.payload || typeof message.payload !== "object") {
    throw new TypeError("远程控制消息无效");
  }
  return message;
}

module.exports = {
  COMPRESS_MIN_BYTES,
  createPairingSecret,
  decodeBase64Url,
  decryptPayload,
  encodeBase64Url,
  encryptPayload,
  encryptPayloadWithSize,
  importPairingKey,
};
