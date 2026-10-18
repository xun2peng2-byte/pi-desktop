"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const vm = require("node:vm");

const { bundleRenderer, buildScriptBundle, readManifest } = require("../tools/renderer-bundle");

const ROOT = path.join(__dirname, "..");

function fixture(t) {
  const appDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-renderer-bundle-"));
  t.after(() => fs.rmSync(appDir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(appDir, "src"), { recursive: true });
  fs.cpSync(path.join(ROOT, "src", "renderer"), path.join(appDir, "src", "renderer"), { recursive: true });
  fs.copyFileSync(path.join(ROOT, "release-notes.js"), path.join(appDir, "release-notes.js"));
  return { appDir, rendererDir: path.join(appDir, "src", "renderer") };
}

test("打包版把首屏脚本按清单顺序合成一个 bundle", (t) => {
  const { appDir, rendererDir } = fixture(t);

  const report = bundleRenderer({ appDir });
  const manifest = readManifest(rendererDir);
  const bundle = fs.readFileSync(path.join(rendererDir, "renderer.bundle.js"), "utf8");

  assert.equal(report.scripts, manifest.length);
  assert.equal(report.styles, 13);
  new vm.Script(bundle, { filename: "renderer.bundle.js" });
  let cursor = -1;
  for (const file of manifest) {
    const index = bundle.indexOf(`// ${file}\n`);
    assert.ok(index > cursor, `${file} 顺序错误`);
    cursor = index;
  }
  assert.ok(bundle.includes("// ../../release-notes.js"), "清单外置文件也要并入");
});

test("打包版 index.html 只保留 bundle 入口，懒加载引用不动", (t) => {
  const { appDir, rendererDir } = fixture(t);

  bundleRenderer({ appDir });
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const styles = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)" \/>/g)].map((m) => m[1]);
  const scripts = [...html.matchAll(/<script src="([^"]+)"><\/script>/g)].map((m) => m[1]);

  assert.deepEqual(styles, ["styles.bundle.css"]);
  assert.deepEqual(scripts, ["renderer.bundle.js"]);
  assert.equal(html.includes("renderer-script-manifest.js"), false);
  assert.ok(html.includes('id="boot-screen"'), "页面结构保持原样");
});

test("样式表按 head 中的顺序拼接", (t) => {
  const { appDir, rendererDir } = fixture(t);
  const html = fs.readFileSync(path.join(rendererDir, "index.html"), "utf8");
  const hrefs = [...html.matchAll(/<link rel="stylesheet" href="([^"]+)" \/>/g)].map((m) => m[1]);

  bundleRenderer({ appDir });
  const css = fs.readFileSync(path.join(rendererDir, "styles.bundle.css"), "utf8");
  let cursor = -1;
  for (const href of hrefs) {
    const index = css.indexOf(`/* ${href} */`);
    assert.ok(index > cursor, `${href} 顺序错误`);
    cursor = index;
  }
});

test("buildScriptBundle 对清单里的缺失文件直接报错", (t) => {
  const { rendererDir } = fixture(t);
  fs.rmSync(path.join(rendererDir, "app.js"));

  assert.throws(() => buildScriptBundle(rendererDir), /不存在的文件/);
});
