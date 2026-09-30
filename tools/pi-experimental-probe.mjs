// 独立源码/服务握手 PoC；不修改生产 RPC、会话、配置或凭据。
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const options = Object.fromEntries(process.argv.slice(2).filter((arg) => arg.startsWith("--")).map((arg) => {
  const split = arg.indexOf("="); return [arg.slice(2, split), arg.slice(split + 1)];
}));
const source = options.source && path.resolve(options.source);
const entry = source && path.join(source, "packages/client/dist/index.js");
const report = { productionBackend: "rpc", experimental: true, connected: false };
if (!entry || !fs.existsSync(entry)) {
  console.log(JSON.stringify({ ...report, skipped: true, reason: "需要单独构建的 Pi 源码目录 --source=...；npm source-only 子路径不作为生产依赖" }, null, 2));
  process.exitCode = 2;
} else if (!options.socket || !options["server-id"]) {
  const module = await import(pathToFileURL(entry));
  console.log(JSON.stringify({ ...report, sourceReady: typeof module.Client === "function", reason: "源码 API 可用；提供 --socket=... --server-id=... 才进行显式本地握手" }, null, 2));
} else {
  if (process.platform === "win32") throw new Error("实验 Unix 传输请在 WSL/macOS/Linux 中验证，不回退到未认证 TCP");
  if (!/^[a-f0-9-]{36}$/i.test(options["server-id"]) || !path.isAbsolute(options.socket)) throw new Error("需要准确 serverId 和绝对 Unix socket 路径");
  const stat = fs.statSync(options.socket);
  if (!stat.isSocket() || (stat.mode & 0o077)) throw new Error("仅连接当前用户私有 Unix socket；实验传输没有自动认证策略");
  const { Client } = await import(pathToFileURL(entry));
  const { createUnixTransportFactory } = await import(pathToFileURL(path.join(source, "packages/client/dist/unix.js")));
  const client = await Client.connect({ serverId: options["server-id"], transportFactory: createUnixTransportFactory({ path: options.socket }) });
  try { console.log(JSON.stringify({ ...report, connected: true, serverId: client.hello.serverId }, null, 2)); }
  finally { client.dispose(); }
}
