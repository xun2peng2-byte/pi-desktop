"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const extensions = require("../src/main/extensions");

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
