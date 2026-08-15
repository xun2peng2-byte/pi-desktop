"use strict";

const crypto = require("node:crypto");
const fsPromises = require("node:fs/promises");
const path = require("node:path");
const { TextDecoder } = require("node:util");

const MAX_PATCH_BYTES = 8 * 1024 * 1024;
const MAX_OPERATIONS = 1000;
const MAX_PATH_BYTES = 4096;
const UTF8_BOM = Buffer.from([0xef, 0xbb, 0xbf]);
const TRANSIENT_FS_ERRORS = new Set(["EBUSY", "EACCES", "EPERM"]);
const WINDOWS_RESERVED_NAME = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

const MARKERS = {
  begin: "*** Begin Patch",
  end: "*** End Patch",
  add: "*** Add File:",
  delete: "*** Delete File:",
  update: "*** Update File:",
  move: "*** Move to:",
  eof: "*** End of File",
  environment: "*** Environment ID:",
};

class PatchError extends Error {
  constructor(message, options = {}) {
    const suffix = Number.isInteger(options.line) ? ` (line ${options.line})` : "";
    super(`${message}${suffix}`);
    this.name = "PatchError";
    this.code = options.code || "PATCH_ERROR";
    this.line = options.line;
  }
}

function patchError(message, line, code) {
  throw new PatchError(message, { line, code });
}

function markerValue(line, marker) {
  if (!line.startsWith(marker)) return null;
  const value = line.slice(marker.length).trim();
  return value || null;
}

function isFileHeader(line) {
  return line === MARKERS.end ||
    line.startsWith(MARKERS.add) ||
    line.startsWith(MARKERS.delete) ||
    line.startsWith(MARKERS.update);
}

function ensureNonEmptyUpdate(update, line) {
  if (update.chunks.length === 0) {
    patchError(`Update hunk for '${update.path}' is empty`, update.line, "EMPTY_UPDATE");
  }
  const last = update.chunks[update.chunks.length - 1];
  if (last.oldLines.length === 0 && last.newLines.length === 0) {
    patchError(`Update chunk for '${update.path}' has no lines`, line, "EMPTY_CHUNK");
  }
}

/** Parse the Codex *** Begin Patch protocol without touching the filesystem. */
function parsePatch(patch) {
  if (typeof patch !== "string") {
    throw new PatchError("Patch must be a string", { code: "INVALID_INPUT" });
  }
  const byteLength = Buffer.byteLength(patch, "utf8");
  if (byteLength > MAX_PATCH_BYTES) {
    throw new PatchError(`Patch exceeds the ${MAX_PATCH_BYTES}-byte limit`, { code: "PATCH_TOO_LARGE" });
  }

  let source = patch.charCodeAt(0) === 0xfeff ? patch.slice(1) : patch;
  const rawLines = source.split("\n").map((text, index) => ({
    text: text.endsWith("\r") ? text.slice(0, -1) : text,
    number: index + 1,
  }));
  let firstLine = 0;
  let lastLine = rawLines.length - 1;
  while (firstLine <= lastLine && rawLines[firstLine].text.trim() === "") firstLine += 1;
  while (lastLine >= firstLine && rawLines[lastLine].text.trim() === "") lastLine -= 1;

  if (firstLine > lastLine || rawLines[firstLine].text.trim() !== MARKERS.begin) {
    throw new PatchError(`The first line must be '${MARKERS.begin}'`, { code: "MISSING_BEGIN" });
  }

  const hunks = [];
  let current = null;
  let currentChunk = null;
  let environmentId = null;
  let ended = false;

  const finishCurrent = (line) => {
    if (current?.type === "update") ensureNonEmptyUpdate(current, line);
    current = null;
    currentChunk = null;
  };

  const beginHunk = (type, rawPath, line) => {
    if (!rawPath) patchError(`${type} file header requires a path`, line, "MISSING_PATH");
    if (hunks.length >= MAX_OPERATIONS) {
      patchError(`Patch exceeds the ${MAX_OPERATIONS}-operation limit`, line, "TOO_MANY_OPERATIONS");
    }
    if (Buffer.byteLength(rawPath, "utf8") > MAX_PATH_BYTES) {
      patchError(`Path exceeds the ${MAX_PATH_BYTES}-byte limit`, line, "PATH_TOO_LONG");
    }
    current = type === "update"
      ? { type, path: rawPath, movePath: null, chunks: [], line }
      : type === "add"
        ? { type, path: rawPath, lines: [], line }
        : { type, path: rawPath, line };
    hunks.push(current);
  };

  for (let index = firstLine + 1; index <= lastLine; index++) {
    const { text: line, number: lineNumber } = rawLines[index];
    if (ended) {
      if (line.trim() !== "") patchError(`Content is not allowed after '${MARKERS.end}'`, lineNumber, "TRAILING_CONTENT");
      continue;
    }

    // Codex also accepts a whitespace-padded closing marker when it is the
    // final non-empty line, while preserving indented marker text elsewhere.
    if (index === lastLine && line.trim() === MARKERS.end) {
      finishCurrent(lineNumber);
      ended = true;
      continue;
    }

    // Header lines inside update hunks retain leading whitespace so a context line
    // such as " *** Update File: text" cannot accidentally start a new operation.
    const headerLine = current?.type === "update" ? line.trimEnd() : line.trim();
    if (isFileHeader(headerLine)) {
      finishCurrent(lineNumber);
      if (headerLine === MARKERS.end) {
        ended = true;
        continue;
      }
      const addPath = markerValue(headerLine, MARKERS.add);
      const deletePath = markerValue(headerLine, MARKERS.delete);
      const updatePath = markerValue(headerLine, MARKERS.update);
      if (addPath !== null) beginHunk("add", addPath, lineNumber);
      else if (deletePath !== null) beginHunk("delete", deletePath, lineNumber);
      else if (updatePath !== null) beginHunk("update", updatePath, lineNumber);
      else patchError(`File header requires a non-empty path`, lineNumber, "MISSING_PATH");
      continue;
    }

    if (!current) {
      const trimmed = line.trim();
      const environment = markerValue(trimmed, MARKERS.environment);
      if (environment !== null) {
        if (environmentId !== null) patchError("Environment ID may only be specified once", lineNumber, "DUPLICATE_ENVIRONMENT");
        environmentId = environment;
        continue;
      }
      patchError(`Expected an Add File, Delete File, or Update File header`, lineNumber, "INVALID_HEADER");
    }

    if (current.type === "add") {
      if (!line.startsWith("+")) {
        patchError(`Every line in an Add File hunk must start with '+'`, lineNumber, "INVALID_ADD_LINE");
      }
      current.lines.push(line.slice(1));
      continue;
    }

    if (current.type === "delete") {
      patchError(`Delete File hunks cannot contain body lines`, lineNumber, "INVALID_DELETE_LINE");
    }

    const updateLine = line.trimEnd();
    if (current.chunks.length === 0 && current.movePath === null && updateLine.startsWith(MARKERS.move)) {
      const movePath = markerValue(updateLine, MARKERS.move);
      if (!movePath) patchError("Move to header requires a path", lineNumber, "MISSING_MOVE_PATH");
      current.movePath = movePath;
      continue;
    }

    if (updateLine === "@@" || updateLine.startsWith("@@ ")) {
      if (currentChunk && currentChunk.oldLines.length === 0 && currentChunk.newLines.length === 0) {
        patchError(`Update chunk for '${current.path}' has no lines`, lineNumber, "EMPTY_CHUNK");
      }
      currentChunk = {
        context: updateLine === "@@" ? null : updateLine.slice(3),
        oldLines: [],
        newLines: [],
        eof: false,
        line: lineNumber,
      };
      current.chunks.push(currentChunk);
      continue;
    }

    if (updateLine === MARKERS.eof) {
      if (!currentChunk || (currentChunk.oldLines.length === 0 && currentChunk.newLines.length === 0)) {
        patchError("End of File must follow a non-empty update chunk", lineNumber, "INVALID_EOF");
      }
      currentChunk.eof = true;
      continue;
    }

    if (currentChunk?.eof) {
      if (updateLine === "") continue;
      patchError("Only a new @@ chunk may follow End of File", lineNumber, "CONTENT_AFTER_EOF");
    }

    if (!currentChunk) {
      currentChunk = { context: null, oldLines: [], newLines: [], eof: false, line: lineNumber };
      current.chunks.push(currentChunk);
    }

    if (line === "") {
      currentChunk.oldLines.push("");
      currentChunk.newLines.push("");
    } else if (line.startsWith(" ")) {
      currentChunk.oldLines.push(line.slice(1));
      currentChunk.newLines.push(line.slice(1));
    } else if (line.startsWith("+")) {
      currentChunk.newLines.push(line.slice(1));
    } else if (line.startsWith("-")) {
      currentChunk.oldLines.push(line.slice(1));
    } else {
      patchError(`Update lines must start with ' ', '+', or '-'`, lineNumber, "INVALID_UPDATE_LINE");
    }
  }

  if (!ended) {
    throw new PatchError(`The last line must be '${MARKERS.end}'`, { code: "MISSING_END" });
  }
  if (hunks.length === 0) {
    throw new PatchError("Patch contains no file operations", { code: "EMPTY_PATCH" });
  }

  return { hunks, environmentId, byteLength };
}

function portableSegments(rawPath) {
  return rawPath.replace(/\\/g, "/").split("/");
}

function validateRelativePath(rawPath) {
  if (typeof rawPath !== "string" || rawPath.trim() === "") {
    throw new PatchError("Patch paths must not be empty", { code: "MISSING_PATH" });
  }
  if (Buffer.byteLength(rawPath, "utf8") > MAX_PATH_BYTES) {
    throw new PatchError(`Path exceeds the ${MAX_PATH_BYTES}-byte limit`, { code: "PATH_TOO_LONG" });
  }
  if (rawPath.includes("\0") || path.isAbsolute(rawPath) || path.win32.isAbsolute(rawPath) || path.posix.isAbsolute(rawPath)) {
    throw new PatchError(`Patch path must be relative to the project root: ${rawPath}`, { code: "UNSAFE_PATH" });
  }
  const segments = portableSegments(rawPath);
  if (segments.some((segment) => segment === "..")) {
    throw new PatchError(`Patch path escapes the project root: ${rawPath}`, { code: "UNSAFE_PATH" });
  }
  if (segments.some((segment) => segment.includes(":"))) {
    throw new PatchError(`Patch path contains an unsupported ':' segment: ${rawPath}`, { code: "UNSAFE_PATH" });
  }
  const cleaned = segments.filter((segment) => segment !== "" && segment !== ".");
  if (cleaned.length === 0) {
    throw new PatchError(`Patch path must name a file: ${rawPath}`, { code: "UNSAFE_PATH" });
  }
  if (cleaned.some((segment) => /[<>"|?*\u0000-\u001f]/.test(segment) || /[ .]$/.test(segment) || WINDOWS_RESERVED_NAME.test(segment))) {
    throw new PatchError(`Patch path is not portable across supported platforms: ${rawPath}`, { code: "UNSAFE_PATH" });
  }
  return cleaned;
}

function resolveSafePath(root, rawPath) {
  const segments = validateRelativePath(rawPath);
  const absolutePath = path.resolve(root, ...segments);
  const relative = path.relative(root, absolutePath);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new PatchError(`Patch path escapes the project root: ${rawPath}`, { code: "UNSAFE_PATH" });
  }
  return { absolutePath, relativePath: relative.split(path.sep).join("/") };
}

function pathKey(absolutePath) {
  return process.platform === "win32" ? absolutePath.toLowerCase() : absolutePath;
}

function collectPatchPaths(parsed, cwd) {
  const root = path.resolve(cwd);
  const byKey = new Map();
  for (const hunk of parsed.hunks) {
    for (const rawPath of hunk.movePath ? [hunk.path, hunk.movePath] : [hunk.path]) {
      const resolved = resolveSafePath(root, rawPath);
      byKey.set(pathKey(resolved.absolutePath), resolved.absolutePath);
    }
  }
  return [...byKey.values()].sort((a, b) => pathKey(a).localeCompare(pathKey(b)));
}

function isMissingError(error) {
  return error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function isDirectoryExistsError(error) {
  return error && error.code === "EEXIST";
}

async function assertNoSymlink(root, absolutePath, fs = fsPromises) {
  const relative = path.relative(root, absolutePath);
  let cursor = root;
  const segments = relative.split(path.sep).filter(Boolean);
  for (let index = 0; index < segments.length; index++) {
    cursor = path.join(cursor, segments[index]);
    let stat;
    try {
      stat = await fs.lstat(cursor);
    } catch (error) {
      if (isMissingError(error)) return;
      throw error;
    }
    if (stat.isSymbolicLink()) {
      throw new PatchError(`Patch paths may not traverse symbolic links: ${cursor}`, { code: "SYMLINK_PATH" });
    }
    if (index < segments.length - 1 && !stat.isDirectory()) {
      throw new PatchError(`A parent path is not a directory: ${cursor}`, { code: "INVALID_PARENT" });
    }
  }
}

function fingerprint(stat) {
  return {
    dev: stat.dev,
    ino: stat.ino,
    size: stat.size,
    mtimeMs: stat.mtimeMs,
    ctimeMs: stat.ctimeMs,
    mode: stat.mode,
  };
}

function sameFingerprint(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.ctimeMs === right.ctimeMs && left.mode === right.mode;
}

// Renaming can update ctime on Windows even though the same file was moved.
function sameRenamedFingerprint(left, right) {
  return left.dev === right.dev && left.ino === right.ino && left.size === right.size &&
    left.mtimeMs === right.mtimeMs && left.mode === right.mode;
}

function decodeTextFile(buffer, displayPath) {
  const bom = buffer.length >= 3 && buffer.subarray(0, 3).equals(UTF8_BOM);
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bom ? buffer.subarray(3) : buffer);
  } catch {
    throw new PatchError(`Cannot update non-UTF-8 file: ${displayPath}`, { code: "NON_UTF8_FILE" });
  }

  let crlf = 0;
  let lf = 0;
  let cr = 0;
  for (let index = 0; index < text.length; index++) {
    if (text.charCodeAt(index) === 13) {
      if (text.charCodeAt(index + 1) === 10) {
        crlf++;
        index++;
      } else {
        cr++;
      }
    } else if (text.charCodeAt(index) === 10) {
      lf++;
    }
  }
  const eol = crlf >= lf && crlf >= cr && crlf > 0 ? "\r\n" : cr > lf && cr > 0 ? "\r" : "\n";
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const finalNewline = normalized.endsWith("\n");
  const lines = normalized.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  return { lines, eol, bom, finalNewline };
}

function encodeTextFile(lines, metadata) {
  const trailingEol = lines.length > 0 && metadata.finalNewline ? metadata.eol : "";
  const text = `${lines.join(metadata.eol)}${trailingEol}`;
  const body = Buffer.from(text, "utf8");
  return metadata.bom ? Buffer.concat([UTF8_BOM, body]) : body;
}

function normalizeUnicodeContext(value) {
  return value
    .trim()
    .replace(/[\u2010-\u2015\u2212]/g, "-")
    .replace(/[\u2018-\u201b]/g, "'")
    .replace(/[\u201c-\u201f]/g, '"')
    .replace(/[\u00a0\u2002-\u200a\u202f\u205f\u3000]/g, " ");
}

const MATCH_MODES = [
  { name: "exact", normalize: (value) => value },
  { name: "rstrip", normalize: (value) => value.trimEnd() },
  { name: "trim", normalize: (value) => value.trim() },
  { name: "unicode", normalize: normalizeUnicodeContext },
];

function lowerBound(values, target) {
  let low = 0;
  let high = values.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (values[middle] < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

class LineMatcher {
  constructor(lines) {
    this.lines = lines;
    this.indexes = new Map();
  }

  indexFor(mode) {
    let index = this.indexes.get(mode.name);
    if (index) return index;
    index = new Map();
    for (let lineIndex = 0; lineIndex < this.lines.length; lineIndex++) {
      const key = mode.normalize(this.lines[lineIndex]);
      const positions = index.get(key);
      if (positions) positions.push(lineIndex);
      else index.set(key, [lineIndex]);
    }
    this.indexes.set(mode.name, index);
    return index;
  }

  seek(pattern, start, eof = false) {
    if (pattern.length === 0) return { index: start, mode: "exact" };
    if (pattern.length > this.lines.length) return null;
    const maxStart = this.lines.length - pattern.length;
    const minimum = eof ? maxStart : Math.max(0, start);
    if (minimum > maxStart) return null;

    for (const mode of MATCH_MODES) {
      const normalizedPattern = pattern.map(mode.normalize);
      const positions = this.indexFor(mode).get(normalizedPattern[0]);
      if (!positions) continue;
      let candidateOffset = lowerBound(positions, minimum);
      while (candidateOffset < positions.length) {
        const candidate = positions[candidateOffset++];
        if (candidate > maxStart) break;
        let matches = true;
        for (let patternIndex = 1; patternIndex < normalizedPattern.length; patternIndex++) {
          if (mode.normalize(this.lines[candidate + patternIndex]) !== normalizedPattern[patternIndex]) {
            matches = false;
            break;
          }
        }
        if (matches) return { index: candidate, mode: mode.name };
        if (eof) break;
      }
    }
    return null;
  }
}

function chunkPreview(chunk) {
  const source = chunk.oldLines.length > 0 ? chunk.oldLines : chunk.newLines;
  const preview = source.slice(0, 3).join("\n");
  return preview.length > 180 ? `${preview.slice(0, 177)}...` : preview;
}

function applyUpdateChunks(lines, chunks, displayPath) {
  const matcher = new LineMatcher(lines);
  const replacements = [];
  let lineIndex = 0;
  let fuzzyMatches = 0;

  for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex++) {
    const chunk = chunks[chunkIndex];
    if (chunk.context !== null) {
      const contextMatch = matcher.seek([chunk.context], lineIndex, false);
      if (!contextMatch) {
        throw new PatchError(`Could not find @@ context '${chunk.context}' in ${displayPath}`, {
          line: chunk.line,
          code: "CONTEXT_NOT_FOUND",
        });
      }
      lineIndex = contextMatch.index + 1;
      if (contextMatch.mode !== "exact") fuzzyMatches++;
    }

    if (chunk.oldLines.length === 0) {
      replacements.push({
        start: chunk.eof ? lines.length : lineIndex,
        oldLength: 0,
        newLines: chunk.newLines,
        order: chunkIndex,
      });
      continue;
    }

    const match = matcher.seek(chunk.oldLines, lineIndex, chunk.eof);
    if (!match) {
      throw new PatchError(`Could not find expected context in ${displayPath}:\n${chunkPreview(chunk)}`, {
        line: chunk.line,
        code: "CONTEXT_NOT_FOUND",
      });
    }
    if (match.mode !== "exact") fuzzyMatches++;
    replacements.push({
      start: match.index,
      oldLength: chunk.oldLines.length,
      newLines: chunk.newLines,
      order: chunkIndex,
    });
    lineIndex = match.index + chunk.oldLines.length;
  }

  replacements.sort((left, right) => left.start - right.start || left.order - right.order);
  const output = [];
  let cursor = 0;
  const appendRange = (source, start, end) => {
    for (let index = start; index < end; index++) output.push(source[index]);
  };
  for (const replacement of replacements) {
    if (replacement.start < cursor) {
      throw new PatchError(`Overlapping update chunks in ${displayPath}`, { code: "OVERLAPPING_CHUNKS" });
    }
    appendRange(lines, cursor, replacement.start);
    appendRange(replacement.newLines, 0, replacement.newLines.length);
    cursor = replacement.start + replacement.oldLength;
  }
  appendRange(lines, cursor, lines.length);
  return { lines: output, fuzzyMatches };
}

function cloneState(state) {
  return state.exists
    ? { exists: true, buffer: state.buffer, mode: state.mode }
    : { exists: false, buffer: null, mode: null };
}

function statesEqual(left, right) {
  if (left.exists !== right.exists) return false;
  if (!left.exists) return true;
  return left.mode === right.mode && left.buffer.equals(right.buffer);
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw new PatchError("Patch application aborted", { code: "ABORTED" });
}

async function buildPatchPlan(parsed, cwd, options = {}) {
  const fs = options.fs || fsPromises;
  const signal = options.signal;
  throwIfAborted(signal);

  const requestedRoot = path.resolve(cwd);
  let root;
  try {
    root = await fs.realpath(requestedRoot);
  } catch (error) {
    throw new PatchError(`Cannot resolve project root '${requestedRoot}': ${error.message}`, { code: "INVALID_ROOT" });
  }
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory()) throw new PatchError(`Project root is not a directory: ${root}`, { code: "INVALID_ROOT" });

  const records = new Map();
  let bytesRead = 0;
  let fuzzyMatches = 0;
  const operations = [];

  const getRecord = async (rawPath) => {
    const resolved = resolveSafePath(root, rawPath);
    const key = pathKey(resolved.absolutePath);
    let record = records.get(key);
    if (record) return record;

    await assertNoSymlink(root, resolved.absolutePath, fs);
    let stat;
    let buffer;
    try {
      stat = await fs.lstat(resolved.absolutePath);
      if (stat.isSymbolicLink()) {
        throw new PatchError(`Patch target may not be a symbolic link: ${resolved.relativePath}`, { code: "SYMLINK_PATH" });
      }
      if (!stat.isFile()) {
        throw new PatchError(`Patch target is not a regular file: ${resolved.relativePath}`, { code: "NOT_A_FILE" });
      }
      buffer = await fs.readFile(resolved.absolutePath);
      const statAfterRead = await fs.lstat(resolved.absolutePath);
      if (!sameFingerprint(fingerprint(stat), fingerprint(statAfterRead))) {
        throw new PatchError(`File changed while it was being read: ${resolved.relativePath}`, { code: "CONCURRENT_MODIFICATION" });
      }
      stat = statAfterRead;
      bytesRead += buffer.length;
    } catch (error) {
      if (!isMissingError(error)) throw error;
      stat = null;
      buffer = null;
    }

    const original = stat
      ? { exists: true, buffer, mode: stat.mode & 0o777, fingerprint: fingerprint(stat) }
      : { exists: false, buffer: null, mode: null, fingerprint: null };
    record = {
      absolutePath: resolved.absolutePath,
      relativePath: resolved.relativePath,
      original,
      current: cloneState(original),
    };
    records.set(key, record);
    return record;
  };

  for (const hunk of parsed.hunks) {
    throwIfAborted(signal);
    const source = await getRecord(hunk.path);

    if (hunk.type === "add") {
      const contents = hunk.lines.length === 0 ? Buffer.alloc(0) : Buffer.from(`${hunk.lines.join("\n")}\n`, "utf8");
      source.current = {
        exists: true,
        buffer: contents,
        mode: source.current.exists ? source.current.mode : (0o666 & ~process.umask()),
      };
      operations.push({ type: "add", path: source.relativePath });
      continue;
    }

    if (hunk.type === "delete") {
      if (!source.current.exists) {
        throw new PatchError(`Cannot delete missing file: ${source.relativePath}`, { line: hunk.line, code: "MISSING_FILE" });
      }
      source.current = { exists: false, buffer: null, mode: null };
      operations.push({ type: "delete", path: source.relativePath });
      continue;
    }

    if (!source.current.exists) {
      throw new PatchError(`Cannot update missing file: ${source.relativePath}`, { line: hunk.line, code: "MISSING_FILE" });
    }
    const textFile = decodeTextFile(source.current.buffer, source.relativePath);
    const updated = applyUpdateChunks(textFile.lines, hunk.chunks, source.relativePath);
    fuzzyMatches += updated.fuzzyMatches;
    const updatedState = {
      exists: true,
      buffer: encodeTextFile(updated.lines, textFile),
      mode: source.current.mode,
    };

    if (hunk.movePath) {
      const destination = await getRecord(hunk.movePath);
      source.current = { exists: false, buffer: null, mode: null };
      destination.current = updatedState;
      operations.push({ type: "move", path: source.relativePath, destination: destination.relativePath });
    } else {
      source.current = updatedState;
      operations.push({ type: "update", path: source.relativePath });
    }
  }

  const changes = [];
  for (const record of records.values()) {
    if (statesEqual(record.original, record.current)) continue;
    const type = !record.original.exists ? "add" : !record.current.exists ? "delete" : "update";
    changes.push({ ...record, type });
  }
  changes.sort((left, right) => pathKey(left.absolutePath).localeCompare(pathKey(right.absolutePath)));

  return {
    root,
    parsed,
    records: [...records.values()],
    operations,
    changes,
    bytesRead,
    bytesWritten: changes.reduce((total, change) => total + (change.current.buffer?.length || 0), 0),
    fuzzyMatches,
  };
}

function temporarySibling(target, role) {
  const token = crypto.randomBytes(8).toString("hex");
  return path.join(path.dirname(target), `.pi-apply-patch-${process.pid}-${token}.${role}`);
}

async function retryFs(operation) {
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (!TRANSIENT_FS_ERRORS.has(error.code) || attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 15 * (2 ** attempt)));
    }
  }
  throw lastError;
}

async function ensureDirectoryTree(root, directory, createdDirectories, fs) {
  const relative = path.relative(root, directory);
  let cursor = root;
  for (const segment of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, segment);
    try {
      const stat = await fs.lstat(cursor);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        throw new PatchError(`Patch parent is not a real directory: ${cursor}`, { code: "INVALID_PARENT" });
      }
    } catch (error) {
      if (!isMissingError(error)) throw error;
      try {
        await fs.mkdir(cursor);
        createdDirectories.push(cursor);
      } catch (mkdirError) {
        if (!isDirectoryExistsError(mkdirError)) throw mkdirError;
        const stat = await fs.lstat(cursor);
        if (stat.isSymbolicLink() || !stat.isDirectory()) throw mkdirError;
      }
    }
  }
}

async function verifyOriginalState(plan, fs) {
  for (const change of plan.changes) {
    await assertNoSymlink(plan.root, change.absolutePath, fs);
    let stat = null;
    try {
      stat = await fs.lstat(change.absolutePath);
    } catch (error) {
      if (!isMissingError(error)) throw error;
    }
    if (!change.original.exists) {
      if (stat) {
        throw new PatchError(`File appeared while patch was being prepared: ${change.relativePath}`, { code: "CONCURRENT_MODIFICATION" });
      }
      continue;
    }
    if (!stat || !stat.isFile() || !sameFingerprint(change.original.fingerprint, fingerprint(stat))) {
      throw new PatchError(`File changed while patch was being prepared: ${change.relativePath}`, { code: "CONCURRENT_MODIFICATION" });
    }
  }
}

async function ignoreMissing(operation) {
  try {
    await operation();
  } catch (error) {
    if (!isMissingError(error)) throw error;
  }
}

async function commitPatchPlan(plan, options = {}) {
  const fs = options.fs || fsPromises;
  const signal = options.signal;
  if (plan.changes.length === 0) return { warnings: [] };

  const createdDirectories = [];
  const staged = [];
  const backups = [];
  const committed = [];
  const warnings = [];

  try {
    for (const change of plan.changes) {
      if (!change.current.exists) continue;
      throwIfAborted(signal);
      await ensureDirectoryTree(plan.root, path.dirname(change.absolutePath), createdDirectories, fs);
      const stagePath = temporarySibling(change.absolutePath, "tmp");
      await fs.writeFile(stagePath, change.current.buffer, { flag: "wx", mode: change.current.mode });
      staged.push({ change, stagePath });
      await fs.chmod(stagePath, change.current.mode);
    }

    throwIfAborted(signal);
    await verifyOriginalState(plan, fs);
    throwIfAborted(signal);

    // Cancellation is intentionally ignored from this point until commit or rollback
    // completes, so an abort cannot release callers into a partially applied patch.
    for (const change of plan.changes) {
      if (!change.original.exists) continue;
      const backupPath = temporarySibling(change.absolutePath, "bak");
      await retryFs(() => fs.rename(change.absolutePath, backupPath));
      backups.push({ change, backupPath });
      const backupStat = await fs.lstat(backupPath);
      if (!backupStat.isFile() || !sameRenamedFingerprint(change.original.fingerprint, fingerprint(backupStat))) {
        throw new PatchError(`File changed while it was being backed up: ${change.relativePath}`, {
          code: "CONCURRENT_MODIFICATION",
        });
      }
    }

    // Hard-linking a staged sibling publishes it atomically without replacing a
    // path that another process may have created after verification.
    for (const item of staged) {
      await retryFs(() => fs.link(item.stagePath, item.change.absolutePath));
      committed.push(item);
      await retryFs(() => fs.unlink(item.stagePath));
    }
  } catch (error) {
    const rollbackErrors = [];
    for (const item of [...committed].reverse()) {
      try {
        await ignoreMissing(() => fs.unlink(item.change.absolutePath));
      } catch (rollbackError) {
        rollbackErrors.push(`${item.change.relativePath}: ${rollbackError.message}`);
      }
    }
    for (const item of [...backups].reverse()) {
      try {
        await retryFs(() => fs.link(item.backupPath, item.change.absolutePath));
        await retryFs(() => fs.unlink(item.backupPath));
      } catch (rollbackError) {
        rollbackErrors.push(`${item.change.relativePath} (backup kept at ${item.backupPath}): ${rollbackError.message}`);
      }
    }
    for (const item of staged) {
      try {
        await ignoreMissing(() => fs.unlink(item.stagePath));
      } catch (cleanupError) {
        rollbackErrors.push(`${item.change.relativePath} temp: ${cleanupError.message}`);
      }
    }
    for (const directory of [...createdDirectories].reverse()) {
      try {
        await fs.rmdir(directory);
      } catch (cleanupError) {
        if (!isMissingError(cleanupError) && cleanupError.code !== "ENOTEMPTY") {
          rollbackErrors.push(`${directory}: ${cleanupError.message}`);
        }
      }
    }
    const rollback = rollbackErrors.length > 0 ? ` Rollback problems: ${rollbackErrors.join("; ")}` : "";
    throw new PatchError(`Patch commit failed and was rolled back: ${error.message}.${rollback}`, { code: "COMMIT_FAILED" });
  }

  for (const item of backups) {
    try {
      await retryFs(() => fs.unlink(item.backupPath));
    } catch (error) {
      warnings.push(`Could not remove backup for ${item.change.relativePath}: ${error.message}`);
    }
  }
  return { warnings };
}

function formatOperation(operation) {
  if (operation.type === "add") return `A ${operation.path}`;
  if (operation.type === "delete") return `D ${operation.path}`;
  if (operation.type === "move") return `M ${operation.path} -> ${operation.destination}`;
  return `M ${operation.path}`;
}

function formatResult(plan, commit, elapsedMs) {
  const lines = ["Done!"];
  lines.push(...plan.operations.map(formatOperation));
  if (plan.changes.length === 0) lines.push("No net content changes.");
  if (commit.warnings.length > 0) lines.push(...commit.warnings.map((warning) => `Warning: ${warning}`));
  return {
    content: [{ type: "text", text: lines.join("\n") }],
    details: {
      operations: plan.operations,
      changes: plan.changes.map((change) => ({ type: change.type, path: change.relativePath })),
      stats: {
        elapsedMs,
        bytesRead: plan.bytesRead,
        bytesWritten: plan.bytesWritten,
        fuzzyMatches: plan.fuzzyMatches,
      },
      warnings: commit.warnings,
    },
  };
}

async function applyParsedPatch(parsed, cwd, options = {}) {
  const startedAt = process.hrtime.bigint();
  const plan = await buildPatchPlan(parsed, cwd, options);
  throwIfAborted(options.signal);
  const commit = await commitPatchPlan(plan, options);
  const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
  return formatResult(plan, commit, elapsedMs);
}

async function applyPatch(patch, cwd, options = {}) {
  return applyParsedPatch(parsePatch(patch), cwd, options);
}

module.exports = {
  MARKERS,
  MAX_PATCH_BYTES,
  PatchError,
  LineMatcher,
  applyPatch,
  applyParsedPatch,
  applyUpdateChunks,
  buildPatchPlan,
  collectPatchPaths,
  commitPatchPlan,
  decodeTextFile,
  parsePatch,
  resolveSafePath,
};
