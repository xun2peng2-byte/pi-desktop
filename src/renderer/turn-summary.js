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

  function structuredToolChanges(tool, args) {
    const details = tool.details || {};
    const changes = Array.isArray(details.changes) && details.changes.length ? details.changes : args.changes;
    if (Array.isArray(changes) && changes.length) {
      const structured = changes.flatMap((change) => {
        if (!change || typeof change !== "object") return [];
        const path = change.path || change.filePath;
        if (!path) return [];
        const kind = String(change.kind && typeof change.kind === "object" ? change.kind.type : change.kind || change.type || "").toLowerCase();
        const diff = change.diff || change.patch || "";
        return [{ path, status: /add|create/.test(kind) ? "added" : /delete|remove/.test(kind) ? "deleted" : "modified", ...diffStats(diff), diff }];
      });
      // apply_patch 的 details.changes 只有类型和路径，行数与 diff 需从原补丁按文件补齐。
      if (!structured.some((change) => !change.diff)) return structured;
      const parsed = patchFileChanges(details.patch || args.patch, args);
      if (!parsed.length) return structured;
      const byPath = new Map();
      for (const file of parsed) {
        for (const key of [file.path, file.fromPath]) {
          const normalized = key && canonicalPath(normalizePath(key));
          if (normalized && !byPath.has(normalized)) byPath.set(normalized, file);
        }
      }
      return structured.map((change) => {
        if (change.diff) return change;
        const file = byPath.get(canonicalPath(normalizePath(change.path)));
        return file ? { ...change, add: file.add, del: file.del, diff: file.diff } : change;
      });
    }
    return patchFileChanges(details.patch || args.patch, args);
  }

  function patchFileChanges(patch, args) {
    if (typeof patch !== "string" || !patch) return [];
    const native = parseApplyPatchFileChanges(patch);
    if (native.length) return native;
    const files = [];
    let lines = [];
    let before = "";
    let after = "";
    const cleanPath = (value) => value.replace(/\t.*$/, "").replace(/^[ab]\//, "");
    const flush = () => {
      const path = after === "/dev/null" ? before : after;
      if (path) {
        const diff = lines.join("\n");
        files.push({ path, status: after === "/dev/null" ? "deleted" : before === "/dev/null" ? "added" : "modified", ...diffStats(diff), diff });
      }
      lines = []; before = ""; after = "";
    };
    for (const line of patch.split(/\r?\n/)) {
      if (line.startsWith("diff --git ") || line.startsWith("--- ") && after) flush();
      if (line.startsWith("--- ")) before = cleanPath(line.slice(4));
      if (line.startsWith("+++ ")) after = cleanPath(line.slice(4));
      lines.push(line);
    }
    flush();
    if (!files.length && (args.path || args.file_path || args.filePath || args.Path)) {
      files.push({ path: args.path || args.file_path || args.filePath || args.Path, status: "modified", ...diffStats(patch), diff: patch });
    }
    return files;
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
    const callIds = new Set();
    const visit = (block) => {
      if (!block || visited.has(block)) return;
      visited.add(block);
      if (block.kind === "tool") {
        if (!block.toolCallId || !callIds.has(block.toolCallId)) tools.push(block);
        if (block.toolCallId) callIds.add(block.toolCallId);
        for (const item of block.nestedTools || []) visit(item);
        return;
      }
      if (block.kind === "activity" || block.kind === "turnProcess") {
        for (const item of block.items || []) visit(item);
      }
    };
    for (const block of blocks || []) visit(block);
    return tools;
  }

  function mergeChangedFiles(changes, cwd = "") {
    const files = new Map();
    for (const change of changes || []) {
      const path = normalizePath(change && change.path);
      if (!path) continue;
      const absolute = /^(?:[a-z]:[\\/]|[\\/])/i.test(path);
      const key = canonicalPath(cwd && !absolute ? `${cwd}/${path}` : path);
      const previous = files.get(key);
      const statsKnown = (previous ? previous.statsKnown !== false : false) || change.statsKnown !== false;
      files.set(key, {
        path,
        status: mergeStatus(previous && previous.status, change.status || "modified"),
        add: (previous && previous.add || 0) + (change.add || 0),
        del: (previous && previous.del || 0) + (change.del || 0),
        diffs: [
          ...(previous && Array.isArray(previous.diffs) ? previous.diffs : []),
          ...(Array.isArray(change.diffs) ? change.diffs : []),
          ...(change.diff ? [change.diff] : []),
        ],
        ...(statsKnown ? {} : { statsKnown: false }),
        ...(change.fromPath ? { fromPath: normalizePath(change.fromPath) } : previous && previous.fromPath ? { fromPath: previous.fromPath } : {}),
      });
    }
    return [...files.values()];
  }

  function collectChangedFiles(blocks, cwd = "") {
    const changes = [];
    const add = (change) => changes.push(change);

    for (const tool of collectToolBlocks(blocks)) {
      if (tool.status !== "done" || tool.cancelled) continue;
      const args = tool.args && typeof tool.args === "object" ? tool.args : {};
      const structured = ["edit", "write", "apply_patch"].includes(tool.name) ? structuredToolChanges(tool, args) : [];
      if (structured.length) {
        structured.forEach(add);
      } else if (tool.name === "apply_patch") {
        continue;
      } else if (tool.name === "edit") {
        const path = args.path || args.file_path || args.filePath || args.Path;
        const exactPatch = tool.details && typeof tool.details.patch === "string" ? tool.details.patch : args.patch || "";
        if (exactPatch) {
          add({ path, status: "modified", ...diffStats(exactPatch), diff: exactPatch });
          continue;
        }
        const rawEdits = Array.isArray(args.edits) ? args.edits
          : Array.isArray(args.Edits) ? args.Edits
            : typeof args.oldText === "string" || typeof args.old_string === "string" || typeof args.Target === "string"
              ? [{
                oldText: args.oldText ?? args.old_string ?? args.Target,
                newText: args.newText ?? args.new_string ?? args.Replacement,
              }] : [];
        const edits = rawEdits
          .filter((edit) => edit && typeof edit === "object")
          .map((edit) => {
            const hasBefore = typeof edit.oldText === "string" || typeof edit.old_string === "string" || typeof edit.Target === "string";
            const hasAfter = typeof edit.newText === "string" || typeof edit.new_string === "string" || typeof edit.Replacement === "string";
            if (!hasBefore && !hasAfter) return null;
            return {
              before: typeof edit.oldText === "string" ? edit.oldText
                : typeof edit.old_string === "string" ? edit.old_string
                  : typeof edit.Target === "string" ? edit.Target : "",
              after: typeof edit.newText === "string" ? edit.newText
                : typeof edit.new_string === "string" ? edit.new_string
                  : typeof edit.Replacement === "string" ? edit.Replacement : "",
            };
          })
          .filter(Boolean);
        if (!edits.length) {
          add({ path, status: "modified", add: 0, del: 0, statsKnown: false });
          continue;
        }
        edits.forEach((edit, index) => {
          add({
            path,
            status: "modified",
            add: textLineCount(edit.after),
            del: textLineCount(edit.before),
            diff: makeDiff(path, edit.before, edit.after, `edit ${index + 1}`),
          });
        });
      } else if (tool.name === "write") {
        const path = args.path || args.file_path || args.filePath || args.Path;
        const hasContent = typeof args.content === "string" || typeof args.Content === "string";
        if (!hasContent) {
          add({ path, status: "modified", add: 0, del: 0, statsKnown: false });
          continue;
        }
        const content = typeof args.content === "string" ? args.content : args.Content;
        add({
          path,
          status: "modified",
          add: textLineCount(content),
          del: 0,
          diff: makeDiff(path, "", content, "new file"),
        });
      }
    }
    return mergeChangedFiles(changes, cwd);
  }

  function outputKey(raw, cwd) {
    let value = normalizePath(raw).replace(/(?:#L\d+(?:-L\d+)?|:\d+(?::\d+)?)$/i, "");
    if (!value || /^[\\/]{2}|[\x00-\x1f]/.test(value)) return "";
    if (/^file:\/\/(?:localhost)?\/(?!\/)/i.test(value)) value = value.replace(/^file:\/\/(?:localhost)?/i, "");
    if (/^[a-z][\w+.-]*:/i.test(value) && !/^[a-z]:[\\/]/i.test(value)) return "";
    try { value = decodeURIComponent(value); } catch { /* 文件名可能包含字面的百分号 */ }
    value = value.replace(/^\/([a-z]:[\\/])/i, "$1");
    return canonicalPath(cwd && !/^(?:[a-z]:[\\/]|[\\/])/i.test(value) ? `${cwd}/${value}` : value);
  }

  const OUTPUT_FILE = /\.(?:md|txt|pdf|csv|tsv|json|xlsx?|pptx?|docx?|html?|png|jpe?g|gif|svg|webp|mp4|webm|wav|mp3|zip|7z)$/i;
  // 只汇总有明确来源的产物，不从命令输出、目录列表或读取记录猜测文件。
  function collectTurnOutputs({ blocks, files, progress, delivered, cwd }) {
    const excluded = new Set(delivered.map((path) => outputKey(path, cwd)));
    const outputs = new Map();
    const add = (path, label) => {
      const key = outputKey(path, cwd);
      if (!key || excluded.has(key)) return;
      const name = path.split(/[\\/]/).pop();
      if (!name || outputs.has(key)) return;
      outputs.set(key, { path, label: label && label !== path ? label : name });
    };
    for (const file of files) {
      if (file.status === "deleted") excluded.add(outputKey(file.path, cwd));
      if (file.fromPath) excluded.add(outputKey(file.fromPath, cwd));
    }
    for (const link of progress) {
      if (link.image || OUTPUT_FILE.test(link.path)) {
        add(link.path, link.label);
      }
    }
    for (const tool of collectToolBlocks(blocks)) {
      if (tool.status !== "done" || tool.cancelled || !["browser", "window_debug"].includes(tool.name)) continue;
      const details = tool.details || {};
      if (details.action !== "trace_start") add(details.artifactPath);
      if (Array.isArray(details.result?.artifacts)) {
        for (const item of details.result.artifacts) add(item?.path);
      }
    }
    for (const file of files) {
      if (OUTPUT_FILE.test(file.path) && /(?:^|[\\/])(?:outputs?|artifacts|screenshots|reports|backups)[\\/]/i.test(file.path)) add(file.path);
    }
    return [...outputs.values()];
  }

  const toolFileChangeCache = typeof WeakMap === "function" ? new WeakMap() : null;

  /** 按工具调用保留修改记录，完整历史与实时消息可按 ID 合并而不重复计数。 */
  function collectFileChangeRecords(blocks) {
    const out = [];
    for (const tool of collectToolBlocks(blocks)) {
      if (tool.status !== "done" || tool.cancelled) continue;
      if (!["edit", "write", "apply_patch"].includes(tool.name)) continue;
      let files = null;
      const cached = toolFileChangeCache && toolFileChangeCache.get(tool);
      if (cached && cached.status === tool.status && cached.cancelled === !!tool.cancelled
        && cached.args === tool.args && cached.details === tool.details) {
        files = cached.files;
      } else {
        // 子工具由遍历单独处理，避免在父工具记录里重复累计。
        files = collectChangedFiles([{ ...tool, nestedTools: [] }]);
        if (toolFileChangeCache) {
          toolFileChangeCache.set(tool, {
            status: tool.status,
            cancelled: !!tool.cancelled,
            args: tool.args,
            details: tool.details,
            files,
          });
        }
      }
      if (files.length) out.push({ toolCallId: tool.toolCallId || null, files });
    }
    return out;
  }

  function createFileChangeCollector() {
    const calls = new Map();
    const records = new Map();
    return {
      needsResult: (id) => calls.has(id),
      accept(message) {
        if (!message) return;
        if (message.role === "toolResult" && Array.isArray(message.nestedCalls && message.nestedCalls.calls)) {
          for (const call of message.nestedCalls.calls) {
            if (!call || !call.id || call.status === "error" || call.status === "unfinished") continue;
            const files = collectChangedFiles([{ kind: "tool", name: call.name, args: call.arguments, status: "done" }]);
            if (files.length) records.set(call.id, { toolCallId: call.id, files });
          }
        }
        if (message.role === "assistant" && Array.isArray(message.content)) {
          for (const call of message.content) {
            if (call && call.type === "toolCall" && ["edit", "write", "apply_patch"].includes(call.name)) calls.set(call.id, call);
          }
        } else if (message.role === "toolResult" && calls.has(message.toolCallId)) {
          const call = calls.get(message.toolCallId);
          calls.delete(message.toolCallId);
          if (message.isError || message.cancelled || message.details && (message.details.error || message.details.cancelled)) return;
          const files = collectChangedFiles([{
            kind: "tool", name: call.name, args: call.arguments, details: message.details, status: "done",
          }]);
          if (files.length) records.set(message.toolCallId, { toolCallId: message.toolCallId, files });
        }
      },
      records: () => [...records.values()],
    };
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

  return { parseApplyPatchChanges, parseApplyPatchFileChanges, collectChangedFiles, collectLatestTurnFiles, collectChangedProjects, changedLineRange,
    mergeChangedFiles, collectFileChangeRecords, createFileChangeCollector, collectTurnOutputs };
});
