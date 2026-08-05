"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const ROOT = path.join(__dirname, "..");
const read = (file) => fs.readFileSync(path.join(ROOT, file), "utf8");

function installerDefine(source, name) {
  const match = source.match(new RegExp(`^#define ${name} "([^"]+)"$`, "m"));
  return match && match[1];
}

test("Windows installer exposes only the PI Desktop product name", () => {
  const installer = read("tools/installer/pi-desktop.iss");

  assert.equal(installerDefine(installer, "AppName"), "PI Desktop");
  assert.equal(installerDefine(installer, "AppDisplayName"), "PI Desktop");
  assert.equal(installerDefine(installer, "AppPublisher"), "PI Desktop");
  assert.match(installer, /^DefaultDirName=\{autopf\}\\PI Desktop$/m);
  assert.match(installer, /^DefaultGroupName=\{#AppDisplayName\}$/m);
  assert.match(installer, /^UninstallDisplayName=\{#AppDisplayName\}$/m);
  assert.match(installer, /^VersionInfoProductName=\{#AppDisplayName\}$/m);
  assert.match(installer, /^VersionInfoDescription=PI Desktop Installer$/m);
  assert.doesNotMatch(installer, /智慧|医疗|永州市中心医院/);
});

test("application and download site use the exact PI Desktop brand", () => {
  const main = read("src/main/main.js");
  const renderer = read("src/renderer/index.html");
  const updates = read("src/renderer/app-updates.js");
  const website = read("deploy/pi-desktop-site/site/index.html");
  const release = read("deploy/pi-desktop-site/prepare-release.js");

  assert.match(main, /title: "PI Desktop"/);
  assert.match(renderer, /<title>PI Desktop<\/title>/);
  assert.match(renderer, /class="titlebar-title">PI Desktop<\/span>/);
  assert.match(renderer, /关于 PI Desktop/);
  assert.match(updates, /class="about-name">PI Desktop<\/div>/);
  assert.match(website, /<h1>PI Desktop<\/h1>/);
  assert.match(release, /product: "PI Desktop"/);
});

test("internal package identity stays stable for existing user data and updates", () => {
  const packageJson = JSON.parse(read("package.json"));
  const installer = read("tools/installer/pi-desktop.iss");

  assert.equal(packageJson.name, "pi-desktop");
  assert.equal(installerDefine(installer, "AppExeName"), "pi-desktop.exe");
  assert.match(installer, /^AppId=\{\{8F4E9A2C-6D3B-4A1E-9C5D-1A2B3C4D5E6F\}$/m);
});
