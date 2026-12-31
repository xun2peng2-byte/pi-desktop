"use strict";

const { once } = require("node:events");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const assert = require("node:assert/strict");
const { Server, utils } = require("ssh2");
const { SshExecutor } = require("../src/main/ssh-manager");

async function smoke() {
  const password = randomUUID();
  const host = "127.0.0.1";
  const server = new Server({ hostKeys: [utils.generateKeyPairSync("ed25519").private] }, client => {
    client.on("authentication", ctx => {
      if (ctx.method === "password" && ctx.username === "test" && ctx.password === password) ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("ready", () => client.on("session", accept => {
      accept().on("exec", (open, reject, info) => {
        if (info.command !== "sh -s") return reject();
        const stream = open();
        let text = "";
        stream.on("data", chunk => { text += chunk.toString(); });
        stream.on("end", () => {
          const match = text === "printf PI_TEST\n";
          if (match) stream.write("PI_TEST");
          stream.exit(match ? 0 : 1);
          stream.end();
        });
      });
    }));
  });
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-ssh-qa-"));
  const confirmations = [];
  const executor = new SshExecutor({
    dataDir,
    prompter: { ask: async request => {
      confirmations.push(request.kind);
      return request.kind === "hostKey" && request.host === host && request.port === server.address().port;
    } },
  });
  try {
    server.listen(0, host);
    await once(server, "listening");
    const connection = { id:"local", host, port:server.address().port, username:"test", authType:"password", password };
    for (const reused of [false, true]) {
      const result = await executor.executeConnection(connection, "printf PI_TEST", { interactive:true, timeoutSeconds:5 });
      assert.equal(result.exitCode, 0);
      assert.equal(result.output, "PI_TEST");
      assert.equal(result.reused, reused);
    }
    assert.deepEqual(confirmations, ["hostKey"]);
    console.log("SSH loopback handshake, exec and channel reuse passed");
  } finally {
    await executor.closeAll();
    server.close();
    fs.rmSync(dataDir, { recursive:true, force:true });
  }
}

smoke().catch(error => { console.error(error); process.exitCode = 1; });
