"use strict";

// Web Push 加密必须能被浏览器真正解开：这里用浏览器一侧的密钥自己解一遍，
// 而不是只断言「发出去了」。RFC 8291 的派生一旦写错，推送服务会静默丢弃。
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const test = require("node:test");
const { encryptPushBody, vapidJwt } = require("../deploy/pi-desktop-site/remote-relay/server");

const NUL = "\u0000";

function base64Url(value) {
  return Buffer.from(value).toString("base64").replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function subscriber() {
  const ua = crypto.createECDH("prime256v1");
  ua.generateKeys();
  return {
    ua,
    p256dh: base64Url(ua.getPublicKey()),
    auth: base64Url(crypto.randomBytes(16)),
  };
}

/** 浏览器 / Service Worker 一侧的解密，完全按 RFC 8291 走。 */
function decryptAsBrowser(payload, ua, authB64) {
  const salt = payload.subarray(0, 16);
  const recordSize = payload.readUInt32BE(16);
  const keyLength = payload.readUInt8(20);
  const serverKey = payload.subarray(21, 21 + keyLength);
  const body = payload.subarray(21 + keyLength);
  const shared = ua.computeSecret(serverKey);
  const authSecret = Buffer.from(String(authB64).replace(/-/g, "+").replace(/_/g, "/"), "base64");
  const keyInfo = Buffer.concat([Buffer.from(`WebPush: info${NUL}`, "utf8"), ua.getPublicKey(), serverKey]);
  const ikm = Buffer.from(crypto.hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from(`Content-Encoding: aes128gcm${NUL}`, "utf8"), 16));
  const nonce = Buffer.from(crypto.hkdfSync("sha256", ikm, salt, Buffer.from(`Content-Encoding: nonce${NUL}`, "utf8"), 12));
  const tag = body.subarray(body.length - 16);
  const decipher = crypto.createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(body.subarray(0, body.length - 16)), decipher.final()]);
  assert.equal(plain.at(-1), 0x02, "aes128gcm 记录必须以 0x02 分隔符结尾");
  return { text: plain.subarray(0, plain.length - 1).toString("utf8"), recordSize, keyLength };
}

test("推送密文可被浏览器按 RFC 8291 解开", () => {
  const target = subscriber();
  const message = JSON.stringify({ title: "PI Desktop", body: "需要你的确认，打开查看" });
  const { payload } = encryptPushBody(target.p256dh, target.auth, message);
  const decoded = decryptAsBrowser(payload, target.ua, target.auth);
  assert.equal(decoded.text, message);
  assert.equal(decoded.keyLength, 65);
  assert.equal(decoded.recordSize, 4096);
});

test("每次推送使用不同 salt 与临时密钥", () => {
  const target = subscriber();
  const first = encryptPushBody(target.p256dh, target.auth, "one").payload;
  const second = encryptPushBody(target.p256dh, target.auth, "one").payload;
  assert.notDeepEqual(first.subarray(0, 16), second.subarray(0, 16));
  assert.notDeepEqual(first.subarray(21, 86), second.subarray(21, 86));
});

test("VAPID JWT 按端点 origin 签名且可用公钥验签", () => {
  const keys = crypto.generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const raw = keys.publicKey.export({ type: "spki", format: "der" }).subarray(-65);
  const jwk = keys.privateKey.export({ format: "jwk" });
  const vapid = {
    publicRaw: raw,
    privateRaw: Buffer.from(jwk.d, "base64url"),
    contact: "mailto:owner@example.com",
  };
  const jwt = vapidJwt("https://fcm.googleapis.com/fcm/send/abc?x=1", vapid, Date.now());
  const [header, body, signature] = jwt.split(".");
  assert.deepEqual(JSON.parse(Buffer.from(header, "base64url").toString("utf8")), { typ: "JWT", alg: "ES256" });
  const claims = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
  assert.equal(claims.aud, "https://fcm.googleapis.com");
  assert.equal(claims.sub, "mailto:owner@example.com");
  assert.ok(claims.exp > Math.floor(Date.now() / 1000));
  assert.equal(
    crypto.verify("sha256", Buffer.from(`${header}.${body}`), keys.publicKey, Buffer.from(signature, "base64url")),
    true
  );
});
