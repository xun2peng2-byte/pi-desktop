"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");
const { Data, NtExecutable, NtExecutableResource, Resource } = require("resedit");
const { finishWindowsBundle } = require("../tools/pack");
const ico = Data.IconFile.from(fs.readFileSync(path.join(__dirname, "../assets/icon.ico")));
const runtime = path.join(__dirname, "../vendor/electron/electron.exe");

test("branded icon contains a 256px image", () => {
  assert.ok(ico.icons.some(({ data }) => data.width === 256 && data.height === 256));
});

test("Windows packer embeds the project's icon and product name in a real executable", {
  skip: process.platform !== "win32" || !fs.existsSync(runtime),
}, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-icon-"));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  fs.copyFileSync(runtime, path.join(tmp, "electron.exe"));
  const exe = finishWindowsBundle(tmp);
  assert.equal(path.basename(exe), "pi-desktop.exe");
  const { entries } = NtExecutableResource.from(NtExecutable.from(fs.readFileSync(exe)));
  const group = Resource.IconGroupEntry.fromEntries(entries)[0];
  const icons = group.getIconItemsFromEntries(entries);
  assert.equal(icons.length, ico.icons.length);
  for (const [i, icon] of icons.entries()) {
    const bytes = image => Buffer.from(image.bin || image.generate());
    assert.deepEqual(bytes(icon), bytes(ico.icons[i].data));
  }
  const version = Resource.VersionInfo.fromEntries(entries)[0];
  assert.equal(version.getStringValues(version.getAllLanguagesForStringValues()[0]).ProductName, "PI Desktop");
});
