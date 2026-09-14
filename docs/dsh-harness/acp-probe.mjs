// 探针：启动 dsh --profile acp，握手 + 建会话 + 列会话，不发提示词，不调模型。
import { spawn } from "node:child_process";
const proc = spawn("/Users/mac/.npm-global/bin/dsh", ["--profile", "acp"], { cwd: "/Users/mac/PycharmProjects/pi-desktop", stdio: ["pipe", "pipe", "pipe"] });
let id = 0; const pending = new Map(); let buf = "";
const t0 = Date.now();
proc.stdout.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n")) !== -1) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let m; try { m = JSON.parse(line); } catch { console.log("RAW", line); continue; } if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); } else console.log(`[${Date.now()-t0}ms] NOTIFY`, JSON.stringify(m).slice(0, 600)); } });
proc.stderr.on("data", (c) => process.stderr.write("[stderr] " + c));
proc.on("exit", (c, s) => { console.log("exit", c, s); });
const call = (method, params) => new Promise((res, rej) => { const i = ++id; pending.set(i, res); proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: i, method, params }) + "\n"); setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error("timeout " + method)); } }, 90000); });
const show = (label, m) => console.log(`[${Date.now()-t0}ms] ${label}:`, JSON.stringify(m.result ?? m.error, null, 1).slice(0, 2500));
try {
  show("initialize", await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } }, clientInfo: { name: "pi-desktop-probe", version: "0.0.0" } }));
  const s = await call("session/new", { cwd: "/Users/mac/PycharmProjects/pi-desktop", mcpServers: [] });
  show("session/new", s);
  const sid = s.result && s.result.sessionId;
  show("session/list", await call("session/list", { cwd: "/Users/mac/PycharmProjects/pi-desktop" }));
  if (sid) show("session/close", await call("session/close", { sessionId: sid }));
} catch (e) { console.log("ERR", e.message); }
proc.stdin.end(); setTimeout(() => proc.kill(), 3000);
