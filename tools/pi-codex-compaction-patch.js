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

const SESSION_NEW = `function compactionAppliesToModel(entry, model) {
    const details = entry.details;
    if (details?.kind !== "pi-desktop.codex-remote-compaction") {
        return true;
    }
    return model?.provider === details.provider;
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

const AGENT_METHOD_PATCHED = `${AGENT_METHOD_ANCHOR}
    _reloadRemoteCompactionContext() {
        const hasRemoteCompaction = this.sessionManager.getBranch().some((entry) => entry.type === "compaction" && entry.details?.kind === "pi-desktop.codex-remote-compaction");
        if (hasRemoteCompaction) {
            this.agent.state.messages = this.sessionManager.buildSessionContext().messages;
        }
    }`;

const AGENT_CALLS = [
  [
    "        this.sessionManager.appendModelChange(model.provider, model.id);\n        this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);",
    "        this.sessionManager.appendModelChange(model.provider, model.id);\n        this._reloadRemoteCompactionContext();\n        this.settingsManager.setDefaultModelAndProvider(model.provider, model.id);",
  ],
  [
    "        this.sessionManager.appendModelChange(next.model.provider, next.model.id);\n        this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);",
    "        this.sessionManager.appendModelChange(next.model.provider, next.model.id);\n        this._reloadRemoteCompactionContext();\n        this.settingsManager.setDefaultModelAndProvider(next.model.provider, next.model.id);",
  ],
  [
    "        this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);\n        this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);",
    "        this.sessionManager.appendModelChange(nextModel.provider, nextModel.id);\n        this._reloadRemoteCompactionContext();\n        this.settingsManager.setDefaultModelAndProvider(nextModel.provider, nextModel.id);",
  ],
];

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

function prepareSources(piDir) {
  const sources = {};
  for (const [name, relative] of Object.entries(FILES)) {
    sources[name] = fs.readFileSync(path.join(piDir, relative), "utf8");
  }
  sources.runner = replaceBlock(sources.runner, RUNNER_DECL_OLD, RUNNER_DECL_NEW);
  sources.runner = replaceRunnerLogic(sources.runner);
  sources.runner = replaceBlock(sources.runner, RUNNER_RETURN_OLD, RUNNER_RETURN_NEW);
  sources.session = replaceBlock(sources.session, SESSION_OLD, SESSION_NEW);
  sources.agent = replaceBlock(sources.agent, AGENT_METHOD_ANCHOR, AGENT_METHOD_PATCHED);
  for (const [original, patched] of AGENT_CALLS) {
    sources.agent = replaceBlock(sources.agent, original, patched);
  }
  sources.aiIndex = replaceBlock(sources.aiIndex, AI_INDEX_OLD, AI_INDEX_NEW);
  sources.aiTypes = replaceBlock(sources.aiTypes, AI_TYPES_OLD, AI_TYPES_NEW);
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
