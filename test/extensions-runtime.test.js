"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { diagnoseExtensions, runPackageCommand } = require("../src/main/extensions-runtime");
const { resolveNodeForSpawn } = require("../tools/node-runtime");

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-desktop-ext-runtime-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setEnv(t, name, value) {
  const previous = process.env[name];
  process.env[name] = value;
  t.after(() => {
    if (previous === undefined) delete process.env[name];
    else process.env[name] = previous;
  });
}

test("extension diagnostics and package commands resolve the agent directory", { timeout: 10000 }, async (t) => {
  const dir = tempDir(t);
  const cli = path.join(dir, "fake-pi-cli.js");
  fs.writeFileSync(
    cli,
    [
      '"use strict";',
      'if (process.argv.includes("--mode")) {',
      '  process.stdin.once("data", () => {',
      '    process.stdout.write(JSON.stringify({ type: "response", success: true }) + "\\n");',
      '  });',
      '} else {',
      '  process.stdout.write(process.argv.slice(2).join(" ") + "\\n");',
      '}',
      '',
    ].join("\n")
  );
  setEnv(t, "PI_CLI_PATH", cli);
  setEnv(t, "PI_CODING_AGENT_DIR", dir);

  assert.deepEqual(await diagnoseExtensions(), { errors: [] });

  const output = [];
  assert.deepEqual(await runPackageCommand("update", null, (line) => output.push(line)), { ok: true });
  assert.match(output.join("\n"), /update --extensions/);
});

test("package commands expose bundled npm beside the Node runtime", { timeout: 10000 }, async (t) => {
  const dir = tempDir(t);
  const cli = path.join(dir, "fake-pi-cli.js");
  const nodeExe = resolveNodeForSpawn();
  const crossSpawnPath = path.join(__dirname, "..", "vendor", "pi", "node_modules", "cross-spawn");
  assert.ok(nodeExe, "a Node runtime is required for this test");
  fs.writeFileSync(
    cli,
    [
      '"use strict";',
      `const crossSpawn = require(${JSON.stringify(crossSpawnPath)});`,
      "const result = crossSpawn.sync(\"npm\", [\"--version\"], { encoding: \"utf8\", windowsHide: true });",
      "if (result.error || result.status !== 0) {",
      "  process.stderr.write((result.error && result.error.message) || result.stderr || \"npm failed\");",
      "  process.exitCode = 1;",
      "} else {",
      "  process.stdout.write(result.stdout.trim() + \"\\n\");",
      "}",
      "",
    ].join("\n")
  );
  setEnv(t, "PI_CLI_PATH", cli);
  setEnv(t, "PI_CODING_AGENT_DIR", dir);
  const pathKey = Object.keys(process.env).find((key) => key.toLowerCase() === "path") || "PATH";
  const previousPath = process.env[pathKey];
  process.env[pathKey] = "";
  t.after(() => {
    if (previousPath === undefined) delete process.env[pathKey];
    else process.env[pathKey] = previousPath;
  });

  const output = [];
  assert.deepEqual(await runPackageCommand("update", null, (line) => output.push(line)), { ok: true });
  assert.match(output.join("\n"), /^\d+\.\d+\.\d+$/m);
});

test("extension deletion keeps Electron shell in the resource module", async (t) => {
  const dir = tempDir(t);
  const promptDir = path.join(dir, "prompts");
  const file = path.join(promptDir, "review.md");
  fs.mkdirSync(promptDir, { recursive: true });
  fs.writeFileSync(file, "review\n");
  setEnv(t, "PI_CODING_AGENT_DIR", dir);

  const trashed = [];
  const originalLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request === "electron") {
      return { shell: { trashItem: async (target) => { trashed.push(target); } } };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  const modulePath = require.resolve("../src/main/extensions");
  delete require.cache[modulePath];
  let extensions;
  try {
    extensions = require(modulePath);
  } finally {
    Module._load = originalLoad;
  }
  t.after(() => { delete require.cache[modulePath]; });

  await extensions.deleteResource(file);
  assert.deepEqual(trashed, [path.resolve(file)]);
});
