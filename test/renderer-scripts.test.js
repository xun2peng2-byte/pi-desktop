"use strict";

const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const vm = require("vm");
const test = require("node:test");

const rendererDir = path.join(__dirname, "..", "src", "renderer");

function rendererScripts() {
  const context = {};
  const manifest = fs.readFileSync(path.join(rendererDir, "renderer-script-manifest.js"), "utf8");
  vm.runInNewContext(manifest, context, { filename: "renderer-script-manifest.js" });
  return context.PiRendererScriptManifest;
}

test("renderer scripts compile together in manifest order", () => {
  const source = rendererScripts()
    .map((file) => `// ${file}\n${fs.readFileSync(path.join(rendererDir, file), "utf8")}`)
    .join("\n");

  new vm.Script(source, { filename: "renderer-page-scripts.js" });
});

test("renderer page loads the single canonical script manifest", () => {
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const files = html
    .split('<script src="')
    .slice(1)
    .map((part) => part.split('"', 1)[0]);

  assert.deepEqual(files, ["renderer-script-manifest.js"]);
  assert.equal(rendererScripts().at(-1), "bootstrap.js");
});
