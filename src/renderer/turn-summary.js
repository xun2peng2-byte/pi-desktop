"use strict";

(function initTurnSummary(root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (root) root.PiTurnSummary = api;
})(typeof window !== "undefined" ? window : globalThis, function createTurnSummaryApi() {
  const PATCH_ACTIONS = {
    Add: "added",
    Delete: "deleted",
    Update: "modified",
  };

  function normalizePath(value) {
    return typeof value === "string" ? value.trim() : "";
  }

  function pathKey(value) {
    const normalized = normalizePath(value).replace(/\\/g, "/");
    return /^[a-z]:\//i.test(normalized) ? normalized.toLowerCase() : normalized;
  }

  function parseApplyPatchChanges(patch) {
    if (typeof patch !== "string" || !patch) return [];
    const changes = [];
    let current = null;
    const flush = () => {
      if (current && current.path) changes.push(current);
      current = null;
    };

    for (const line of patch.split(/\r?\n/)) {
      const file = line.match(/^\*\*\* (Add|Delete|Update) File:\s*(.+?)\s*$/);
      if (file) {
        flush();
        current = { path: normalizePath(file[2]), status: PATCH_ACTIONS[file[1]] };
        continue;
      }
      const move = line.match(/^\*\*\* Move to:\s*(.+?)\s*$/);
      if (move && current) {
        current = {
          path: normalizePath(move[1]),
          status: "renamed",
          fromPath: current.path,
        };
      }
    }
    flush();
    return changes;
  }

  function mergeStatus(previous, next) {
    if (!previous) return next;
    if (previous === "added" && next === "modified") return "added";
    if (previous === "deleted" && next === "added") return "modified";
    if (previous === "renamed" && next === "modified") return "renamed";
    return next;
  }

  function collectToolBlocks(blocks) {
    const tools = [];
    const visited = new Set();
    const visit = (block) => {
      if (!block || visited.has(block)) return;
      visited.add(block);
      if (block.kind === "tool") {
        tools.push(block);
        return;
      }
      if (block.kind === "activity" || block.kind === "turnProcess") {
        for (const item of block.items || []) visit(item);
      }
    };
    for (const block of blocks || []) visit(block);
    return tools;
  }

  function collectChangedFiles(blocks) {
    const files = new Map();
    const add = (change) => {
      const path = normalizePath(change && change.path);
      if (!path) return;
      const key = pathKey(path);
      const previous = files.get(key);
      files.set(key, {
        path,
        status: mergeStatus(previous && previous.status, change.status || "modified"),
        ...(change.fromPath ? { fromPath: normalizePath(change.fromPath) } : previous && previous.fromPath ? { fromPath: previous.fromPath } : {}),
      });
    };

    for (const tool of collectToolBlocks(blocks)) {
      if (tool.status !== "done") continue;
      const args = tool.args && typeof tool.args === "object" ? tool.args : {};
      if (tool.name === "apply_patch") {
        for (const change of parseApplyPatchChanges(args.patch)) add(change);
      } else if (tool.name === "edit" || tool.name === "write") {
        add({ path: args.path || args.file_path || args.filePath, status: "modified" });
      }
    }
    return [...files.values()];
  }

  return { parseApplyPatchChanges, collectChangedFiles };
});
