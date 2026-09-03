// Stub functions for removed codex-import module
const path = require("path");
const os = require("os");

function resolveAgentsSkillsDir() {
  return path.join(os.homedir(), ".agents", "skills");
}

function scanCodexImport() {
  return { available: false, extensions: [], skills: [], prompts: [], themes: [] };
}

function importFromCodex() {
  return { imported: [], skipped: [], errors: [] };
}

module.exports = {
  resolveAgentsSkillsDir,
  scanCodexImport,
  importCodexResources: importFromCodex,
};
