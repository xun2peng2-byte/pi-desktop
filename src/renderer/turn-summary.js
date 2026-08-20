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

  function canonicalPath(value) {
    let normalized = pathKey(value).replace(/\/+/g, "/");
    if (!normalized) return "";
    let prefix = "";
    const drive = normalized.match(/^[a-z]:\//);
    if (drive) {
      prefix = drive[0];
      normalized = normalized.slice(prefix.length);
    } else if (normalized.startsWith("/")) {
      prefix = "/";
      normalized = normalized.slice(1);
    }
    const parts = [];
    for (const part of normalized.split("/")) {
      if (!part || part === ".") continue;
      if (part === "..") {
        if (parts.length && parts[parts.length - 1] !== "..") parts.pop();
        else if (!prefix) parts.push(part);
      } else {
        parts.push(part);
      }
    }
    return prefix + parts.join("/");
  }

  function pathInside(file, project) {
    return file === project || file.startsWith(project.endsWith("/") ? project : project + "/");
  }

  function collectChangedProjects(files, cwd, projects) {
    const candidates = [];
    const candidateKeys = new Set();
    for (const project of [cwd, ...(Array.isArray(projects) ? projects : [])]) {
      const key = canonicalPath(project);
      if (!key || candidateKeys.has(key)) continue;
      candidateKeys.add(key);
      candidates.push({ cwd: normalizePath(project), key });
    }
    candidates.sort((a, b) => b.key.length - a.key.length);

    const current = canonicalPath(cwd);
    const found = [];
    const foundKeys = new Set();
    for (const file of files || []) {
      const raw = normalizePath(file && file.path);
      if (!raw) continue;
      const absolute = /^(?:[a-z]:[\\/]|[\\/])/i.test(raw);
      const key = canonicalPath(absolute ? raw : current ? `${current}/${raw}` : "");
      const project = key && candidates.find((candidate) => pathInside(key, candidate.key));
      if (!project || foundKeys.has(project.key)) continue;
      foundKeys.add(project.key);
      found.push(project.cwd);
    }
    return found;
  }

  function textLineCount(text) {
    if (typeof text !== "string" || !text) return 0;
    const lines = text.split(/\r?\n/).length;
    return text.endsWith("\n") ? lines - 1 : lines;
  }

  function diffStats(patch) {
    let add = 0;
    let del = 0;
    for (const line of String(patch || "").split(/\r?\n/)) {
      if (line.startsWith("+++") || line.startsWith("---")) continue;
      if (line.startsWith("+")) add++;
      else if (line.startsWith("-")) del++;
    }
    return { add, del };
  }

  function changedLineRange(file) {
    const diffs = Array.isArray(file && file.diffs) ? file.diffs : [];
    for (const diff of diffs) {
      const match = String(diff).match(/^@@[^+]*\+(\d+)(?:,(\d+))?/m);
      if (!match) continue;
      const startLine = Number(match[1]);
      const count = Math.max(1, Number(match[2] || 1));
      return { startLine, endLine: startLine + count - 1 };
    }
    return { startLine: 1, endLine: 1 };
  }

  function makeDiff(path, before, after, label = "change") {
    const oldLines = typeof before === "string" && before ? before.split(/\r?\n/) : [];
    const newLines = typeof after === "string" && after ? after.split(/\r?\n/) : [];
    if (oldLines.length && before.endsWith("\n")) oldLines.pop();
    if (newLines.length && after.endsWith("\n")) newLines.pop();
    return [
      `--- ${path}`,
      `+++ ${path}`,
      `@@ ${label} @@`,
      ...oldLines.map((line) => `-${line}`),
      ...newLines.map((line) => `+${line}`),
    ].join("\n");
  }

  function parseApplyPatchFileChanges(patch) {
    if (typeof patch !== "string" || !patch) return [];
    const changes = [];
    let current = null;
    const flush = () => {
      if (current && current.path) {
        const oldPath = current.status === "added" ? "/dev/null" : current.fromPath || current.path;
        const newPath = current.status === "deleted" ? "/dev/null" : current.path;
        const body = current.lines.filter((line) => line !== "*** End of File");
        const diff = [`--- ${oldPath}`, `+++ ${newPath}`, ...body].join("\n");
        changes.push({ ...current, ...diffStats(diff), diff });
        delete changes[changes.length - 1].lines;
      }
      current = null;
    };

    for (const line of patch.split(/\r?\n/)) {
      const file = line.match(/^\*\*\* (Add|Delete|Update) File:\s*(.+?)\s*$/);
      if (file) {
        flush();
        current = { path: normalizePath(file[2]), status: PATCH_ACTIONS[file[1]], lines: [] };
        continue;
      }
      const move = line.match(/^\*\*\* Move to:\s*(.+?)\s*$/);
      if (move && current) {
        current = {
          path: normalizePath(move[1]),
          status: "renamed",
          fromPath: current.path,
          lines: current.lines,
        };
        continue;
      }
      if (current && line !== "*** Begin Patch" && line !== "*** End Patch") current.lines.push(line);
    }
    flush();
    return changes;
  }

  function parseApplyPatchChanges(patch) {
    return parseApplyPatchFileChanges(patch).map(({ path, status, fromPath }) => ({
      path,
      status,
      ...(fromPath ? { fromPath } : {}),
    }));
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
        add: (previous && previous.add || 0) + (change.add || 0),
        del: (previous && previous.del || 0) + (change.del || 0),
        diffs: [
          ...(previous && Array.isArray(previous.diffs) ? previous.diffs : []),
          ...(change.diff ? [change.diff] : []),
        ],
        ...(change.fromPath ? { fromPath: normalizePath(change.fromPath) } : previous && previous.fromPath ? { fromPath: previous.fromPath } : {}),
      });
    };

    for (const tool of collectToolBlocks(blocks)) {
      if (tool.status !== "done") continue;
      const args = tool.args && typeof tool.args === "object" ? tool.args : {};
      if (tool.name === "apply_patch") {
        for (const change of parseApplyPatchFileChanges(args.patch)) add(change);
      } else if (tool.name === "edit") {
        const path = args.path || args.file_path || args.filePath;
        const exactPatch = tool.details && typeof tool.details.patch === "string" ? tool.details.patch : "";
        if (exactPatch) {
          add({ path, status: "modified", ...diffStats(exactPatch), diff: exactPatch });
          continue;
        }
        const edits = Array.isArray(args.edits) ? args.edits : [];
        if (!edits.length) {
          add({ path, status: "modified", add: 0, del: 0 });
          continue;
        }
        edits.forEach((edit, index) => {
          const before = typeof edit.oldText === "string" ? edit.oldText : "";
          const after = typeof edit.newText === "string" ? edit.newText : "";
          add({
            path,
            status: "modified",
            add: textLineCount(after),
            del: textLineCount(before),
            diff: makeDiff(path, before, after, `edit ${index + 1}`),
          });
        });
      } else if (tool.name === "write") {
        const path = args.path || args.file_path || args.filePath;
        const content = typeof args.content === "string" ? args.content : "";
        add({
          path,
          status: "modified",
          add: textLineCount(content),
          del: 0,
          diff: makeDiff(path, "", content, "new file"),
        });
      }
    }
    return [...files.values()];
  }

  function collectLatestTurnFiles(blocks) {
    const list = Array.isArray(blocks) ? blocks : [];
    let start = -1;
    for (let i = list.length - 1; i >= 0; i--) {
      if (list[i] && list[i].kind === "user") {
        start = i;
        break;
      }
    }
    const turnBlocks = list.slice(start + 1);
    for (let i = turnBlocks.length - 1; i >= 0; i--) {
      const block = turnBlocks[i];
      if (block && block.kind === "turnFiles") {
        return Array.isArray(block.files) ? block.files : [];
      }
    }
    return collectChangedFiles(turnBlocks);
  }

  return { parseApplyPatchChanges, parseApplyPatchFileChanges, collectChangedFiles, collectLatestTurnFiles, collectChangedProjects, changedLineRange };
});
