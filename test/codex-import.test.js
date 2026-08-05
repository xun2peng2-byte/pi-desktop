"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  resolveCodexHome,
  scanCodexImport,
  importCodexResources,
} = require("../src/main/codex-import");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-codex-import-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

test("Codex home honors CODEX_HOME and expands a home-relative path", () => {
  assert.equal(
    resolveCodexHome({ CODEX_HOME: "~/custom-codex" }, path.join("C:", "Users", "tester")),
    path.resolve(path.join("C:", "Users", "tester"), "custom-codex")
  );
});

test("Codex scan follows global context precedence and excludes system skills", (t) => {
  const root = tempDir(t);
  const codexHome = path.join(root, "codex");
  const agentDir = path.join(root, "pi-agent");
  write(path.join(codexHome, "AGENTS.override.md"), "  \n");
  write(path.join(codexHome, "AGENTS.md"), "# Codex rules\n");
  write(path.join(codexHome, "skills", ".system", "bundled", "SKILL.md"), "# Bundled\n");
  write(path.join(codexHome, "skills", "collections", "deploy", "SKILL.md"), "---\nname: deploy\n---\n");
  write(path.join(codexHome, "skills", "collections", "deploy", "assets", "template.txt"), "asset\n");

  let scan = scanCodexImport(agentDir, { codexHome });
  assert.equal(scan.context.sourceName, "AGENTS.md");
  assert.equal(scan.skills.count, 1);
  assert.equal(scan.skills.systemSkillsExcluded, true);
  assert.equal(scan.skills.items[0].relativePath, path.join("collections", "deploy"));
  assert.equal(scan.skills.conflictCount, 0);

  write(path.join(codexHome, "AGENTS.override.md"), "# Override rules\n");
  write(path.join(agentDir, "AGENTS.md"), "# Existing pi rules\n");
  write(path.join(agentDir, "skills", "collections", "deploy", "SKILL.md"), "# Existing skill\n");
  scan = scanCodexImport(agentDir, { codexHome });
  assert.equal(scan.context.sourceName, "AGENTS.override.md");
  assert.equal(scan.context.targetExists, true);
  assert.equal(scan.skills.conflictCount, 1);
});

test("Codex imports context and complete skill directories without silent overwrite", (t) => {
  const root = tempDir(t);
  const codexHome = path.join(root, "codex");
  const agentDir = path.join(root, "pi-agent");
  write(path.join(codexHome, "AGENTS.override.md"), "# Imported override\n");
  write(path.join(codexHome, "skills", "review", "SKILL.md"), "# Imported review\n");
  write(path.join(codexHome, "skills", "review", "scripts", "review.js"), "review();\n");
  write(path.join(codexHome, "skills", "new-skill", "SKILL.md"), "# New skill\n");
  write(path.join(codexHome, "skills", ".system", "bundled", "SKILL.md"), "# Bundled\n");
  write(path.join(agentDir, "AGENTS.md"), "# Keep existing\n");
  write(path.join(agentDir, "skills", "review", "SKILL.md"), "# Keep existing review\n");
  write(path.join(agentDir, "skills", "review", "stale.txt"), "stale\n");

  let result = importCodexResources("context", agentDir, { codexHome });
  assert.deepEqual({ imported: result.imported, skipped: result.skipped }, { imported: 0, skipped: 1 });
  assert.equal(fs.readFileSync(path.join(agentDir, "AGENTS.md"), "utf8"), "# Keep existing\n");

  result = importCodexResources("context", agentDir, { codexHome, overwrite: true });
  assert.equal(result.imported, 1);
  assert.equal(result.overwritten, 1);
  assert.equal(fs.readFileSync(path.join(agentDir, "AGENTS.md"), "utf8"), "# Imported override\n");

  result = importCodexResources("skills", agentDir, { codexHome });
  assert.equal(result.imported, 1);
  assert.equal(result.skipped, 1);
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "review", "SKILL.md"), "utf8"), "# Keep existing review\n");
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "new-skill", "SKILL.md"), "utf8"), "# New skill\n");
  assert.equal(fs.existsSync(path.join(agentDir, "skills", ".system")), false);

  result = importCodexResources("skills", agentDir, { codexHome, overwrite: true });
  assert.equal(result.imported, 2);
  assert.equal(result.overwritten, 2);
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "review", "SKILL.md"), "utf8"), "# Imported review\n");
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "review", "scripts", "review.js"), "utf8"), "review();\n");
  assert.equal(fs.existsSync(path.join(agentDir, "skills", "review", "stale.txt")), false);
});

test("Codex import rejects unsupported types and missing user resources", (t) => {
  const root = tempDir(t);
  const codexHome = path.join(root, "codex");
  const agentDir = path.join(root, "pi-agent");
  fs.mkdirSync(codexHome, { recursive: true });

  assert.throws(() => importCodexResources("themes", agentDir, { codexHome }), /不支持/);
  assert.throws(() => importCodexResources("context", agentDir, { codexHome }), /未.*发现/);
  assert.throws(() => importCodexResources("skills", agentDir, { codexHome }), /未.*发现/);
});
