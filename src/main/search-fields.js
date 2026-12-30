"use strict";

// Only persisted, visible reasoning and a small set of navigation fields are
// searchable. Never ingest tool results, env, headers, file bodies or images.
const SECRET = /(?:pass(?:word|phrase|wd)?|pwd|secret|api[_-]?key|private[_-]?key|access[_-]?key|token|authorization|cookie|credential|bearer|密码|口令|密钥|令牌|身份证|手机号|病历|患者|病人)\s*(?:[:=]|\s)|-----BEGIN [^-]*PRIVATE KEY|(?:sk-|gh[pousr]_|github_pat_|AKIA)[\w-]{8,}|\b[a-z][\w+.-]{0,18}:\/\/[^/\s]+@|eyJ[\w-]{10,}\.|(?:^|\s)-(?:p\S|H\s|u\s)|\b\d{11,18}[xX]?\b/i;
function clean(value) {
  if (typeof value !== "string") return "";
  if (/-----BEGIN [^-]*PRIVATE KEY/.test(value)) return "[已隐藏]";
  return value.split(/\r?\n/).map(line => SECRET.test(line.replace(/["']/g, "")) || /\b[A-Za-z\d+/_=-]{40,}\b/.test(line) ? "[已隐藏]" : line).join("\n");
}

function searchFields(message) {
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  const fields = [];
  for (const part of message.content) {
    if (!part || part.redacted) continue;
    if (part.type === "thinking" && typeof part.thinking === "string") {
      fields.push({ kind: "thinking", text: clean(part.thinking) });
    } else if (part.type === "toolCall" && typeof part.name === "string") {
      const args = part.arguments || {};
      const values = [part.name];
      for (const key of ["path", "filePath", "file_path", "localPath", "remotePath", "cwd", "table", "command", "sql"]) {
        let v = args[key];
        if (typeof v !== "string" || v.length > 16384) continue;
        if (key === "sql") v = v.replace(/\/\*[\s\S]*?\*\/|--[^\n]*|'(?:''|[^'])*'|\$\$[\s\S]*?\$\$|\b\d+(?:\.\d+)?\b/g, "?");
        if (key === "command" && /<<|(?:^|\s)(?:export|set|echo|printf|curl|wget|env|invoke-restmethod)\s|[\w.-]+=\S/i.test(v)) continue;
        values.push(v);
      }
      fields.push({ kind: "tool", toolCallId: typeof part.id === "string" ? part.id : "", text: clean(values.join("\n")) });
    }
  }
  return fields;
}

module.exports = { clean, searchFields };
