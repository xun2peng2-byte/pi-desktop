"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const extensions = require("../src/main/extensions");
const packageConfigs = require("../src/main/package-configs");

test("standard ~/.agents skills are listed and toggled without a pi-local copy", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-agents-skills-"));
  const homeDir = path.join(root, "home");
  const agentDir = path.join(root, "pi-agent");
  const skillFile = path.join(homeDir, ".agents", "skills", "shared-review", "SKILL.md");
  const previousHome = process.env.HOME;
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  t.after(() => {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  process.env.HOME = homeDir;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  fs.mkdirSync(path.dirname(skillFile), { recursive: true });
  fs.writeFileSync(skillFile, "---\nname: shared-review\ndescription: Shared review skill\n---\n");

  let scan = extensions.scanAll();
  assert.equal(fs.existsSync(path.join(agentDir, "skills")), false);
  assert.deepEqual(scan.skillDirs, [path.join(agentDir, "skills"), path.join(homeDir, ".agents", "skills")]);
  assert.equal(scan.resources.skills.length, 1);
  assert.equal(scan.resources.skills[0].path, skillFile);
  assert.equal(scan.resources.skills[0].origin, "agents");
  assert.equal(scan.resources.skills[0].deletePath, null);
  assert.equal(scan.resources.skills[0].enabled, true);

  extensions.setResourceEnabled("skills", skillFile, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).skills, [
    "-skills/shared-review/SKILL.md",
  ]);
  scan = extensions.scanAll();
  assert.equal(scan.resources.skills[0].enabled, false);

  extensions.setResourceEnabled("skills", skillFile, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).skills, []);
  assert.equal(extensions.scanAll().resources.skills[0].enabled, true);
});

test("Magic Context package exposes and saves its historian model configuration", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-magic-context-"));
  const agentDir = path.join(root, "pi-agent");
  const packageDir = path.join(agentDir, "npm", "node_modules", "@cortexkit", "pi-magic-context");
  const commentJsonDir = path.join(agentDir, "npm", "node_modules", "comment-json");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.mkdirSync(commentJsonDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), "{}\n");
  fs.writeFileSync(path.join(commentJsonDir, "index.js"), "exports.parse = JSON.parse; exports.stringify = JSON.stringify;\n");
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@cortexkit/pi-magic-context"] }));
  const configFile = path.join(process.env.XDG_CONFIG_HOME, "cortexkit", "magic-context.jsonc");
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({ enabled: true, historian: { thinking_level: "low" } }));

  const pkg = extensions.scanAll().packages[0];
  assert.deepEqual(pkg.config, {
    id: "magic-context",
    kind: "model-picker",
    label: "Magic Context",
    path: configFile,
  });
  assert.equal(packageConfigs.getPackageConfig("magic-context").historianModel, "");
  const saved = packageConfigs.savePackageConfig("magic-context", { historianModel: "openai/gpt-5" });
  const config = JSON.parse(fs.readFileSync(saved.path, "utf8"));
  assert.deepEqual(config, { enabled: true, historian: { thinking_level: "low", model: "openai/gpt-5" } });
});

test("RPIV Advisor package exposes and saves its model configuration without dropping advanced settings", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-rpiv-advisor-"));
  const agentDir = path.join(root, "pi-agent");
  const packageDir = path.join(agentDir, "npm", "node_modules", "@juicesharp", "rpiv-advisor");
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousXdgConfigHome = process.env.XDG_CONFIG_HOME;
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousXdgConfigHome === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = previousXdgConfigHome;
    fs.rmSync(root, { recursive: true, force: true });
  });

  process.env.PI_CODING_AGENT_DIR = agentDir;
  process.env.XDG_CONFIG_HOME = path.join(root, "config");
  fs.mkdirSync(packageDir, { recursive: true });
  fs.writeFileSync(path.join(packageDir, "package.json"), "{}\n");
  fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: ["npm:@juicesharp/rpiv-advisor"] }));
  const configFile = path.join(process.env.XDG_CONFIG_HOME, "rpiv-advisor", "advisor.json");
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  fs.writeFileSync(configFile, JSON.stringify({
    modelKey: "legacy:reviewer",
    effort: "high",
    disabledForModels: ["openai/gpt-5"],
    guidance: { promptSnippet: "Ask for a review." },
  }));

  const pkg = extensions.scanAll().packages[0];
  assert.deepEqual(pkg.config, {
    id: "rpiv-advisor",
    kind: "advisor-picker",
    label: "RPIV Advisor",
    path: configFile,
  });
  assert.deepEqual(packageConfigs.getPackageConfig("rpiv-advisor"), {
    id: "rpiv-advisor",
    kind: "advisor-picker",
    path: configFile,
    enabled: true,
    modelKey: "legacy/reviewer",
    effort: "high",
  });

  packageConfigs.savePackageConfig("rpiv-advisor", { modelKey: "anthropic/claude-opus", effort: "xhigh" });
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")), {
    modelKey: "anthropic/claude-opus",
    effort: "xhigh",
    disabledForModels: ["openai/gpt-5"],
    guidance: { promptSnippet: "Ask for a review." },
  });
  assert.throws(
    () => packageConfigs.savePackageConfig("rpiv-advisor", { modelKey: "anthropic/claude-opus", effort: "turbo" }),
    /有效的推理等级/,
  );

  const selection = { modelKey: "anthropic/claude-opus", effort: "xhigh" };
  const advanced = { disabledForModels: ["openai/gpt-5"], guidance: { promptSnippet: "Ask for a review." } };
  const disabled = packageConfigs.savePackageConfig("rpiv-advisor", { ...selection, enabled: false });
  assert.equal(disabled.enabled, false);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")), { ...advanced, desktopSelection: selection });
  assert.deepEqual(packageConfigs.getPackageConfig("rpiv-advisor"), disabled);

  const enabled = packageConfigs.savePackageConfig("rpiv-advisor", { ...disabled, enabled: true });
  assert.equal(enabled.enabled, true);
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")), { ...advanced, ...selection });
  assert.deepEqual(packageConfigs.getPackageConfig("rpiv-advisor"), enabled);

  const beforeInvalidSave = fs.readFileSync(configFile, "utf8");
  for (const value of ["false", 0, null]) {
    assert.throws(() => packageConfigs.savePackageConfig("rpiv-advisor", { ...selection, enabled: value }), /布尔值/);
  }
  assert.throws(() => packageConfigs.savePackageConfig("rpiv-advisor", { enabled: true }), /请选择顾问模型/);
  assert.equal(fs.readFileSync(configFile, "utf8"), beforeInvalidSave);

  // Existing callers can still disable by clearing the model without supplying enabled.
  packageConfigs.savePackageConfig("rpiv-advisor", { modelKey: "", effort: "" });
  assert.deepEqual(JSON.parse(fs.readFileSync(configFile, "utf8")), advanced);
  assert.equal(packageConfigs.getPackageConfig("rpiv-advisor").enabled, false);
  assert.equal(packageConfigs.getPackageConfig("rpiv-advisor").modelKey, "");
});
