"use strict";

// Only send project-relative references. Bytes are read through read_file once
// the corresponding message enters the phone's viewport.
const path = require("node:path");
const { fileURLToPath } = require("node:url");
const { IMAGE_TYPES } = require("./remote-files");

function projectImage(cwd, target) {
  if (!cwd || typeof target !== "string" || !target || target.length > 1024) return "";
  if (/^[a-z][\w+.-]*:/i.test(target) && !/^[a-z]:[\\/]/i.test(target)) return "";
  if (!IMAGE_TYPES[path.extname(target).toLowerCase()]) return "";
  const relative = path.relative(cwd, path.resolve(cwd, target));
  if (!relative || relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative)) return "";
  return relative;
}

function imageLink(cwd, dest) {
  let url = dest.trim().replace(/\s+["'][^"'\n]*["']$/, "").replace(/^<(.+)>$/, "$1");
  try {
    if (/^file:\/\//i.test(url)) url = fileURLToPath(url);
    else url = decodeURIComponent(url.replace(/#L\d+(?:-L\d+)?$/i, ""));
  } catch { return ""; }
  return projectImage(cwd, url);
}

// Keep examples inside fenced/inline code intact. Ordinary links keep their
// captions, while image syntax is replaced by the inline preview.
function messageImages(text, cwd) {
  if (!cwd || !text.includes("](")) return null;
  const images = new Set();
  let fence = "";
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence) {
      if (marker?.startsWith(fence)) fence = "";
      continue;
    }
    if (marker) { fence = marker; continue; }
    if (!line.includes("](") || /^(?:    |\t)/.test(line)) continue;
    lines[i] = line.replace(/(`+)[^`]*\1|(?<![\\!])(!?)\[([^\[\]]*)\]\(((?:[^()]|\((?:[^()]|\([^()]*\))*\))*)\)/g,
      (raw, code, embed, label, dest) => {
        if (code) return raw;
        const relative = imageLink(cwd, dest);
        if (!relative) return raw;
        images.add(relative);
        return embed ? "" : raw;
      });
  }
  if (!images.size) return null;
  const body = lines.join("\n").trim();
  const parts = body ? [{ type: "text", text: body }] : [];
  for (const relative of images) parts.push({ type: "remoteImage", path: relative });
  return parts;
}

module.exports = { projectImage, messageImages };
