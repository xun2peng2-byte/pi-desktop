// 探针 2：发一条极短提示词，观察 session/update 与 request_permission 的真实形状。
import { spawn } from "node:child_process";
const cwd = "/Users/mac/PycharmProjects/pi-desktop";
const proc = spawn("/Users/mac/.npm-global/bin/dsh", ["--profile", "acp"], { cwd, stdio: ["pipe", "pipe", "pipe"] });
let id = 0; const pending = new Map(); let buf = ""; const t0 = Date.now();
const send = (m) => proc.stdin.write(JSON.stringify(m) + "\n");
proc.stdout.on("data", (c) => { buf += c; let i; while ((i = buf.indexOf("\n")) !== -1) { const line = buf.slice(0, i); buf = buf.slice(i + 1); if (!line.trim()) continue; let m; try { m = JSON.parse(line); } catch { console.log("RAW", line); continue; }
  if (m.id != null && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
  if (m.id != null && m.method) { console.log(`[${Date.now()-t0}ms] SERVER-REQ`, JSON.stringify(m).slice(0, 1200));
    if (m.method === "session/request_permission") { const opt = (m.params.options || []).find(o => /allow/.test(o.kind)) || m.params.options[0]; send({ jsonrpc: "2.0", id: m.id, result: { outcome: { outcome: "selected", optionId: opt.optionId } } }); }
    return; }
  const u = m.params && m.params.update; console.log(`[${Date.now()-t0}ms] ${m.method}${u ? " " + u.sessionUpdate : ""}`, JSON.stringify(u || m.params).slice(0, 500)); } });
proc.stderr.on("data", (c) => process.stderr.write("[stderr] " + c));
proc.on("exit", (c, s) => console.log("exit", c, s));
const call = (method, params, ms = 120000) => new Promise((res, rej) => { const i = ++id; pending.set(i, res); send({ jsonrpc: "2.0", id: i, method, params }); setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error("timeout " + method)); } }, ms); });
try {
  await call("initialize", { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } }, clientInfo: { name: "pi-desktop-probe", version: "0.0.0" } });
  const s = await call("session/new", { cwd, mcpServers: [] }); const sid = s.result.sessionId; console.log("session", sid);
  await call("session/set_config_option", { sessionId: sid, configId: "model", value: JSON.stringify(["deepseek-official","deepseek-flash"]) }); console.log("set_config", JSON.stringify((await call("session/set_config_option", { sessionId: sid, configId: "reasoning_effort", value: "off" })).result.configOptions.map(o => [o.id, o.currentValue])));
  const r = await call("session/prompt", { sessionId: sid, prompt: [{ type: "text", text: "只做一件事：运行 `ls package.json` 并把输出原样告诉我，不要做别的。" }] });
  console.log(`[${Date.now()-t0}ms] prompt result`, JSON.stringify(r.result || r.error));
  await call("session/close", { sessionId: sid });
} catch (e) { console.log("ERR", e.message); }
proc.stdin.end(); setTimeout(() => proc.kill(), 3000);
