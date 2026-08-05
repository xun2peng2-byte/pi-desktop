"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const {
  resolveCodexHome,
  resolveAgentsSkillsDir,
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
  const homeDir = path.join("C:", "Users", "tester");
  assert.equal(
    resolveCodexHome({ CODEX_HOME: "~/custom-codex" }, homeDir),
    path.resolve(homeDir, "custom-codex")
  );
  assert.equal(resolveAgentsSkillsDir(homeDir), path.resolve(homeDir, ".agents", "skills"));
});

test("Codex scan follows global context precedence and excludes system skills", (t) => {
  const root = tempDir(t);
  const codexHome = path.join(root, "codex");
  const homeDir = path.join(root, "home");
  const agentDir = path.join(root, "pi-agent");
  write(path.join(codexHome, "AGENTS.override.md"), "  \n");
  write(path.join(codexHome, "AGENTS.md"), "# Codex rules\n");
  write(path.join(codexHome, "skills", ".system", "bundled", "SKILL.md"), "# Bundled\n");
  write(path.join(codexHome, "skills", "collections", "deploy", "SKILL.md"), "---\nname: deploy\n---\n");
  write(path.join(codexHome, "skills", "collections", "deploy", "assets", "template.txt"), "asset\n");

  let scan = scanCodexImport(agentDir, { codexHome, homeDir });
  assert.equal(scan.context.sourceName, "AGENTS.md");
  assert.equal(scan.skills.count, 1);
  assert.equal(scan.skills.systemSkillsExcluded, true);
  assert.equal(scan.skills.items[0].relativePath, path.join("collections", "deploy"));
  assert.equal(scan.skills.conflictCount, 0);

  write(path.join(codexHome, "AGENTS.override.md"), "# Override rules\n");
  write(path.join(agentDir, "AGENTS.md"), "# Existing pi rules\n");
  write(path.join(agentDir, "skills", "collections", "deploy", "SKILL.md"), "# Existing skill\n");
  scan = scanCodexImport(agentDir, { codexHome, homeDir });
  assert.equal(scan.context.sourceName, "AGENTS.override.md");
  assert.equal(scan.context.targetExists, true);
  assert.equal(scan.skills.conflictCount, 1);
});

test("Codex scan merges standard and legacy user skill directories with standard precedence", (t) => {
  const root = tempDir(t);
  const codexHome = path.join(root, "codex");
  const homeDir = path.join(root, "home");
  const agentDir = path.join(root, "pi-agent");
  const agentsSkillsDir = path.join(homeDir, ".agents", "skills");
  write(path.join(agentsSkillsDir, "review", "SKILL.md"), "# Shared review\n");
  write(path.join(agentsSkillsDir, "shared-only", "SKILL.md"), "# Shared only\n");
  write(path.join(codexHome, "skills", "review", "SKILL.md"), "# Legacy review\n");
  write(path.join(codexHome, "skills", "legacy-only", "SKILL.md"), "# Legacy only\n");
  write(path.join(codexHome, "skills", ".system", "bundled", "SKILL.md"), "# Bundled\n");

  const scan = scanCodexImport(agentDir, { codexHome, homeDir });
  assert.equal(scan.skills.count, 3);
  assert.equal(scan.skills.duplicateCount, 1);
  assert.deepEqual(scan.skills.sourceDirs, [agentsSkillsDir, path.join(codexHome, "skills")]);
  assert.equal(scan.skills.items.find((skill) => skill.relativePath === "review").sourceId, "agents");
  assert.deepEqual(
    scan.skills.sources.map((source) => [source.id, source.discoveredCount, source.selectedCount, source.duplicateCount]),
    [
      ["agents", 2, 2, 0],
      ["codex", 2, 1, 1],
    ]
  );

  const result = importCodexResources("skills", agentDir, { codexHome, homeDir });
  assert.equal(result.imported, 3);
  assert.equal(result.duplicateCount, 1);
  assert.deepEqual(result.sources, scan.skills.sourceDirs);
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "review", "SKILL.md"), "utf8"), "# Shared review\n");
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "shared-only", "SKILL.md"), "utf8"), "# Shared only\n");
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "legacy-only", "SKILL.md"), "utf8"), "# Legacy only\n");
  assert.equal(fs.existsSync(path.join(agentDir, "skills", ".system")), false);
});

test("Codex imports context and complete skill directories without silent overwrite", (t) => {
  const root = tempDir(t);
  const codexHome = path.join(root, "codex");
  const homeDir = path.join(root, "home");
  const agentDir = path.join(root, "pi-agent");
  write(path.join(codexHome, "AGENTS.override.md"), "# Imported override\n");
  write(path.join(codexHome, "skills", "review", "SKILL.md"), "# Imported review\n");
  write(path.join(codexHome, "skills", "review", "scripts", "review.js"), "review();\n");
  write(path.join(codexHome, "skills", "new-skill", "SKILL.md"), "# New skill\n");
  write(path.join(codexHome, "skills", ".system", "bundled", "SKILL.md"), "# Bundled\n");
  write(path.join(agentDir, "AGENTS.md"), "# Keep existing\n");
  write(path.join(agentDir, "skills", "review", "SKILL.md"), "# Keep existing review\n");
  write(path.join(agentDir, "skills", "review", "stale.txt"), "stale\n");

  let result = importCodexResources("context", agentDir, { codexHome, homeDir });
  assert.deepEqual({ imported: result.imported, skipped: result.skipped }, { imported: 0, skipped: 1 });
  assert.equal(fs.readFileSync(path.join(agentDir, "AGENTS.md"), "utf8"), "# Keep existing\n");

  result = importCodexResources("context", agentDir, { codexHome, homeDir, overwrite: true });
  assert.equal(result.imported, 1);
  assert.equal(result.overwritten, 1);
  assert.equal(fs.readFileSync(path.join(agentDir, "AGENTS.md"), "utf8"), "# Imported override\n");

  result = importCodexResources("skills", agentDir, { codexHome, homeDir });
  assert.equal(result.imported, 1);
  assert.equal(result.skipped, 1);
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "review", "SKILL.md"), "utf8"), "# Keep existing review\n");
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "new-skill", "SKILL.md"), "utf8"), "# New skill\n");
  assert.equal(fs.existsSync(path.join(agentDir, "skills", ".system")), false);

  result = importCodexResources("skills", agentDir, { codexHome, homeDir, overwrite: true });
  assert.equal(result.imported, 2);
  assert.equal(result.overwritten, 2);
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "review", "SKILL.md"), "utf8"), "# Imported review\n");
  assert.equal(fs.readFileSync(path.join(agentDir, "skills", "review", "scripts", "review.js"), "utf8"), "review();\n");
  assert.equal(fs.existsSync(path.join(agentDir, "skills", "review", "stale.txt")), false);
});

test("Codex import rejects unsupported types and missing user resources", (t) => {
  const root = tempDir(t);
  const codexHome = path.join(root, "codex");
  const homeDir = path.join(root, "home");
  const agentDir = path.join(root, "pi-agent");
  fs.mkdirSync(codexHome, { recursive: true });

  assert.throws(() => importCodexResources("themes", agentDir, { codexHome, homeDir }), /不支持/);
  assert.throws(() => importCodexResources("context", agentDir, { codexHome, homeDir }), /未.*发现/);
  assert.throws(() => importCodexResources("skills", agentDir, { codexHome, homeDir }), /未.*发现/);
});
