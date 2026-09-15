"use strict";
// 临时脚本：仅在发布时用于解开本机 Pi Desktop 保存的 SSH 私钥口令（Electron safeStorage / DPAPI）。
const { app, safeStorage } = require("electron");
const fs = require("node:fs");
const path = require("node:path");

const output = process.env.PI_CRED_OUT || process.argv[2];
if (!output) {
  process.stderr.write("usage: decrypt-credential.js <output-json>\n");
  process.exit(2);
}

app.whenReady().then(() => {
  try {
    const file = path.join(process.env.APPDATA || "", "pi-desktop", "ssh", "connections.json");
    const data = JSON.parse(fs.readFileSync(file, "utf8"));
    const record = (data.connections || []).find((item) => item && item.host === "175.16.7.116");
    if (!record) throw new Error("no stored connection for 175.16.7.116");
    const payload = {};
    if (record.passphraseEncrypted) {
      payload.passphrase = safeStorage.decryptString(Buffer.from(record.passphraseEncrypted, "base64"));
    }
    if (record.passwordEncrypted) {
      payload.password = safeStorage.decryptString(Buffer.from(record.passwordEncrypted, "base64"));
    }
    if (!payload.passphrase && !payload.password) throw new Error("stored connection has no credential");
    fs.writeFileSync(output, JSON.stringify(payload), { mode: 0o600 });
    app.exit(0);
  } catch (error) {
    fs.writeFileSync(`${output}.error`, String((error && error.message) || error));
    app.exit(1);
  }
});
