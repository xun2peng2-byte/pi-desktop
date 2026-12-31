"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const core = require("../devtools/metis/metis-core");

function temp(t) {
  const dir = fs.mkdtempSync(path.join(process.env.PI_TEST_ROOT || os.tmpdir(), "metis-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("开发工具识别源码布局和虚拟环境，生成可解析的技能副本", (t) => {
  const home = temp(t);
  const root = path.join(home, "metis-reverse");
  assert.equal(core.isMetisRoot(root), false);
  fs.mkdirSync(path.join(root, "src", "metis_reverse"), { recursive: true });
  fs.writeFileSync(path.join(root, "pyproject.toml"), "");
  fs.writeFileSync(path.join(root, "src", "metis_reverse", "server.py"), "");
  const skill = path.join(root, "skills", "metis-reverse");
  fs.mkdirSync(skill, { recursive: true });
  const source = "---\nname: x\ndescription: a: b # c\n---\nbody";
  fs.writeFileSync(path.join(skill, "SKILL.md"), source);
  const status = core.metisStatus(root);
  assert.equal(status.cloned, true);
  assert.equal(status.ready, false);
  fs.mkdirSync(path.dirname(status.executable), { recursive: true });
  fs.writeFileSync(status.executable, "");
  assert.equal(core.metisStatus(root).ready, true);
  const target = core.prepareSkill(root, path.join(home, "copy"));
  assert.match(fs.readFileSync(path.join(target, "SKILL.md"), "utf8"), /description: "a: b # c"/);
  assert.equal(fs.readFileSync(path.join(skill, "SKILL.md"), "utf8"), source);
});

test("stdio 启动使用对应平台的虚拟环境入口和 MCP 参数", () => {
  for (const platform of ["win32", "linux"]) {
    const config = core.serverConfig("example", platform);
    assert.deepEqual(config.args, ["mcp", "--transport", "stdio"]);
    assert.equal(config.command, core.serverExecutable("example", platform));
    assert.equal(config.exposure, "deferred");
  }
});
