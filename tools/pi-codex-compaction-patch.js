"use strict";

// PI Desktop's first explicit extension handles Codex remote compaction. These
// small runtime changes let that result win over later compaction handlers,
// make opaque Codex checkpoints model-specific, and rebuild context on model
// switches. The official Magic Context package remains untouched.

const fs = require("fs");
const path = require("path");

const FILES = {
  runner: path.join("dist", "core", "extensions", "runner.js"),
  session: path.join("dist", "core", "session-manager.js"),
  agent: path.join("dist", "core", "agent-session.js"),
  aiIndex: path.join("node_modules", "@earendil-works", "pi-ai", "dist", "index.js"),
  aiTypes: path.join("node_modules", "@earendil-works", "pi-ai", "dist", "index.d.ts"),
};

const AI_INDEX_OLD = 'export * from "./api/lazy.js";';
const AI_INDEX_NEW = `${AI_INDEX_OLD}\nexport { convertResponsesMessages, convertResponsesTools } from "./api/openai-responses-shared.js";`;
const AI_TYPES_OLD = 'export * from "./api/lazy.ts";';
const AI_TYPES_NEW = `${AI_TYPES_OLD}\nexport { convertResponsesMessages, convertResponsesTools } from "./api/openai-responses-shared.ts";`;

const RUNNER_DECL_OLD = [
  "    async emit(event) {",
  "        const ctx = this.createContext();",
  "        let result;",
].join("\n");
const RUNNER_DECL_NEW = `${RUNNER_DECL_OLD}\n        let compactionResult;`;
const RUNNER_LOGIC_OLD = [
  "                        if (result.cancel) {",
  "                            return result;",
  "                        }",
].join("\n");
const RUNNER_LOGIC_V1 = [
  '                        if (result.cancel || (event.type === "session_before_compact" && result.compaction)) {',
  "                            return result;",
  "                        }",
].join("\n");
const RUNNER_LOGIC_NEW = [
  '                        if (event.type === "session_before_compact" && handlerResult.compaction) {',
  "                            compactionResult ??= handlerResult;",
  "                            continue;",
  "                        }",
  '                        if (event.type === "session_before_compact" && compactionResult) {',
  "                            continue;",
  "                        }",
  "                        if (result.cancel) {",
  "                            return result;",
  "                        }",
].join("\n");
const RUNNER_RETURN_OLD = [
  "        return result;",
  "    }",
  "    async emitMessageEnd(event) {",
].join("\n");
const RUNNER_RETURN_NEW = [
  "        return compactionResult ?? result;",
  "    }",
  "    async emitMessageEnd(event) {",
].join("\n");
const RUNNER_RETURN_V2_OLD = [
  "        return result;",
  "    }",
  "    /** Returns the event's own action unless a handler overrides it; the last override wins. */",
].join("\n");
const RUNNER_RETURN_V2_NEW = [
  "        return compactionResult ?? result;",
  "    }",
  "    /** Returns the event's own action unless a handler overrides it; the last override wins. */",
].join("\n");

const SESSION_OLD = `export function buildContextEntries(entries, leafId, byId) {
    const path = buildSessionPath(entries, leafId, byId);
    let compaction = null;
    for (const entry of path) {
        if (entry.type === "compaction") {
            compaction = entry;
        }
    }
    if (!compaction) {
        return path;
    }
    const compactionIdx = path.findIndex((entry) => entry.id === compaction.id);
    if (compactionIdx < 0) {
        return path;
    }
    const contextEntries = [compaction];
    let foundFirstKept = false;
    for (let i = 0; i < compactionIdx; i++) {
        const entry = path[i];
        if (entry.id === compaction.firstKeptEntryId) {
            foundFirstKept = true;
        }
        if (foundFirstKept) {
            contextEntries.push(entry);
        }
    }
    contextEntries.push(...path.slice(compactionIdx + 1));
    return contextEntries;
}`;

const SESSION_PROVIDER_MATCH = "    return model?.provider === details.provider;";
const SESSION_MODEL_MATCH = `    return model?.provider === details.provider &&
        (details.api !== "openai-responses" || model.modelId === details.model);`;

const SESSION_NEW = `function compactionAppliesToModel(entry, model) {
    const details = entry.details;
    if (details?.kind !== "pi-desktop.codex-remote-compaction") {
        return true;
    }
${SESSION_MODEL_MATCH}
}
function filterInapplicableCompactions(entries, model) {
    return entries.filter((entry) => entry.type !== "compaction" || compactionAppliesToModel(entry, model));
}
export function buildContextEntries(entries, leafId, byId) {
    const path = buildSessionPath(entries, leafId, byId);
    const { model } = getSessionContextSettings(path);
    let compaction = null;
    for (const entry of path) {
        if (entry.type === "compaction" && compactionAppliesToModel(entry, model)) {
            compaction = entry;
        }
    }
    if (!compaction) {
        return filterInapplicableCompactions(path, model);
    }
    const compactionIdx = path.findIndex((entry) => entry.id === compaction.id);
    if (compactionIdx < 0) {
        return filterInapplicableCompactions(path, model);
    }
    const contextEntries = [compaction];
    let foundFirstKept = false;
    for (let i = 0; i < compactionIdx; i++) {
        const entry = path[i];
        if (entry.id === compaction.firstKeptEntryId) {
            foundFirstKept = true;
        }
        if (foundFirstKept) {
            contextEntries.push(entry);
        }
    }
    contextEntries.push(...path.slice(compactionIdx + 1));
    return filterInapplicableCompactions(contextEntries, model);
}`;

const SESSION_V2_OLD = SESSION_OLD.replace(
  "        if (foundFirstKept) {",
  '        if (foundFirstKept && !(entry.type === "message" && entry.message.role === "system")) {',
);
const SESSION_V2_NEW = SESSION_NEW.replace(
  "        if (foundFirstKept) {",
  '        if (foundFirstKept && !(entry.type === "message" && entry.message.role === "system")) {',
);
const SESSION_TAIL_LOOP = [
  "    for (let i = compactionIdx + 1; i < path.length; i++) {",
  "        contextEntries.push(path[i]);",
  "    }",
].join("\n");
const SESSION_V3_OLD = SESSION_V2_OLD.replace("    contextEntries.push(...path.slice(compactionIdx + 1));", SESSION_TAIL_LOOP);
const SESSION_V3_NEW = SESSION_V2_NEW.replace("    contextEntries.push(...path.slice(compactionIdx + 1));", SESSION_TAIL_LOOP);

const AGENT_METHOD_ANCHOR = [
  "    async _emitModelSelect(nextModel, previousModel, source) {",
  "        if (modelsAreEqual(previousModel, nextModel))",
  "            return;",
  "        await this._extensionRunner.emit({",
  '            type: "model_select",',
  "            model: nextModel,",
  "            previousModel,",
  "            source,",
  "        });",
  "    }",
].join("\n");

const AGENT_METHOD_LEGACY = `${AGENT_METHOD_ANCHOR}
    _reloadRemoteCompactionContext() {
        const hasRemoteCompaction = this.sessionManager.getBranch().some((entry) => entry.type === "compaction" && entry.details?.kind === "pi-desktop.codex-remote-compaction");
        if (hasRemoteCompaction) {
            this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
        }
    }`;

const AGENT_METHOD_PATCHED = AGENT_METHOD_LEGACY.replace(
  "this.agent.state.messages = this.sessionManager.buildSessionContext().messages;",
  "this.refreshContext();",
);

// _recordSelection 也写入同样的 model_change，直接切换时用前一行定位 setModel。
const AGENT_CALL_ANCHORS = [
  [
    "        this.agent.state.model = model;",
    "        this.sessionManager.appendModelChange(model.provider, model.id);",
  ].join("\n"),
  "        this.sessionManager.appendModelChange(next.model.provider, next.model.id);",
  "        this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);",
];

const AGENT_CALLS = AGENT_CALL_ANCHORS.map((anchor) => [
  anchor,
  `${anchor}\n        this._reloadRemoteCompactionContext();`,
]);

function replaceBlock(source, original, patched) {
  if (source.includes(patched)) return source;
  if (!source.includes(original)) throw new Error("unexpected-format");
  return source.replace(original, patched);
}

function replaceRunnerLogic(source) {
  if (source.includes(RUNNER_LOGIC_NEW)) return source;
  if (source.includes(RUNNER_LOGIC_V1)) return source.replace(RUNNER_LOGIC_V1, RUNNER_LOGIC_NEW);
  if (source.includes(RUNNER_LOGIC_OLD)) return source.replace(RUNNER_LOGIC_OLD, RUNNER_LOGIC_NEW);
  throw new Error("unexpected-format");
}

function replaceRunnerReturn(source) {
  if (source.includes(RUNNER_RETURN_NEW) || source.includes(RUNNER_RETURN_V2_NEW)) return source;
  if (source.includes(RUNNER_RETURN_OLD)) return source.replace(RUNNER_RETURN_OLD, RUNNER_RETURN_NEW);
  if (source.includes(RUNNER_RETURN_V2_OLD)) return source.replace(RUNNER_RETURN_V2_OLD, RUNNER_RETURN_V2_NEW);
  throw new Error("unexpected-format");
}

function replaceSessionLogic(source) {
  if (source.includes(SESSION_NEW) || source.includes(SESSION_V2_NEW) || source.includes(SESSION_V3_NEW)) return source;
  if (source.includes(SESSION_OLD)) return source.replace(SESSION_OLD, SESSION_NEW);
  if (source.includes(SESSION_V2_OLD)) return source.replace(SESSION_V2_OLD, SESSION_V2_NEW);
  if (source.includes(SESSION_V3_OLD)) return source.replace(SESSION_V3_OLD, SESSION_V3_NEW);
  for (const patched of [SESSION_NEW, SESSION_V2_NEW, SESSION_V3_NEW]) {
    const previous = patched.replace(SESSION_MODEL_MATCH, SESSION_PROVIDER_MATCH);
    if (source.includes(previous)) return source.replace(previous, patched);
  }
  throw new Error("unexpected-format");
}

function prepareSources(piDir) {
  const sources = {};
  for (const [name, relative] of Object.entries(FILES)) {
    if (name === "aiTypes" && !fs.existsSync(path.join(piDir, relative))) continue; // 发布包裁掉类型声明，不影响运行时。
    sources[name] = fs.readFileSync(path.join(piDir, relative), "utf8");
  }
  sources.runner = replaceBlock(sources.runner, RUNNER_DECL_OLD, RUNNER_DECL_NEW);
  sources.runner = replaceRunnerLogic(sources.runner);
  sources.runner = replaceRunnerReturn(sources.runner);
  sources.session = replaceSessionLogic(sources.session);
  sources.agent = sources.agent.replace(AGENT_METHOD_LEGACY, AGENT_METHOD_PATCHED);
  sources.agent = replaceBlock(sources.agent, AGENT_METHOD_ANCHOR, AGENT_METHOD_PATCHED);
  for (const [original, patched] of AGENT_CALLS) {
    sources.agent = replaceBlock(sources.agent, original, patched);
  }
  sources.aiIndex = replaceBlock(sources.aiIndex, AI_INDEX_OLD, AI_INDEX_NEW);
  if (sources.aiTypes) sources.aiTypes = replaceBlock(sources.aiTypes, AI_TYPES_OLD, AI_TYPES_NEW);
  return sources;
}

function applyCodexCompactionPatch(piDir) {
  if (typeof piDir !== "string" || !piDir) return { ok: false, reason: "bad dir" };
  let sources;
  try {
    sources = prepareSources(piDir);
  } catch (error) {
    return { ok: false, reason: error && error.code === "ENOENT" ? "missing" : error.message || "read-failed" };
  }
  let applied = false;
  try {
    for (const [name, relative] of Object.entries(FILES)) {
      if (sources[name] === undefined) continue;
      const file = path.join(piDir, relative);
      const current = fs.readFileSync(file, "utf8");
      if (current === sources[name]) continue;
      fs.writeFileSync(file, sources[name]);
      applied = true;
    }
  } catch {
    return { ok: false, reason: "write-failed" };
  }
  return { ok: true, applied };
}

module.exports = { applyCodexCompactionPatch };
