"use strict";

const { applySessionPersistPatch } = require("./pi-session-persist-patch");
const { applyReasoningPatch } = require("./pi-ai-reasoning-patch");
const { applyAbortCompactionPatch } = require("./pi-abort-compaction-patch");
const { applyCodexCompactionPatch } = require("./pi-codex-compaction-patch");
const { applyResponsesSummaryPatch } = require("./pi-responses-summary-patch");
const { applyMinimaxM4Patch } = require("./pi-minimax-m4-patch");

const PATCHES = Object.freeze([
  { name: "session persist", apply: applySessionPersistPatch },
  { name: "reasoning", apply: applyReasoningPatch },
  { name: "abort compaction", apply: applyAbortCompactionPatch },
  { name: "Codex compaction", apply: applyCodexCompactionPatch },
  { name: "responses summary", apply: applyResponsesSummaryPatch },
  { name: "minimax m4 catalog", apply: applyMinimaxM4Patch },
]);

function applyPiRuntimePatches(piDir) {
  return PATCHES.map(({ name, apply }) => ({ name, ...apply(piDir) }));
}

function reportPatchFailures(results, report) {
  for (const result of results) {
    if (!result.ok) report(`${result.name} patch skipped: ${result.reason}`);
  }
  return results;
}

module.exports = { PATCHES, applyPiRuntimePatches, reportPatchFailures };
