// 从 preload 生成可检查的跨进程调用声明，并验证渲染层类型用例。
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const file = path.resolve(__dirname, "../src/main/preload.js");
const out = path.resolve(__dirname, "../src/shared/pi-desktop.d.ts");
const explicit = {
  syncStatus: "(): Promise<Result<SyncStatus>>",
  syncAction: "(request: SyncRequest): Promise<Result<SyncResponse>>",
  onSyncStatus: "(callback: (status: SyncStatus) => void): () => void",
  checkpoint: "(request: CheckpointRequest): Promise<Result<CheckpointView>>",
  projectFiles: "(request: ProjectRequest): Promise<Result<ProjectResult>>",
  gitInspect: "(request: GitInspection): Promise<Result<GitInspectionResult>>",
  agentRequest: "(request: WorkerRequest): Promise<Result<WorkerView>>",
  command: "(command: SessionCommand): Promise<{success: boolean; error?: string; data?: Record<string, unknown>}>",
  sideChatAsk: "(request: {id: string; selection?: string; question: string; model?: string | null; thinking?: string; history?: unknown[]}): Promise<Result<{text: string}>>",
  setPlanMode: "(sessionFile: string, enabled: boolean): Promise<Result<{on: boolean}>>",
  dbSchemaObjects: "(id: string, scope: Scope): Promise<Result<{objects: SchemaObject[]; truncated: boolean}>>",
  dbBeginTransaction: "(id: string, db?: string | null, schema?: string | null): Promise<Result<{transactionId: string}>>",
  dbRollbackTransaction: "(id: string, transactionId: string): Promise<Result>",
  dbCommitTransaction: "(id: string, transactionId: string): Promise<Result>",
  dbQuery: "(id: string, sql: string, db?: string | null, schema?: string | null, maxRows?: number, options?: Record<string, unknown>): Promise<Result<{rows?: unknown[]; columns?: unknown[]}>>",
  automation: "(request: RuleRequest): Promise<Result<RuleView>>",
  getPlanMode: "(sessionFile: string): Promise<Result<{on: boolean}>>",
  onPlanModeChanged: "(cb: (value: {sessionFile: string; on: boolean}) => void): () => void",
  memoryRequest: "(payload: MemoryRequest): Promise<Result<MemoryView>>",
  onMemoryChanged: "(callback: () => void): () => void",
  dbListTables: "(id: string, db?: string | null, schema?: string | null): Promise<Result<{tables: {name: string; kind: string; comment?: string; rows?: number | null}[]}>>",
  dbDdl: "(id: string, req: Scope & {table: string}): Promise<Result<{ddl: string}>>",
  piWorkerStatus: "(): Promise<Result<WorkerStatus>>",
  piWorkerModels: "(refresh?: boolean): Promise<Result<{models: ModelRef[]}>>",
  piWorkerConfigure: "(patch: Partial<WorkerSettings>): Promise<Result<WorkerStatus>>",
  piWorkerList: "(): Promise<Result<{workers: WorkerSnapshot[]}>>",
  piWorkerGet: "(workerId: string): Promise<Result<{worker: WorkerSnapshot; subagent: object}>>",
  piWorkerAbort: "(workerId: string, remove?: boolean): Promise<Result<{worker: WorkerSnapshot}>>",
  onPiWorkerEvent: "(callback: (event: {type: string; worker: WorkerSnapshot; subagent: object}) => void): () => void",
  onPiWorkerStatus: "(callback: (status: WorkerStatus) => void): () => void",
  remoteControlStatus: "(): Promise<Result<RemoteStatus>>",
  remoteControlConfigure: "(config: RemoteEndpoints): Promise<Result<RemoteStatus>>",
  remoteControlStart: "(): Promise<Result<RemoteStatus>>",
  remoteControlStop: "(): Promise<Result<RemoteStatus>>",
  remoteControlRevokeDevice: "(id: string): Promise<Result<RemoteDeviceChange>>",
  remoteControlRestoreDevice: "(id: string): Promise<Result<RemoteDeviceChange>>",
  remoteControlRemoveDevice: "(id: string): Promise<Result<RemoteDeviceChange>>",
  remoteControlSetMute: "(value: boolean): Promise<Result<RemoteStatus>>",
  remoteControlKeepAwake: "(value: boolean): Promise<Result<RemoteStatus>>",
  onRemoteControlStatus: "(callback: (status: RemoteStatus) => void): () => void",
};

function generate() {
  const source = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const expose = source.statements.find(s => ts.isExpressionStatement(s) && ts.isCallExpression(s.expression) &&
    s.expression.arguments[0]?.text === "piDesktop");
  const contract = [];
  const seen = new Set();
  for (const entry of expose.expression.arguments[1].properties) {
    const key = entry.name.getText();
    if (seen.has(key)) throw new Error("重复的 preload 方法 " + key);
    seen.add(key);
    const fn = entry.initializer || entry;
    const body = fn.body.getText();
    const action = /ipcRenderer\.(invoke|send|on)\("([^"]+)"/.exec(body);
    const params = fn.parameters.map(param => {
      const name = param.name.getText();
      const type = ["callback", "cb"].includes(name) ? "(...args: unknown[]) => void" :
        /^(enabled|remove|refresh|force|pinned|archived|visible|recursive|on|active)$/.test(name) ? "boolean" :
        /^(line|column|limit|maxRows|offset|width|height|rows|cols|size|port|index)$/.test(name) ? "number" :
        /^(cwd|file|filePath|sessionFile|text|name|title|url|sql|query|path|workerId|transactionId|hash|sourceId|type|action|provider|modelId)$/.test(name) ? "string" : "unknown";
      return name + (param.initializer ? "?" : "") + ": " + type;
    });
    const result = action?.[1] === "invoke" ? "Promise<unknown>" : action?.[1] === "send" ? "void" :
      body.includes("removeListener") ? "() => void" : "unknown";
    contract.push("  /** " + (action?.[2] || "preload") + " */\n  " + key + (explicit[key] || "(" + params.join(", ") + "): " + result) + ";");
  }
  for (const name of Object.keys(explicit)) if (!seen.has(name)) throw new Error("契约中存在无实现方法 " + name);
  return `// Generated by tools/ipc-contract.js from preload.js. Regenerate with pnpm ipc:types.
import type { SyncRequest, SyncResponse, SyncStatus } from "./sync";
import type { Result, SessionCommand, ProjectRequest, ProjectResult, CheckpointRequest, CheckpointView,
  Scope, SchemaObject, WorkerRequest, WorkerView, RuleRequest, RuleView, GitInspection, GitInspectionResult,
  MemoryRequest, MemoryView, ModelRef, WorkerSettings, WorkerSnapshot, WorkerStatus, RemoteDeviceChange,
  RemoteEndpoints, RemoteStatus } from "./workbench";
export interface PiDesktop {
${contract.join("\n")}
}
declare global { interface Window { readonly piDesktop: PiDesktop } }
`;
}

if (require.main === module) {
  const generated = generate();
  if (process.argv.includes("--check")) {
    if (fs.readFileSync(out, "utf8").replace(/\r\n/g, "\n") !== generated) throw new Error("请运行 pnpm ipc:types 更新共享契约");
  } else fs.writeFileSync(out, generated);
  const checks = path.resolve(__dirname, "../test/helpers/ipc-types.ts");
  const program = ts.createProgram([out, checks], { strict: true, noEmit: true, types: [], target: ts.ScriptTarget.ES2022 });
  const diagnostics = ts.getPreEmitDiagnostics(program);
  if (diagnostics.length) throw new Error(diagnostics.map(d => d.messageText).join("\n"));
  console.log("IPC methods checked", (generated.match(/^  \/\*\*/gm) || []).length);
}

module.exports = { generate };
