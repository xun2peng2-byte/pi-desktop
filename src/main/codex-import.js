"use strict";

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const CODEX_CONTEXT_CANDIDATES = ["AGENTS.override.md", "AGENTS.md"];
const MAX_SKILL_DEPTH = 6;
const MAX_SKILL_DIRECTORIES = 2000;

function statSafe(filePath) {
  try {
    return fs.statSync(filePath);
  } catch {
    return null;
  }
}

function expandHome(input, homeDir) {
  if (input === "~") return homeDir;
  if (input.startsWith("~/") || input.startsWith("~\\")) {
    return path.join(homeDir, input.slice(2));
  }
  return input;
}

function resolveCodexHome(env = process.env, homeDir = os.homedir()) {
  const configured = typeof env.CODEX_HOME === "string" ? env.CODEX_HOME.trim() : "";
  return path.resolve(expandHome(configured || path.join(homeDir, ".codex"), homeDir));
}

function resolveAgentsSkillsDir(homeDir = process.env.HOME || os.homedir()) {
  return path.resolve(homeDir, ".agents", "skills");
}

function findCodexContext(codexHome) {
  for (const name of CODEX_CONTEXT_CANDIDATES) {
    const filePath = path.join(codexHome, name);
    const stat = statSafe(filePath);
    if (!stat || !stat.isFile()) continue;
    let content;
    try {
      content = fs.readFileSync(filePath, "utf8");
    } catch {
      continue;
    }
    if (content.trim()) return { name, path: filePath, size: stat.size, mtime: stat.mtimeMs };
  }
  return null;
}

function discoverCodexSkills(skillsDir) {
  const skills = [];
  const visited = new Set();
  let visitedDirectories = 0;

  function walk(dir, relativeDir, depth) {
    if (depth > MAX_SKILL_DEPTH || visitedDirectories >= MAX_SKILL_DIRECTORIES) return;
    let real;
    try {
      real = fs.realpathSync(dir);
    } catch {
      return;
    }
    if (visited.has(real)) return;
    visited.add(real);
    visitedDirectories++;

    if (relativeDir) {
      const skillFile = path.join(dir, "SKILL.md");
      const skillStat = statSafe(skillFile);
      if (skillStat && skillStat.isFile()) {
        skills.push({
          name: path.basename(dir),
          relativePath: relativeDir,
          path: dir,
          skillFile,
          size: skillStat.size,
          mtime: skillStat.mtimeMs,
        });
        return;
      }
    }

    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const child = path.join(dir, entry.name);
      let isDirectory = entry.isDirectory();
      if (!isDirectory && entry.isSymbolicLink()) {
        const childStat = statSafe(child);
        isDirectory = !!(childStat && childStat.isDirectory());
      }
      if (!isDirectory) continue;
      walk(child, relativeDir ? path.join(relativeDir, entry.name) : entry.name, depth + 1);
    }
  }

  if (statSafe(skillsDir)) walk(skillsDir, "", 0);
  return skills.sort((a, b) => a.relativePath.localeCompare(b.relativePath, "en"));
}

function comparablePath(value) {
  const resolved = path.resolve(value);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function canonicalDirectory(value) {
  try {
    return comparablePath(fs.realpathSync(value));
  } catch {
    return comparablePath(value);
  }
}

function collectSkillSources(codexHome, homeDir, skillsTargetDir) {
  const definitions = [
    { id: "agents", label: "~/.agents/skills", dir: resolveAgentsSkillsDir(homeDir) },
    { id: "codex", label: "$CODEX_HOME/skills", dir: path.join(codexHome, "skills") },
  ];
  const sources = [];
  const items = [];
  const seenSourceDirs = new Set();
  const seenTargets = new Set();

  for (const definition of definitions) {
    const sourceKey = canonicalDirectory(definition.dir);
    if (seenSourceDirs.has(sourceKey)) continue;
    seenSourceDirs.add(sourceKey);

    const discovered = discoverCodexSkills(definition.dir);
    const source = {
      ...definition,
      exists: !!statSafe(definition.dir),
      discoveredCount: discovered.length,
      selectedCount: 0,
      duplicateCount: 0,
      systemSkillsExcluded: !!statSafe(path.join(definition.dir, ".system")),
    };
    sources.push(source);

    for (const skill of discovered) {
      const targetPath = path.join(skillsTargetDir, skill.relativePath);
      const targetKey = comparablePath(targetPath);
      if (seenTargets.has(targetKey)) {
        source.duplicateCount++;
        continue;
      }
      seenTargets.add(targetKey);
      source.selectedCount++;
      items.push({
        ...skill,
        sourceId: source.id,
        sourceLabel: source.label,
        sourceDir: source.dir,
        targetPath,
        targetExists: !!statSafe(targetPath),
      });
    }
  }

  return { sources, items };
}

function scanCodexImport(agentDir, options = {}) {
  const homeDir = options.homeDir
    ? path.resolve(options.homeDir)
    : path.resolve((options.env || process.env).HOME || os.homedir());
  const codexHome = options.codexHome
    ? path.resolve(options.codexHome)
    : resolveCodexHome(options.env || process.env, homeDir);
  const contextSource = findCodexContext(codexHome);
  const contextTarget = path.join(agentDir, "AGENTS.md");
  const skillsTargetDir = path.join(agentDir, "skills");
  const collectedSkills = collectSkillSources(codexHome, homeDir, skillsTargetDir);
  const skillItems = collectedSkills.items;
  const conflictCount = skillItems.filter((skill) => skill.targetExists).length;
  const duplicateCount = collectedSkills.sources.reduce((sum, source) => sum + source.duplicateCount, 0);

  return {
    home: codexHome,
    context: {
      exists: !!contextSource,
      sourceName: contextSource ? contextSource.name : null,
      sourcePath: contextSource ? contextSource.path : path.join(codexHome, "AGENTS.md"),
      targetPath: contextTarget,
      targetExists: !!statSafe(contextTarget),
      size: contextSource ? contextSource.size : 0,
      mtime: contextSource ? contextSource.mtime : 0,
    },
    skills: {
      sourceDirs: collectedSkills.sources.map((source) => source.dir),
      sources: collectedSkills.sources,
      targetDir: skillsTargetDir,
      items: skillItems,
      count: skillItems.length,
      conflictCount,
      newCount: skillItems.length - conflictCount,
      duplicateCount,
      systemSkillsExcluded: collectedSkills.sources.some((source) => source.systemSkillsExcluded),
    },
  };
}

function removeSafe(target) {
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch {
    // Best-effort cleanup only.
  }
}

function copyToStage(source, stage) {
  const stat = fs.statSync(source);
  if (stat.isDirectory()) {
    fs.cpSync(source, stage, {
      recursive: true,
      force: false,
      errorOnExist: true,
      preserveTimestamps: true,
      dereference: true,
    });
  } else {
    fs.copyFileSync(source, stage, fs.constants.COPYFILE_EXCL);
  }
}

function atomicCopy(source, target, overwrite) {
  const existing = statSafe(target);
  if (existing && !overwrite) return false;

  const parent = path.dirname(target);
  fs.mkdirSync(parent, { recursive: true });
  const suffix = `${process.pid}-${crypto.randomUUID()}`;
  const stage = path.join(parent, `.${path.basename(target)}.codex-import-${suffix}`);
  const backup = path.join(parent, `.${path.basename(target)}.codex-backup-${suffix}`);

  try {
    copyToStage(source, stage);
    if (!existing) {
      fs.renameSync(stage, target);
      return true;
    }

    fs.renameSync(target, backup);
    try {
      fs.renameSync(stage, target);
    } catch (error) {
      fs.renameSync(backup, target);
      throw error;
    }
    removeSafe(backup);
    return true;
  } finally {
    removeSafe(stage);
  }
}

function importCodexResources(type, agentDir, options = {}) {
  if (type !== "context" && type !== "skills") throw new Error("不支持的 Codex 导入类型");
  const scan = scanCodexImport(agentDir, options);
  const overwrite = options.overwrite === true;

  if (type === "context") {
    if (!scan.context.exists) {
      throw new Error(`未在 ${scan.home} 中发现可导入的全局上下文`);
    }
    const copied = atomicCopy(scan.context.sourcePath, scan.context.targetPath, overwrite);
    return {
      type,
      source: scan.context.sourcePath,
      imported: copied ? 1 : 0,
      skipped: copied ? 0 : 1,
      overwritten: copied && scan.context.targetExists ? 1 : 0,
    };
  }

  if (!scan.skills.count) {
    throw new Error(`未在 ${scan.skills.sourceDirs.join(" 或 ")} 中发现用户技能`);
  }
  let imported = 0;
  let skipped = 0;
  let overwritten = 0;
  for (const skill of scan.skills.items) {
    const copied = atomicCopy(skill.path, skill.targetPath, overwrite);
    if (!copied) {
      skipped++;
      continue;
    }
    imported++;
    if (skill.targetExists) overwritten++;
  }
  return {
    type,
    sources: scan.skills.sourceDirs,
    imported,
    skipped,
    overwritten,
    duplicateCount: scan.skills.duplicateCount,
    systemSkillsExcluded: scan.skills.systemSkillsExcluded,
  };
}

module.exports = {
  CODEX_CONTEXT_CANDIDATES,
  resolveCodexHome,
  resolveAgentsSkillsDir,
  findCodexContext,
  discoverCodexSkills,
  collectSkillSources,
  scanCodexImport,
  importCodexResources,
};
