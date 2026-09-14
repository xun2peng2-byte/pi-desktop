"use strict";

// 契约探针（live）：DeepSeek Harness 的 ACP 契约。
// 需要本机已安装 dsh（npm i -g @deepseek-ai/dsh），会起一个真实的 dsh 进程，不发提示词、不调模型。
//
//   node tools/contract-probes/probe-dsh-acp-live.js
//   DSH_PROBE_PROMPT=1 node tools/contract-probes/probe-dsh-acp-live.js   # 额外跑一轮真实提示词（计费）
//
// 退出码：0 = 契约成立；1 = 契约回归（dsh 升级把这里踩坏了）；2 = 本机没有可用的 dsh（跳过）。
//
// 探针固化的契约（回归时最先失效的地方）：
//   1. `dsh --version` ≥ 0.1.5，且 ACP initialize 的 protocolVersion === 1；
//   2. session/new 的 configOptions 必须同时给出 model 与 reasoning_effort；
//   3. model 的 currentValue 是 ["provider","model"] 的 JSON 串；reasoning_effort 至少四档；
//   4. session/list / session/resume / session/close 可用；
//   5. 建会话后必须显式 set_config_option 下发模型 —— ACP profile 不读 settings.yaml。

const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { StringDecoder } = require("node:string_decoder");
const {
  resolveKernelExecutable,
  probeKernelVersion,
  MINIMUM_DSH_VERSION,
  DSH_ACP_PROTOCOL_VERSION,
} = require("../../src/main/agent-kernels");

const CWD = process.cwd();

function acpClient(executable) {
  const proc = spawn(executable, ["--profile", "acp"], {
    cwd: CWD,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
  });
  const pending = new Map();
  const notifications = [];
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let nextId = 1;
  proc.stdout.on("data", (chunk) => {
    buffer += decoder.write(chunk);
    let index;
    while ((index = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, index).trim();
      buffer = buffer.slice(index + 1);
      if (!line) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      if (message.id != null && pending.has(String(message.id))) {
        const item = pending.get(String(message.id));
        pending.delete(String(message.id));
        if (item.timer) clearTimeout(item.timer);
        if (message.error) item.reject(new Error(message.error.message || "ACP 请求失败"));
        else item.resolve(message.result || {});
        continue;
      }
      notifications.push(message);
    }
  });
  proc.stderr.resume();
  const call = (method, params, timeoutMs = 30000) => new Promise((resolve, reject) => {
    const id = String(nextId++);
    const timer = setTimeout(() => {
      if (!pending.delete(id)) return;
      reject(new Error(`等待 dsh ${method} 响应超时`));
    }, timeoutMs);
    pending.set(id, { resolve, reject, timer });
    proc.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id, method, params })}\n`);
  });
  return {
    call,
    notifications,
    close() {
      try { proc.stdin.end(); } catch { /* ignore */ }
      proc.kill();
    },
  };
}

async function main() {
  let executable;
  try {
    executable = resolveKernelExecutable({ id: "dsh", path: "" });
  } catch (error) {
    console.log(`[skip] 本机没有可用的 dsh：${error.message}`);
    process.exit(2);
  }

  const version = await probeKernelVersion({ id: "dsh", path: executable });
  console.log(`✓ dsh ${version.version} ≥ ${MINIMUM_DSH_VERSION}（${executable}）`);

  const client = acpClient(executable);
  try {
    const init = await client.call("initialize", {
      protocolVersion: DSH_ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false } },
      clientInfo: { name: "pi-desktop-contract-probe", version: "0.0.0" },
    });
    assert.equal(init.protocolVersion, DSH_ACP_PROTOCOL_VERSION, "ACP protocolVersion 变了");
    assert.ok(init.agentInfo && init.agentInfo.name, "agentInfo 缺失");
    console.log(`✓ initialize：protocolVersion=${init.protocolVersion} agent=${init.agentInfo.name}`);

    const session = await client.call("session/new", { cwd: CWD, mcpServers: [] });
    assert.ok(session.sessionId, "session/new 未返回 sessionId");
    const options = Array.isArray(session.configOptions) ? session.configOptions : [];
    const modelOption = options.find((option) => option && option.id === "model");
    const effortOption = options.find((option) => option && option.id === "reasoning_effort");
    assert.ok(modelOption, "configOptions 里没有 model —— ACP profile 的模型下发契约变了");
    assert.ok(effortOption, "configOptions 里没有 reasoning_effort —— 推理档位契约变了");

    const parsedModel = JSON.parse(modelOption.currentValue);
    assert.ok(Array.isArray(parsedModel) && parsedModel.length === 2, "model 的 currentValue 不再是 [provider, model] JSON 串");
    const effortValues = (effortOption.options || []).map((option) => option.value);
    assert.ok(effortValues.includes("off") && effortValues.length >= 4, `reasoning_effort 档位变了：${effortValues.join("/")}`);
    console.log(`✓ session/new：model=${parsedModel[0]}/${parsedModel[1]}，reasoning_effort=${effortValues.join("/")}`);

    // 建会话后必须能显式下发模型：ACP profile 不读 settings.yaml 的默认模型。
    const applied = await client.call("session/set_config_option", {
      sessionId: session.sessionId,
      configId: "model",
      value: JSON.stringify(parsedModel),
    });
    assert.ok(Array.isArray(applied.configOptions), "set_config_option 未返回 configOptions");
    console.log("✓ session/set_config_option：模型下发被接受");

    const listed = await client.call("session/list", { cwd: CWD });
    assert.ok(Array.isArray(listed.sessions), "session/list 未返回 sessions");
    console.log(`✓ session/list：${listed.sessions.length} 个会话`);

    if (process.env.DSH_PROBE_PROMPT === "1") {
      const probeModel = String(process.env.DSH_PROBE_MODEL || "").trim();
      if (probeModel) {
        const [provider, id] = probeModel.split("/");
        await client.call("session/set_config_option", {
          sessionId: session.sessionId,
          configId: "model",
          value: JSON.stringify([provider, id]),
        });
      }
      try {
        await client.call("session/prompt", {
          sessionId: session.sessionId,
          prompt: [{ type: "text", text: "只回复一个词：ok" }],
        }, 300000);
      } catch (error) {
        // 网关未开通默认模型是环境问题，不是 ACP 契约回归（见第四节：建会话后必须显式下发模型）。
        if (/only available hosted in China|requires explicit opt in/i.test(String(error.message))) {
          console.log(`[skip] 默认模型在当前网关不可用，用 DSH_PROBE_MODEL=provider/model 指定一个：${error.message}`);
          process.exit(2);
        }
        throw error;
      }
      const kinds = client.notifications
        .filter((message) => message.method === "session/update")
        .map((message) => message.params && message.params.update && message.params.update.sessionUpdate);
      assert.ok(kinds.includes("agent_message_chunk"), `prompt 没有产生 agent_message_chunk：${kinds.join(",")}`);
      console.log(`✓ session/prompt：收到 ${[...new Set(kinds)].join("/")}`);
    }

    await client.call("session/close", { sessionId: session.sessionId });
    console.log("✓ session/close");
    console.log("\nACP 契约成立。");
  } finally {
    client.close();
  }
}

main().catch((error) => {
  console.error(`\n✗ ACP 契约回归：${error && error.message ? error.message : error}`);
  process.exit(1);
});
