"use strict";

const { test } = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const path = require("node:path");
const os = require("node:os");
const fs = require("node:fs");
const { PassThrough } = require("node:stream");
const { createKernelRouter, CODEX, CHATGPT, GOOGLE, ULTRA, providerBackend } = require("../src/main/chat-kernels");
const { createCodexKernel, codexModel, accountKey } = require("../src/main/codex-kernel");
const { CodexHost } = require("../src/main/codex-host");
const { CodexAdapter } = require("../src/main/codex-adapter");
const { CodexServer, codexEnvironment, resolveCodexBinary } = require("../src/main/codex-server");
const { CodexRemote } = require("../src/main/codex-remote");
const { CodexRequests } = require("../src/main/codex-requests");
const { CodexSession } = require("../src/main/codex-session");
const { promptInput, turnUsage } = require("../src/main/codex-turn");
const { readSessionHeader, readSessionCwd } = require("../src/main/sessions");
const { SessionHistoryStore } = require("../src/main/session-history");
const { AppConfigStore } = require("../src/main/app-config-store");
const { createAntigravityAcpService, runAcpProbe } = require("../src/main/antigravity-acp-service");
const { createChannelManager } = require("../src/main/channel-manager");
const { AsyncRevisionCache } = require("../src/main/async-revision-cache");
const { isChannelBusy, isChannelIdle } = require("../src/main/channel-state");
const { UsageStore } = require("../src/main/usage");
const { ResourceReloader } = require("../src/main/resource-reloader");

const modelId = "gpt-6.3-astra";
const gemini = "gemini-4-neon";
const gpt = { model: modelId, displayName: "GPT-6.3 Astra", defaultReasoningEffort: "medium",
  supportedReasoningEfforts: ["low", "medium", "high", "ultra", "persistent"].map(reasoningEffort => ({ reasoningEffort })),
  inputModalities: ["text", "image"], serviceTiers: [{ id: "priority" }], isDefault: true };
const native = codexModel(gpt);
const account = { type: "chatgpt", email: "test@example.invalid", workspaceName: "example" };
const status = { installed: true, connected: true, sameAccount: true, models: [native] };
const google = { provider: GOOGLE, id: gemini, name: "Neon" };
const piModels = [
  { provider: CHATGPT, id: modelId }, { provider: ULTRA, id: gemini }, { provider: "openai", id: modelId },
];
const tokenUsage = { total: { inputTokens: 40, cachedInputTokens: 12, totalTokens: 49, outputTokens: 9 },
  last: { inputTokens: 40, cachedInputTokens: 12, totalTokens: 49, outputTokens: 9 }, modelContextWindow: 100000 };
function workspace(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-native-qa-"));
  t.after(() => fs.rmSync(cwd, { force: true, recursive: true, maxRetries: 5 }));
  return cwd;
}

class Server extends EventEmitter {
  constructor() {
    super();
    this.log = [];
    this.responses = [];
    this.agentVersion = "test";
    this.account = { ...account };
    this.remote = "disabled";
    this.seq = 0;
  }
  async start() { return this; }
  stop() { this.stopped = true; }
  write(payload) { this.responses.push(payload); }
  unsupported(id) { this.responses.push({ id, unsupported: true }); }
  event(method, extra) { this.emit("notification", method, { threadId: this.thread, turnId: this.turn, ...extra }); }
  async request(method, params = {}) {
    this.log.push({ method, params });
    switch (method) {
      case "account/read": return { account: this.account };
      case "model/list": return params.cursor ? { data: [gpt] } : { data: [{ hidden: true, id: "hidden" }], nextCursor: "next" };
      case "thread/start": case "thread/resume":
        this.thread = params.threadId || "thread-" + (++this.seq);
        return { thread: { id: this.thread }, modelProvider: "openai" };
      case "thread/turns/list": return { data: [{ id: this.turn || "turn-1" }] };
      case "turn/start":
        this.turn = "turn-" + this.seq;
        this.event("turn/started", { turn: { id: this.turn } });
        this.event("item/started", { item: { id: "u", type: "userMessage", clientId: params.clientUserMessageId, content: params.input } });
        return { turn: { id: this.turn } };
      case "turn/interrupt":
        this.event("turn/completed", { turn: { id: this.turn, status: "interrupted" } });
        return {};
      case "turn/steer":
        this.event("item/started", { item: { id: "u2", type: "userMessage", clientId: params.clientUserMessageId, content: params.input } });
        return {};
      case "remoteControl/enable": this.remote = "connected"; break;
      case "remoteControl/disable": this.remote = "disabled"; break;
      case "remoteControl/status/read": break;
      case "remoteControl/client/list": return { data: [{ clientId: "known", displayName: "Test device", lastSeenAt: 1700012000 }] };
      case "remoteControl/client/revoke": return {};
      case "remoteControl/pairing/start": return { manualPairingCode: "TEST-ONLY", pairingCode: "opaque", expiresAt: 1700000100 };
      case "remoteControl/pairing/status": return { claimed: this.claimed === true };
      default: return {};
    }
    return { status: this.remote, serverName: "local", installationId: "private", environmentId: "environment" };
  }
}

function fixture(t, overrides = {}) {
  const root = workspace(t);
  const server = new Server();
  const kernel = {
    ...createCodexKernel({ configStore: new AppConfigStore(path.join(root, "config.json"), root) }),
    snapshot: () => status, status: async () => status, serverFor: () => server,
    accountKey: () => accountKey(account), verify: async () => ({ linked: true, fast: true }), ...overrides,
  };
  const adapter = new CodexAdapter({ sessionsRoot: root, codexKernel: kernel });
  const events = [];
  adapter.on("event", entry => events.push(entry));
  adapter.start({ cwd: root, initialModelId: modelId, initialThinkingLevel: "high" });
  t.after(() => adapter.stop());
  return { server, adapter, kernel, events, root };
}
async function command(adapter, type, fields = {}) {
  const ack = await adapter.sendCommand({ type, ...fields });
  assert.equal(ack.success, true, ack.error || type);
  return ack.data;
}
function settled(adapter) {
  return new Promise(resolve => {
    const wait = entry => { if (entry.type === "agent_settled") { adapter.off("event", wait); resolve(entry); } };
    adapter.on("event", wait);
  });
}

test("automatic routing uses exact subscription identities and available model ids", async () => {
  const codexKernel = { snapshot: () => status, status: async () => status };
  const router = createKernelRouter({ codexKernel, antigravityAcp: { cachedModels: () => [google] },
    getLastSelectedModel: () => ({ provider: CHATGPT, modelId }) });
  await router.prepare();
  assert.deepEqual(router.resolve(), { provider: CODEX, modelId });
  for (const provider of ["google", "openai", "other-google", "openai-codex", "openai-compatible"]) {
    assert.equal(router.resolve({ provider, modelId }).provider, provider);
    assert.equal(providerBackend(provider), "pi");
  }
  assert.equal(router.resolve({ provider: ULTRA, modelId: gemini }).provider, GOOGLE);
  assert.equal(router.resolve({ provider: ULTRA, modelId: "different" }).provider, ULTRA);
  assert.equal(router.resolve({ provider: CHATGPT, modelId: "unavailable" }).provider, CHATGPT);
  assert.equal(router.resolve({ provider: CHATGPT, modelId }, "pi").provider, CHATGPT);
  codexKernel.snapshot = () => ({ ...status, sameAccount: false });
  assert.equal(router.resolve().provider, CHATGPT);
  codexKernel.snapshot = () => ({ ...status, connected: false });
  assert.equal(router.resolve().provider, CHATGPT);
});

test("only subscribed mobile sessions send transcript content and abort clears running state without a false completion notice", async t => {
  const {RemoteControlManager}=require("../src/main/remote-control");
  let remote;
  const received=[],direct=[];
  const {root,store,manager}=channelFixture(t,payload=>{
    direct.push(payload);
    remote.forwardChannelEvent(payload);
  });
  store.rememberLastSelectedModel(CHATGPT,modelId);
  const cfg={};
  remote=new RemoteControlManager({
    configStore:{read:()=>cfg,update:f=>f(cfg)},
    getNavigation:()=>({projects:[root],sessions:[]}),
    channelStates:manager.channelStates,pendingUiByFile:manager.pendingUiByFile,
    mountSession:manager.mountSessionHeadless,
    getSnapshot:()=>assert.fail("active desktop contents sent without subscription"),
    isActiveSession:file=>manager.activeChannel()?.sessionFile===file,
    createRemoteSession:manager.createRemoteSession,
  });
  remote.pairing={};remote.mobileCount=1;
  remote.publish=async v=>{received.push(v);return 1};
  remote.deliver=async v=>{received.push(v);return true};
  t.after(()=>remote.shutdown());
  await manager.connectProject(root);
  const active=manager.activeChannel().sessionFile;
  await remote.greetMobile();
  assert.deepEqual(received.map(p=>p.type),["session_index"]);
  remote.forwardChannelEvent({sessionFile:active,event:{type:"message_start",message:{role:"user",content:"desktop only"}}});
  assert.equal(remote.batch.size,0);
  await remote.handlePayload({type:"command",command:{type:"new_session",cwd:root}});
  const file=received.at(-1).response.data.file;
  assert.notEqual(file,active);
  await remote.subscribe("device-12",file);
  assert.equal(received.at(-1).file,file);
  const response=await manager.sendToSession(file,{type:"prompt",message:"test stop"});
  assert.equal(response.success,true,response.error);
  assert.equal((await remote.buildIndex()).sessions.find(s=>s.file===file).running,true);
  assert.equal((await manager.sendToSession(file,{type:"abort"})).success,true);
  await new Promise(resolve=>setTimeout(resolve,100));
  assert.ok(direct.some(p=>p.event.type==="agent_settled"&&p.event.aborted));
  assert.ok(!received.some(p=>p.type==="phone_notice"&&p.kind==="settled"));
  assert.equal((await remote.buildIndex()).sessions.find(s=>s.file===file).running,false);
  assert.ok(received.some(p=>p.type==="events"&&p.file===file));
  assert.ok(!received.some(p=>p.type==="events"&&p.file===active));
  remote.unsubscribe("device-12",file);
  remote.forwardChannelEvent({sessionFile:file,event:{type:"message_end",message:{role:"user",content:"after unsubscribe"}}});
  assert.equal(remote.batch.size,0);
});


test("fixed kernel preference and last Pi selection survive restarts without polluting Pi caches", t => {
  const root = workspace(t), file = path.join(root, "config.json");
  const store = new AppConfigStore(file, root);
  assert.equal(store.getKernelMode(), "auto");
  store.rememberLastSelectedModel(CHATGPT, modelId, "pi");
  store.rememberLastSelectedModel(CODEX, modelId, "codex");
  store.setPiModelsCache([native, google, ...piModels]);
  const fresh = new AppConfigStore(file, root);
  assert.equal(fresh.getKernelMode(), "codex");
  assert.equal(fresh.getLastPiSelectedModel().provider, CHATGPT);
  assert.equal(fresh.getLastSelectedModel().provider, CODEX);
  assert.equal(fresh.getPiModelsCache().length, piModels.length);
  fresh.rememberLastSelectedModel(GOOGLE, gemini, "invalid");
  assert.equal(fresh.getKernelMode(), "auto");
});

test("a single native app-server isolates approvals and streams across channels", async () => {
  const server = new Server();
  let launches = 0;
  const host = new CodexHost(() => { launches++; return server; });
  const a = host.client(), b = host.client(), remote = host.client(true);
  await Promise.all([a.start(), b.start(), remote.start()]);
  assert.equal(launches, 1);
  await a.request("thread/start");
  await b.request("thread/start");
  const seen = [];
  for (const [name, client] of [["a",a],["b",b],["remote",remote]]) {
    client.on("notification", () => seen.push(name));
    client.on("request", () => seen.push(name + "-approval"));
  }
  server.emit("notification", "item/completed", { threadId: a.threadId });
  server.emit("request", { id: 0, params: { threadId: b.threadId } });
  server.emit("notification", "remoteControl/status/changed", { status: "disabled" });
  assert.deepEqual(seen, ["a", "b-approval", "remote"]);
  a.stop(); b.stop();
  assert.equal(server.stopped, undefined);
  remote.stop();
  assert.equal(server.stopped, true);
});

test("account probe handles pages and filters hidden models, account mismatches, API key and credentials", async t => {
  const server = new Server();
  const service = createCodexKernel({ resolveBinary: () => "fixture", createServer: () => server,
    chatGPTAccount: { subscription: () => ({ email: "TEST@example.invalid", models: [{id:modelId}], fast:true }) } });
  t.after(() => service.dispose());
  const [a,b] = await Promise.all([service.status(), service.status()]);
  assert.deepEqual(a,b);
  assert.equal(a.connected && a.sameAccount,true);
  assert.equal(a.models.length,1);
  assert.equal(a.models[0].fastTier,"priority");
  assert.ok(a.models[0].levels.includes("persistent"));
  assert.doesNotMatch(JSON.stringify(a), /@|tokens|workspaceName/);
  const expected = service.accountKey();
  server.account.workspaceName = "changed";
  await assert.rejects(service.verify(server,expected), /更换/);
  server.account = { type: "apiKey" };
  const api = await service.status({ refresh:true });
  assert.equal(api.connected,false);
  assert.deepEqual(api.models,[]);
});

test("Codex CLI transport uses JSONL, handles UTF-8, pending cancellation and never inherits an API key", async t => {
  const root = workspace(t);
  const executable = path.join(root, "Program Files", "codex.exe");
  fs.mkdirSync(path.dirname(executable));
  fs.writeFileSync(executable,"");
  assert.equal(resolveCodexBinary({ env: { PI_DESKTOP_CODEX_PATH: executable } }),executable);
  assert.equal(resolveCodexBinary({ env: { PI_DESKTOP_CODEX_PATH: "relative.cmd" } }),null);
  const env = codexEnvironment({ OPENAI_API_KEY:"fixture",CODEX_API_KEY:"fixture",PI_DESKTOP_DB_TOKEN:"test",CODEX_HOME:"home" });
  assert.equal(env.CODEX_HOME,"home");
  assert.equal(env.OPENAI_API_KEY,undefined);
  assert.equal(env.CODEX_API_KEY,undefined);
  assert.equal(env.PI_DESKTOP_DB_TOKEN,undefined);
  const proc = new EventEmitter();
  proc.stdin = new PassThrough(); proc.stdout = new PassThrough(); proc.kill = () => {};
  proc.stdin.on("data", bytes => {
    const request = JSON.parse(bytes);
    if (request.method !== "initialize") return;
    const data = Buffer.from(JSON.stringify({id:request.id,result:{userAgent:"pi_desktop/0.180.0 (测试)"}})+"\r\n");
    proc.stdout.write(data.subarray(0,data.length-6)); proc.stdout.write(data.subarray(data.length-6));
  });
  const cli = new CodexServer({ binary:executable, cwd:root, spawnFn: (file,args,opts) => {
    assert.equal(file,executable); assert.equal(args[0],"app-server"); assert.ok(!opts.shell);
    return proc;
  } });
  await cli.start();
  assert.equal(cli.agentVersion,"0.180.0");
  const notify = once(cli,"notification");
  proc.stdout.write('not json\n{"method":"test","params":{"text":"中文"}}\n');
  assert.deepEqual(await notify,["test",{text:"中文"}]);
  const pending = cli.request("pending");
  cli.stop();
  await assert.rejects(pending,/已停止/);
  assert.equal(cli.pending.size,0);
});

test("a native turn streams, records tools and usage once, persists a private thread id and resumes by id", async t => {
  const {server,adapter,events,root}=fixture(t);
  const state = await command(adapter,"get_state");
  assert.equal(state.backend,"codex");
  assert.equal(fs.existsSync(state.sessionFile),false);
  const end=settled(adapter);
  await command(adapter,"prompt",{message:"你好",images:[{mimeType:"image/png",data:"AAAA"}]});
  const start=server.log.find(row=>row.method==="turn/start").params;
  assert.equal(start.serviceTier,"priority");
  assert.equal(start.effort,"high");
  assert.equal(start.input[1].url,"data:image/png;base64,AAAA");
  assert.equal(server.log[0].params.sandbox,"workspace-write");
  assert.equal(server.log[0].params.approvalPolicy,"on-request");
  const tool={id:"cmd",type:"commandExecution",command:"node --version",cwd:root};
  server.event("item/started",{item:tool});
  server.event("item/completed",{item:{...tool,aggregatedOutput:"v22",status:"completed"}});
  server.event("item/reasoning/textDelta",{delta:"raw-private-text",itemId:"r"});
  server.event("item/agentMessage/delta",{delta:"第一",itemId:"a"});
  server.event("item/completed",{item:{id:"a",type:"agentMessage",text:"第一条回复"}});
  server.event("thread/tokenUsage/updated",{tokenUsage});
  server.event("turn/completed",{turn:{id:server.turn,status:"completed"}});
  await end;
  assert.equal(events.filter(e=>e.type==="message_start"&&e.message.role==="user").length,1);
  assert.equal(events.filter(e=>e.type==="tool_execution_end").length,1);
  assert.equal(events.filter(e=>e.type==="agent_settled").length,1);
  const history = await new SessionHistoryStore().readInitialPage(state.sessionFile);
  assert.equal(history.messages.at(-1).content[0].text,"第一条回复");
  assert.equal(history.messages.at(-1).usage.totalTokens,49);
  assert.equal(history.messages.at(-1).usage.input,28);
  assert.doesNotMatch(fs.readFileSync(state.sessionFile,"utf8"), /raw-private-text|example.invalid/);
  assert.equal((await readSessionHeader(state.sessionFile)).backend,"codex");
  const parsed=await CodexSession.load(root,root,state.sessionFile);
  assert.equal(parsed.lastTurnId,server.turn);
  assert.equal(parsed.tokens.total,49);
  await command(adapter,"new_session");
  await command(adapter,"switch_session",{sessionPath:state.sessionFile});
  assert.equal(server.log.find(r=>r.method==="thread/resume").params.threadId,parsed.threadId);
  assert.equal((await command(adapter,"get_session_stats")).totalMessages,history.messages.length);
  await assert.rejects(CodexSession.load(root,root,path.join(root,"..","foreign.jsonl")),/无效/);
});

test("Codex grants apply to one session on start, resume and each subsequent turn", async t => {
  const { server, adapter, kernel, root } = fixture(t);
  const { sessionId, sessionFile, permissionMode } = await command(adapter, "get_state");
  assert.equal(permissionMode, "workspace-write");
  const grant = { type: "set_codex_permission", sessionId, mode: "danger-full-access", confirmed: true };
  for (const fields of [{ confirmed: false }, { sessionId: "stale" }, { mode: "unknown" }]) {
    assert.equal((await adapter.sendCommand({ ...grant, ...fields })).success, false);
  }
  await command(adapter, grant.type, grant);
  assert.equal(server.log.length, 0);
  const run = async (sandbox, approval) => {
    const end = settled(adapter);
    await command(adapter, "prompt", { message: "permission check" });
    const { params } = server.log.findLast(row => row.method === "turn/start");
    assert.equal(params.sandboxPolicy.type, sandbox);
    assert.equal(params.approvalPolicy, approval);
    assert.equal((await adapter.sendCommand({ ...grant, mode: "read-only" })).success, false);
    server.event("turn/completed", { turn: { id: server.turn, status: "completed" } });
    await end;
  };
  await run("dangerFullAccess", "never");
  assert.equal(server.log[0].params.sandbox, grant.mode);
  assert.equal(server.log[0].params.approvalPolicy, "never");
  assert.doesNotMatch(fs.readFileSync(sessionFile, "utf8"), /danger-full-access/);
  const fresh = createCodexKernel({ configStore: new AppConfigStore(path.join(root, "config.json"), root) });
  assert.equal(fresh.readPermission(adapter.session), grant.mode);
  assert.equal(fresh.readPermission({ ...adapter.session, file: "copy" }), undefined);
  assert.equal(fresh.readPermission({ ...adapter.session, accountKey: "other" }), undefined);
  await command(adapter, "new_session");
  assert.equal((await command(adapter, "get_state")).permissionMode, "workspace-write");
  await command(adapter, "switch_session", { sessionPath: sessionFile });
  assert.equal(server.log.find(row => row.method === "thread/resume").params.sandbox, grant.mode);
  await command(adapter, grant.type, { sessionId, mode: "read-only" });
  assert.equal(server.log.at(-1).method, "thread/settings/update");
  assert.deepEqual(server.log.at(-1).params.sandboxPolicy, { type: "readOnly", networkAccess: false });
  server.emit("request", { id: 25, method: "item/fileChange/requestApproval", params: { threadId: server.thread } });
  assert.equal(server.responses.at(-1).result.decision, "decline");
  await run("readOnly", "never");
  await command(adapter, grant.type, { sessionId, mode: "workspace-write" });
  assert.equal(kernel.readPermission(adapter.session), undefined);
  await run("workspaceWrite", "on-request");
  kernel.savePermission = () => { throw new Error("write failure"); };
  assert.equal((await adapter.sendCommand(grant)).success, false);
  assert.equal(server.log.at(-1).params.sandboxPolicy.type, "workspaceWrite");
  assert.equal((await command(adapter, "get_state")).permissionMode, "workspace-write");
});

test("Codex CLI-only Fast overrides can be changed and survive a new adapter",async t=>{
  const {server,adapter,kernel,root}=fixture(t,{status:async()=>({...status,sameAccount:false}),verify:async()=>({linked:false,fast:false})});
  const s=await command(adapter,"get_state");
  const speed=enabled=>command(adapter,"set_fast_mode",{modelId,enabled});
  assert.equal((await adapter.sendCommand({type:"set_fast_mode",modelId:"other",enabled:true})).success,false);
  await speed(true);
  assert.equal((await command(adapter,"get_state")).fastMode,true);
  const end=settled(adapter);
  await command(adapter,"prompt",{message:"qa"});
  assert.equal(server.log.find(row=>row.method==="turn/start").params.serviceTier,"priority");
  assert.equal((await adapter.sendCommand({type:"set_fast_mode",modelId,enabled:false})).success,false);
  server.event("turn/completed",{turn:{id:server.turn,status:"completed"}});
  await end;
  await speed(false);
  adapter.stop();
  const restored=new CodexAdapter({sessionsRoot:root,codexKernel:{...kernel,snapshot:()=>({...status,fastMode:true})}});
  t.after(()=>restored.stop());
  restored.start({cwd:root,resumeSessionFile:s.sessionFile});
  assert.equal((await command(restored,"get_state")).fastMode,false);
  await command(restored,"prompt",{message:"qa2"});
  assert.equal(server.log.filter(row=>row.method==="turn/start").at(-1).params.serviceTier,"default");
  const end2=settled(restored);server.event("turn/completed",{turn:{id:server.turn,status:"completed"}});await end2;
});

test("Codex handles interruption, retry errors and steering without duplicate user items", async t => {
  const {adapter,server,events}=fixture(t);
  await command(adapter,"prompt",{message:"first"});
  await command(adapter,"steer",{message:"second"});
  server.event("error",{willRetry:true,error:{message:"retry"}});
  assert.equal(adapter.busy,true);
  assert.equal((await adapter.sendCommand({type:"set_model",modelId})).success,false);
  const end=settled(adapter);
  server.event("item/agentMessage/delta",{itemId:"a",delta:"partial"});
  await command(adapter,"abort");
  await end;
  assert.equal(events.findLast(e=>e.type==="message_end").message.stopReason,"aborted");
  assert.deepEqual(events.filter(e=>e.type==="message_start"&&e.message.role==="user").map(e=>e.message.content),["first","second"]);
  assert.equal(server.log.find(r=>r.method==="turn/steer").params.expectedTurnId,server.turn);
  assert.equal(events.filter(e=>e.type==="agent_settled").length,1);
  assert.throws(()=>promptInput({message:""}),/不能为空/);
  assert.equal(turnUsage(tokenUsage,{total:49,input:28,output:9,cacheRead:12,cacheWrite:0}),null);
});

test("denied permissions, answered questions and resolved requests cannot be replayed",()=>{
  const replies=[],events=[];
  const ui=new CodexRequests((id,value)=>replies.push({id,value}),event=>events.push(event));
  const approval={method:"item/commandExecution/requestApproval",id:0,params:{threadId:"t",command:"node --version"}};
  assert.equal(ui.receive(approval,"wrong"),false);
  ui.receive(approval,"t");
  assert.equal(replies.length,0);
  const id=events.at(-1).id;
  ui.respond({id,cancelled:true,confirmed:true});
  ui.respond({id,confirmed:true});
  assert.deepEqual(replies,[{id:0,value:{decision:"decline"}}]);
  ui.receive({method:"item/tool/requestUserInput",id:3,params:{questions:[{id:"q",question:"确认",options:[{label:"好"}]}]}},"t");
  ui.respond({id:events.at(-1).id,value:"好"});
  assert.deepEqual(replies.at(-1).value.answers.q.answers,["好"]);
  ui.receive(approval,"t");
  ui.clear(0);
  assert.equal(events.at(-1).type,"extension_ui_resolved");
  assert.equal(ui.pending.size,0);
});

test("native remote is opt-in, scoped to the CLI account, and never stores pairing codes", async t => {
  const root = workspace(t);
  const server=new Server(), config=new AppConfigStore(path.join(root,"config.json"),root);
  const power=new EventEmitter(), events=[], blockers=new Set(), links=[];
  power.isOnBatteryPower=()=>false;
  const remote=new CodexRemote({
    kernel:{serverFor:()=>server},configStore:config,now:()=>1700000000000,powerMonitor:power,
    powerSaveBlocker:{start:()=>{blockers.add(4);return 4;},stop:n=>blockers.delete(n)},
    sendToRenderer:(name,event)=>events.push(event),openExternal:value=>links.push(value),
  });
  t.after(()=>remote.dispose());
  const ipc = new Map();
  remote.register({handle:(name,fn)=>ipc.set(name,fn)});
  const invoke=(action,arg)=>ipc.get("codexRemote:"+action)({},arg);
  remote.resume();
  assert.equal(server.log.length,0);
  const before=await invoke("status");
  assert.equal(before.status,"disabled");
  assert.equal(before.signedIn,true);
  assert.equal(server.log.some(x=>x.method==="remoteControl/enable"),false);
  assert.equal((await invoke("pair")).ok,false);
  assert.equal((await invoke("enable")).enabled,true);
  assert.ok(server.log.find(x=>x.method==="remoteControl/enable").params.ephemeral);
  await invoke("keepAwake",true);
  assert.equal(blockers.size,1);
  power.isOnBatteryPower=()=>true;
  power.emit("on-battery");
  assert.equal(blockers.size,0);
  const pair=await invoke("pair");
  assert.equal(pair.pairing.code,"TEST-ONLY");
  assert.equal(pair.pairing.expiresAt,1700000100000);
  assert.doesNotMatch(JSON.stringify(pair),/opaque|installationId|environmentId/);
  assert.equal((await invoke("poll")).claimed,false);
  server.claimed=true;
  const claimed=await invoke("poll");
  assert.equal(claimed.claimed,true);
  assert.equal(claimed.devices.length,1);
  assert.equal((await invoke("revoke","unknown")).ok,false);
  assert.equal((await invoke("revoke","known")).devices.length,0);
  assert.equal(server.log.filter(x=>x.method==="remoteControl/client/revoke").length,1);
  assert.equal((await invoke("settings","any-other-url")).ok,false);
  await invoke("settings","computer");
  assert.deepEqual(links,["codex://settings/connections/computer"]);
  assert.doesNotMatch(JSON.stringify([events,config.read()]),/TEST-ONLY|opaque|@example|installationId|environmentId/);
  server.account={...account,workspaceName:"changed"};
  assert.equal((await invoke("pair")).ok,false);
  assert.equal(config.load().codexRemote.enabled,false);
  assert.equal(server.remote,"disabled");
});

test("disabled or expired pairing cannot be claimed and a different login cannot auto-resume", async t=>{
  const root=workspace(t), config=new AppConfigStore(path.join(root,"config.json"),root);
  const server=new Server();
  let now=1700000000000;
  const manager=new CodexRemote({kernel:{serverFor:()=>server},configStore:config,now:()=>now,sendToRenderer(){}});
  t.after(()=>manager.dispose());
  await manager.enable();
  await manager.pair();
  now+=101000;
  assert.equal((await manager.poll()).expired,true);
  assert.equal(server.log.some(x=>x.method==="remoteControl/pairing/status"),false);
  manager.release();
  server.account={...account,email:"different@example.invalid"};
  await assert.rejects(manager.enable(true),/同一/);
  assert.equal(server.log.filter(x=>x.method==="remoteControl/enable").length,1);
  assert.equal(config.load().codexRemote.enabled,false);
});

test("Google browser login uses ACP oauth-personal and closes the temporary status session",async()=>{
  const methods=[];
  const proc=new EventEmitter();
  proc.stdin=new PassThrough();proc.stdout=new PassThrough();proc.stderr=new PassThrough();
  proc.kill=()=>true;
  proc.stdin.on("data",line=>{
    const request=JSON.parse(line);
    methods.push(request.method);
    const result=request.method==="initialize"?{authMethods:[{id:"oauth-personal"}]}:
      request.method==="session/new"?{sessionId:"probe",models:{currentModelId:gemini,availableModels:[{modelId:gemini}]}}:{};
    if (request.method==="authenticate") assert.deepEqual(request.params,{methodId:"oauth-personal"});
    proc.stdout.write(JSON.stringify({jsonrpc:"2.0",id:request.id,result})+"\n");
  });
  const response=await runAcpProbe("agy",{action:"login",timeoutMs:500,spawnFn:(_file,args)=>{
    assert.deepEqual(args,["acp"]);return proc;
  }});
  assert.equal(response.models[0].id,gemini);
  assert.deepEqual(methods,["initialize","authenticate","session/new","session/close"]);
});
test("Google browser login can be cancelled without changing other sessions",async()=>{
  const proc=new EventEmitter();
  proc.stdin=new PassThrough();proc.stdout=new PassThrough();proc.stderr=new PassThrough();
  proc.kill=()=>{queueMicrotask(()=>proc.emit("exit",null,"cancel"));};
  const service=createAntigravityAcpService({spawnFn:()=>proc,existsSync:()=>true,binaryPath:"fake.exe"});
  const run=service.login();
  assert.equal(service.cancelLogin().cancelled,true);
  await assert.rejects(run,/取消/);
  assert.equal(service.isAvailable(),false);
  service.dispose();
});

function channelFixture(t,onChannelEvent=null) {
  const root=workspace(t);
  const store=new AppConfigStore(path.join(root,"config.json"),root);
  let connected=true, sequence=0;
  class Client extends EventEmitter {
    constructor(){super();this.models=piModels;}
    start({cwd,initialModelId}) {
      this.running=true;
      this.file=path.join(cwd,"session-"+(++sequence)+".jsonl");
      this.model=this.models.find(m=>m.id===initialModelId)||this.models[0];
      this.count=0;
    }
    stop(){this.running=false;this.emit("exit",{intentional:true});}
    async sendCommand(cmd){
      const ok=data=>({type:"response",success:true,data});
      switch(cmd.type){
        case "get_state":return ok({sessionFile:this.file,model:this.model,messageCount:this.count,thinkingLevel:"high"});
        case "new_session":this.start({cwd:root});return ok({});
        case "switch_session":this.file=cmd.sessionPath;this.count=2;return ok({});
        case "get_available_models":return ok({models:this.models});
        case "get_available_thinking_levels":return ok({levels:["high"]});
        case "get_messages":return ok({messages:[]});
        case "get_commands":return ok({commands:[]});
        case "set_model":{
          const model=this.models.find(m=>m.provider===cmd.provider&&m.id===cmd.modelId);
          if(!model)return {success:false,error:"unavailable"};
          this.model=model;
          return ok(model);
        }
        default:return ok({});
      }
    }
  }
  class GoogleClient extends Client {
    constructor(){super();this.models=[google];}
  }
  const antigravityAcp={cachedModels:()=>connected?[google]:[],canBootstrap:()=>connected,isAvailable:()=>connected};
  const codexKernel={...createCodexKernel({configStore:store}),status:async()=>status,snapshot:()=>status,accountKey:()=>accountKey(account),
    serverFor:()=>new Server(),verify:async()=>({linked:true,fast:false})};
  const manager=createChannelManager({fs,resolvePiCli:()=>"pi",PiRpcClient:Client,AntigravityAcpClient:GoogleClient,
    antigravityAcp,codexKernel,AsyncRevisionCache,isChannelBusy,isChannelIdle,readSessionHeader,readSessionCwd,getSessionsRoot:()=>root,
    SessionHistoryStore,UsageStore,readModelsConfig:()=>({}),getLastSelectedModel:()=>store.getLastSelectedModel(),
    getKernelMode:()=>store.getKernelMode(),rememberLastSelectedModel:(...args)=>store.rememberLastSelectedModel(...args),
    loadPiModelsCache:()=>piModels,rememberCwd:()=>{},getRpcEnvironment:()=>({}),getRuntimeReady:async()=>{},
    sendToRenderer:()=>{},smokeLog:()=>{},maxIdleChannels:3,onChannelEvent});
  t.after(()=>manager.killAllChannels());
  const select=(provider,id,kernelMode="auto")=>manager.sendCommand({type:"set_model",provider,modelId:id,kernelMode,
    __sessionFile:manager.activeChannel().sessionFile});
  return {root,store,manager,select,disableGoogle:()=>{connected=false;}};
}

test("Codex permission settings refresh the channel bundle and reject missing or busy targets", async t => {
  const { root, store, manager } = channelFixture(t);
  store.rememberLastSelectedModel(CHATGPT, modelId);
  const { state } = await manager.connectProject(root);
  const setting = { type: "set_codex_permission", mode: "read-only", sessionId: state.sessionId };
  assert.equal((await manager.sendCommand(setting)).success, false);
  setting.__sessionFile = state.sessionFile;
  assert.equal((await manager.sendCommand(setting)).success, true);
  assert.equal((await manager.getActiveBundle()).state.permissionMode, "read-only");
  manager.activeChannel().streaming = true;
  assert.equal((await manager.sendCommand({ ...setting, mode: "danger-full-access", confirmed: true })).success, false);
  manager.activeChannel().streaming = false;
  assert.equal((await manager.getActiveBundle()).state.permissionMode, "read-only");
});

test("model selection switches real channel types, preserves original history and commits mode only on success",async t=>{
  const {root,store,manager,select,disableGoogle}=channelFixture(t);
  store.rememberLastSelectedModel(CHATGPT,modelId);
  const first=await manager.connectProject(root);
  assert.equal(first.state.backend,"codex");
  assert.equal(first.models.length,piModels.length+2);
  const fixed=await select(CHATGPT,modelId,"pi");
  assert.equal(fixed.bundle.state.backend,"pi");
  assert.equal(store.getKernelMode(),"pi");
  const original=manager.activeChannel();
  original.client.count=2;
  original.freshEmpty=false;
  fs.writeFileSync(original.sessionFile,JSON.stringify({type:"session",cwd:root})+"\n");
  const auto=await select(CHATGPT,modelId,"auto");
  assert.equal(auto.openedNewSession,true);
  assert.equal(auto.bundle.state.backend,"codex");
  assert.ok(fs.existsSync(original.sessionFile));
  const target=manager.activeChannel();
  const fail=await select(GOOGLE,"wrong-model","antigravity-acp");
  assert.equal(fail.success,false);
  assert.equal(manager.activeChannel(),target);
  assert.equal(store.getKernelMode(),"auto");
  assert.equal(store.getLastSelectedModel().provider,CHATGPT);
  const selected=await select(ULTRA,gemini);
  assert.equal(selected.bundle.state.backend,GOOGLE);
  assert.equal(selected.bundle.state.model.provider,GOOGLE);
  assert.equal((await manager.newSession()).bundle.state.backend,GOOGLE);
  const prior=await manager.switchToSession(original.sessionFile);
  assert.equal(prior.state.backend,"pi");
  assert.equal(prior.state.model.provider,CHATGPT);
  assert.equal((await select("openai",modelId)).success,true);
  assert.equal(manager.activeChannel().backend,"pi");
  disableGoogle();
  assert.equal((await select(GOOGLE,gemini)).success,false);
  assert.equal((await select(ULTRA,gemini)).data.provider,ULTRA);
});

test("busy channels and incompatible forced mode reject switching and Pi hot reload preserves the native channel",async t=>{
  const {root,manager,select}=channelFixture(t);
  await manager.connectProject(root);
  const prior=manager.activeChannel();
  prior.streaming=true;
  assert.equal((await select(CHATGPT,modelId)).success,false);
  prior.streaming=false;
  assert.equal((await select("openai",modelId,"codex")).success,false);
  assert.equal(manager.activeChannel(),prior);
  const chosen=await select(CODEX,modelId,"codex");
  assert.equal(chosen.success,true);
  const active=manager.activeChannel();
  const reload=new ResourceReloader(manager,isChannelIdle);
  const refreshed=await reload.restartIdleChannels();
  assert.equal(refreshed.bundle.state.sessionFile,active.sessionFile);
  assert.equal(manager.activeChannel(),active);
  assert.equal(active.client.running,true);
  assert.equal((await manager.newSession()).bundle.state.backend,"codex");
});

test("mobile project creation and kernel changes leave foreground history, selection and active tab untouched", async t => {
  const {root,store,manager}=channelFixture(t);
  store.rememberLastSelectedModel(CHATGPT,modelId);
  await manager.connectProject(root);
  const record=manager.activeChannel();
  const cwd=path.join(root,"phone");
  fs.mkdirSync(cwd);
  const created=await manager.createRemoteSession(cwd);
  assert.equal(created.backend,"codex");
  assert.equal(created.cwd,cwd);
  assert.equal(manager.activeChannel(),record);
  assert.equal(manager.getCurrentCwd(),root);
  assert.equal(manager.channelStates().find(c=>c.file===created.file).remoteDraft,true);
  const first=await manager.mountSessionHeadless(created.file);
  assert.equal(first.state.backend,"codex");
  assert.equal(first.state.model.provider,CODEX);
  await manager.changeRemoteSetting(created.file,{type:"set_fast_mode",enabled:true,modelId});
  assert.equal((await manager.mountSessionHeadless(created.file)).state.fastMode,true);
  assert.notEqual((await manager.getActiveBundle()).state.fastMode,true);
  await manager.changeRemoteSetting(created.file,{type:"set_thinking_level",level:"high"});
  assert.equal((await manager.mountSessionHeadless(created.file)).state.thinkingLevel,"high");
  const selected=await manager.changeRemoteSetting(created.file,{type:"set_model",provider:ULTRA,modelId:gemini});
  assert.equal(selected.data.backend,GOOGLE);
  assert.notEqual(selected.data.file,created.file);
  const toPi=await manager.changeRemoteSetting(selected.data.file,{type:"set_model",provider:"openai",modelId});
  assert.equal(toPi.data.backend,"pi");
  const api=await manager.mountSessionHeadless(toPi.data.file);
  assert.equal(api.state.model.provider,"openai");
  const ret=await manager.changeRemoteSetting(toPi.data.file,{type:"set_model",provider:CHATGPT,modelId});
  assert.equal(ret.data.backend,"codex");
  assert.equal(store.getLastSelectedModel().provider,CHATGPT);
  assert.equal(store.getKernelMode(),"auto");
  assert.equal(manager.activeChannel(),record);
  assert.equal(manager.getCurrentCwd(),root);
  await assert.rejects(manager.changeRemoteSetting(ret.data.file,{type:"set_model",provider:GOOGLE,modelId:"no"}),/不在/);
  manager.pool.get(ret.data.file).streaming=true;
  await assert.rejects(manager.changeRemoteSetting(ret.data.file,{type:"set_model",provider:GOOGLE,modelId:gemini}),/当前任务/);
  manager.pool.get(ret.data.file).streaming=false;
  await manager.connectProject(cwd);
  assert.notEqual(manager.activeChannel().sessionFile,ret.data.file);
});

test("phone bridge scopes commands to active, remote draft, or known disk sessions only", async t => {
  const {RemoteControlManager,sessionCommand}=require("../src/main/remote-control");
  const config={};
  const sent=[],out=[];
  const remote=new RemoteControlManager({
    configStore:{read:()=>config,update:fn=>fn(config)},getNavigation:()=>({projects:["p"],sessions:[{file:"known",cwd:"p"}]}),
    getSnapshot:()=>null,isActiveSession:file=>file==="shown",
    channelStates:()=>[{file:"draft",remoteDraft:true},{file:"secret",persistent:true}],
    mountSession:file=>({cwd:"p",state:{sessionFile:file,backend:"codex"}}),
    getSessionPendingUi:()=>[],sendCommand:cmd=>{sent.push(cmd);return {success:true}},
    createRemoteSession:cwd=>({file:"draft",cwd}),switchProject:()=>assert.fail("unexpected desktop switch"),
    readOlderPage:(file,cursor)=>({messages:[{role:"assistant",content:"before"}],cursor,hasMore:false}),
  });
  remote.publish=async payload=>{out.push(payload);return 1};
  remote.deliver=async payload=>{out.push(payload);return true};
  remote.pairing={};
  t.after(()=>remote.shutdown());
  await remote.handlePayload({type:"command",command:{type:"new_session",cwd:"p"}});
  assert.equal(out[0].response.data.file,"draft");
  for(const file of ["draft","known","shown"]){
    await remote.subscribe("device-id",file);
    assert.equal(out.at(-1).bundle.state.sessionFile,file);
    await remote.handlePayload({type:"command",file,localId:"id-"+file,command:{type:"prompt",message:"hello"}});
    assert.equal(sent.at(-1).__clientMessageId,"id-"+file);
    assert.equal(sent.at(-1).__sessionFile,file);
  }
  await remote.handlePayload({type:"command",file:"draft",command:{type:"history",cursor:{position:1,leafId:"branch"}}});
  assert.equal(out.at(-1).response.data.cursor.leafId,"branch");
  await remote.handlePayload({type:"command",file:"secret",command:{type:"prompt",message:"x"}});
  assert.equal(out.at(-1).response.success,false);
  assert.equal(sent.length,3);
  await assert.rejects(remote.subscribe("device-id","../unknown"),/不在/);
  assert.throws(()=>sessionCommand({type:"history",cursor:{position:-1}}),/游标/);
  assert.throws(()=>sessionCommand({type:"prompt",message:"x",images:[{data:"abc",mediaType:"text/html"}]}),/图片/);
  assert.equal(sessionCommand({type:"prompt",message:"x",images:[{data:"aW1n",mediaType:"image/png"}]}).images[0].mimeType,"image/png");
  assert.equal(sessionCommand({type:"steer",message:"more"}).type,"steer");
});

test("phone snapshots are bounded and exclude credentials, non-public messages, reasoning and tool output",()=>{
  const {remoteBundle,mobileEvent}=require("../src/main/remote-view");
  const raw={state:{model:{provider:CODEX,id:modelId,headers:"hidden"},secret:"hidden"},
    providerMeta:{keyLabel:"hidden"},models:[{provider:GOOGLE,name:gemini,id:gemini,apiKey:"hidden"}],
    messages:[{role:"assistant",content:[{type:"thinking",thinking:"hidden"},{type:"text",text:"ok"}]},
      {role:"toolResult",content:"hidden"},{role:"user",content:"hi"}]};
  const clean=remoteBundle(raw);
  assert.equal(JSON.stringify(clean).includes("hidden"),false);
  assert.equal(clean.messages[1].remoteSelector.rawText,"hi");
  assert.equal(clean.state.model.provider,CODEX);
  assert.equal(mobileEvent({type:"message_update",assistantMessageEvent:{type:"thinking_delta",delta:"hidden"}}),null);
  assert.equal(mobileEvent({type:"tool_execution_end",result:"hidden"}).result,undefined);
  const big={messages:Array.from({length:15},()=>({role:"user",content:[{type:"image",mimeType:"image/png",data:"a".repeat(750000)}]}))};
  assert.ok(JSON.stringify(remoteBundle(big)).length<4*1024*1024);
});

test("mobile relay keeps secret out of plaintext, wakes on AC only, supports notifications and expires", async t=>{
  const {RemoteControlManager}=require("../src/main/remote-control");
  let config={}, now=10000000,battery=false,blocks=0;
  const power=Object.assign(new EventEmitter(),{isOnBatteryPower:()=>battery});
  class Socket extends EventEmitter{constructor(){super();this.readyState=1;}send(){}close(){this.readyState=3;}}
  const options={
    configStore:{read:()=>config,update:fn=>fn(config)},
    defaultRelayUrl:"wss://example.invalid/relay",defaultWebUrl:"https://example.invalid/phone/",
    codec:{encrypt(){throw Error("unavailable")}},WebSocket:Socket,now:()=>now,hostName:"desktop",
    powerMonitor:power,powerSaveBlocker:{start:()=>++blocks,stop:()=>--blocks},
    qrcode:{toDataURL:async()=>"qr"},
  };
  const remote=new RemoteControlManager(options);
  remote.keepAwake=true;
  t.after(()=>remote.shutdown());
  const status=await remote.startPairing();
  assert.equal(blocks,1);
  assert.equal(status.sessionOnly,true);
  assert.equal(config.remoteControl.pairing,null);
  battery=true;power.emit("on-battery");
  assert.equal(blocks,0);
  battery=false;power.emit("on-ac");
  assert.equal(blocks,1);
  const sent=[];
  remote.mobileCount=1;remote.deliver=async payload=>sent.push(payload);
  remote.notify("approval","phone.jsonl");
  assert.equal(sent[0].type,"phone_notice");assert.equal(sent[0].file,"phone.jsonl");
  remote.isDesktopFocused=()=>true;
  remote.notify("settled","phone.jsonl");
  assert.equal(sent.length,1);
  now=status.expiresAt;
  await remote.handleEnvelope({});
  assert.equal(remote.pairing,null);
  assert.equal(blocks,0);
  assert.equal(config.remoteControl.pairing,null);
});

test("fresh profiles use a signed-in official CLI without requiring a second Pi login, and respect a saved API",async()=>{
  let chosen=null,mode="auto",nativeAvailable=true,checked=0;
  const router=createKernelRouter({
    codexKernel:{status:async()=>{checked++},snapshot:()=>nativeAvailable?status:{connected:false,models:[]}},
    antigravityAcp:{cachedModels:()=>[google]},getKernelMode:()=>mode,getLastSelectedModel:()=>chosen,
  });
  await router.prepare();
  assert.deepEqual(router.resolve(),{provider:CODEX,modelId});
  nativeAvailable=false;
  await router.prepare();
  assert.deepEqual(router.resolve(),{provider:GOOGLE,modelId:gemini});
  nativeAvailable=true;
  chosen={provider:"openai",modelId};
  await router.prepare();
  assert.deepEqual(router.resolve(),chosen);
  chosen=null;
  mode="pi";
  await router.prepare();
  assert.equal(router.resolve(),null);
  assert.equal(checked,2);
});
