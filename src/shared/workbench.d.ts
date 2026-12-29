export type Result<T = object> = ({ok: true} & T) | {ok: false; error: string; cancelled?: boolean};
export type SessionCommand =
  | {type: "set_codex_permission"; sessionId: string; mode: "read-only" | "workspace-write" | "danger-full-access"; confirmed?: boolean; __sessionFile: string}
  | {type: "set_acp_mode"; mode: "inherit" | "default" | "auto" | "plan" | "accept-edits"; confirmed?: boolean; __sessionFile: string}
  | {type: "set_fast_mode"; modelId: string; enabled: boolean; __sessionFile: string}
  | {type: "prompt" | "steer"; message: string; images?: unknown[]; __sessionFile?: string; __clientMessageId?: string}
  | {type: "set_model"; provider: string; modelId: string; kernelMode?: string; __sessionFile?: string}
  | {type: "set_thinking_level"; level: string; __sessionFile?: string}
  | {type: "abort" | "compact" | "clear_queue" | "get_state" | "get_commands" | "get_queue" | "set_session_name"
      | "set_auto_retry" | "set_auto_compaction" | "extension_ui_response" | "get_session_stats" | "bash" | "follow_up"; [key: string]: unknown};

export type CheckpointRequest = {sessionFile: string} & (
  {action: "list"; selector?: object} | {action: "undo"} |
  {action: "restore"; id: string; selection: string[]} | {action: "diff"; id: string; file: string; throughHead?: boolean});
export interface CheckpointView {
  sessionFile?: string; count?: number; undo?: string[]; focus?: string;
  records?: {id: string; title?: string; createdAt: number; files: string[]; local: boolean}[];
  patch?: string; before?: string; after?: string;
}
export type Revision = {file: string; revision: string};
export type ProjectRequest = {root: string} & (
  {action: "search"; query: string; matchCase?: boolean} |
  {action: "replace"; query: string; matchCase?: boolean; replacement: string; files: Revision[]} |
  {action: "language"; file: string; text: string; offset: number});
export type Location = {line: number; column: number; text: string; path?: string};
export interface ProjectResult {
  matches?: (Revision & {count: number; lines: Location[]})[];
  definitions?: Location[]; diagnostics?: Location[]; files?: number; count?: number; total?: number; truncated?: boolean;
}
export type GitInspection = {root?: string; repo?: string} & (
  {action: "stashes" | "branches"} | {action: "history" | "blame"; file: string} |
  {action: "checkout"; branch: string} | {action: "commit"; hash: string} |
  {action: "preview" | "pop" | "drop" | "apply"; hash: string; ref: string});
export interface GitInspectionResult {
  root: string; patch?: string; file?: string;
  stashes?: {hash: string; ref: string; title: string; time: number}[];
  commits?: {hash: string; author: string; subject: string; time: number}[];
  lines?: {hash: string; author: string; text: string; line: number}[];
}
export type Scope = {db?: string | null; schema?: string | null; object?: {kind: string; name: string}};
export type SchemaObject = {kind: string; name: string; ddl: string | null; deferred?: boolean};
export type WorkerRequest = {file: string} & ({type: "agents_list"} |
  {type: "agent_control"; action: "nudge" | "switch-model"; id: string; model?: string} |
  {type: "start"; task: string; model: string; role?: string; worktree?: boolean});
export type WorkerView = {tasks?: {id: string; name: string; kernel: string; status: string; alert: string; model: string}[];
  models?: string[]; swarmModels?: string[]; budget?: {limit: number; used: number}; accepted?: boolean; worker?: WorkerSnapshot};
export interface Rule {
  title: string; cwd: string; enabled: boolean; notify?: boolean;
  action: "notify" | "program" | "agent";
  trigger: "cron" | "turn_end" | "tool_before" | "tool_after" | "test_failed" | "git_before_commit";
  cron?: string; program?: string; args?: string[]; task?: string; model?: string; worktree?: boolean; timeout?: number; filter?: string;
}
export type RuleRequest = {action: "list"} | {action: "save"; id?: string; rule: Rule} |
  {action: "remove" | "run" | "stop"; id: string};
export type RuleView = {rules: (Rule & {id: string})[]; running: string[]; projects: string[]; history: {id: string; title: string; startedAt: number; status: string; duration: number; detail: string}[]};

export interface ModelRef {provider: string; id: string; name: string; reasoning?: boolean; contextWindow?: number}
export interface WorkerSettings {
  enabled: boolean; provider: string; modelId: string; thinkingLevel: string; worktreeDefault: boolean; maxConcurrent: number;
}
export interface WorkerSnapshot {
  id: string; kernel: "pi" | "codex" | "antigravity-acp"; lastActivity: number;
  title: string; role: string; task: string; status: "starting" | "running" | "aborted" | "completed" | "failed";
  provider: string; modelId: string; modelName: string; thinkingLevel: string; cwd: string; requestedCwd: string;
  worktree: {cwd: string; branch: string; name?: string} | null; parentSessionFile: string | null;
  startedAt: number; endedAt: number | null; currentActivity: string; finalOutput: string;
  error: string | null; messages?: unknown[]; canFollowUp: boolean;
}
export interface WorkerStatus extends WorkerSettings {
  resolvedModel: ModelRef | null; piAvailable: boolean; modelCount: number; runningCount: number; workers: WorkerSnapshot[];
}
export type MemoryPreferences = {enabled: boolean; autoSave: boolean; history: boolean; vectors: boolean; paused: boolean};
export interface MemoryEntry {
  id?: string; revision?: number; title: string; text: string; scope: "global" | "project"; source: "user" | "agent" | "history";
}
export type MemoryRequest = {cwd?: string; sessionFile?: string} & (
  {action: "list" | "clear"} | {action: "context" | "search"; query?: string} |
  {action: "configure"; patch: Partial<MemoryPreferences>} |
  ({action: "save"} & Omit<MemoryEntry, "source">) |
  {action: "delete"; id: string; revision: number});
export type MemoryView = Partial<MemoryPreferences> & {active?: boolean; file?: string; project?: string;
  items?: MemoryEntry[]; omitted?: number; item?: MemoryEntry; deleted?: string | number};
export interface RemoteDevice {
  id: string; name: string; platform: string; firstSeen: number; lastSeen: number; revoked: boolean;
}
export interface RemoteEndpoints {relayUrl: string; webUrl: string; lanRelayUrl?: string}
export interface RemoteStatus extends RemoteEndpoints {
  configured: boolean; active: boolean; relayUrls: string[]; pairUrl: string; qrDataUrl: string; expiresAt: number | null;
  paired: boolean; mobileConnected: boolean; deviceCount: number; devices: RemoteDevice[]; watching: string[];
  muteWhenFocused: boolean; keepAwake: boolean; awake: boolean; sessionOnly: boolean;
  transports: {url: string; connected: boolean}[]; lastError: string;
}
export type RemoteDeviceChange = {devices: RemoteDevice[]; requiresRePairing: boolean};
