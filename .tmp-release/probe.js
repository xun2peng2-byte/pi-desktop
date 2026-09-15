"use strict";
const { app, safeStorage } = require("electron");
const fs = require("node:fs");
fs.writeFileSync(process.env.PI_CRED_OUT + ".probe", `started pid=${process.pid} available=${(() => { try { return safeStorage.isEncryptionAvailable(); } catch (error) { return `err:${error.message}`; } })()}\n`);
app.whenReady().then(() => {
  fs.appendFileSync(process.env.PI_CRED_OUT + ".probe", `ready available=${safeStorage.isEncryptionAvailable()}\n`);
  app.exit(0);
});
