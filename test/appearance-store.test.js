"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const { AppConfigStore } = require("../src/main/app-config-store");
const {
  AppearanceStore,
  detectImage,
  normalizeTheme,
  parseJsonc,
  sanitizeAppearance,
} = require("../src/main/appearance-store");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-appearance-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configStore = new AppConfigStore(path.join(dir, "config.json"), dir);
  const store = new AppearanceStore({ configStore, assetDir: path.join(dir, "appearance") });
  return { dir, configStore, store };
}

test("parseJsonc supports comments and trailing commas without changing strings", () => {
  const parsed = parseJsonc(`{
    // line comment
    "name": "https://example.test/a/*literal*/",
    "literal": ",}",
    "items": [",]",],
    "colors": {
      "background": "#123",
      /* block comment */
      "text": "#fefefe",
    },
  }`);
  assert.equal(parsed.name, "https://example.test/a/*literal*/");
  assert.equal(parsed.literal, ",}");
  assert.deepEqual(parsed.items, [",]"]);
  assert.deepEqual(parsed.colors, { background: "#123", text: "#fefefe" });
  assert.throws(() => parseJsonc("{/* nope"), /未闭合/);
});

test("normalizeTheme accepts native desktop themes and maps VS Code colors", () => {
  const native = normalizeTheme({
    name: "Night Glass",
    type: "dark",
    colors: {
      background: "#123",
      panelBackground: "#223344cc",
      text: "#FED",
      accent: "not-a-color",
      "--green": "#12ab34",
      unknown: "#ffffff",
    },
  });
  assert.equal(native.name, "Night Glass");
  assert.equal(native.base, "dark");
  assert.equal(native.sourceFormat, "pi-desktop");
  assert.equal(native.colors["--bg"], "#112233");
  assert.equal(native.colors["--bg-panel"], "#223344cc");
  assert.equal(native.colors["--text"], "#ffeedd");
  assert.equal(native.colors["--accent"], undefined);
  assert.equal(native.colors["--green"], "#12ab34");
  assert.match(native.id, /^custom-[a-f0-9]{12}$/);

  const vscode = normalizeTheme({
    name: "Workbench Light",
    type: "light",
    colors: {
      "editor.background": "#fafafa",
      "editor.foreground": "#222222",
      "sideBar.background": "#eeeeee",
      "focusBorder": "#0066cc",
      "gitDecoration.addedResourceForeground": "#16834a",
      "diffEditor.insertedTextBackground": "#16834a33",
      "diffEditor.removedTextBackground": "#cc334433",
    },
    tokenColors: [],
  });
  assert.equal(vscode.base, "light");
  assert.equal(vscode.sourceFormat, "vscode");
  assert.equal(vscode.colors["--bg"], "#fafafa");
  assert.equal(vscode.colors["--bg-panel"], "#eeeeee");
  assert.equal(vscode.colors["--accent"], "#0066cc");
  assert.equal(vscode.colors["--green"], "#16834a");
  assert.equal(vscode.colors["--diff-add-fg"], "#16834a");
  assert.equal(vscode.colors["--diff-add-bg"], "#16834a33");
  assert.equal(vscode.colors["--diff-del-bg"], "#cc334433");
  assert.throws(() => normalizeTheme({ colors: { "editorCursor.foreground": "#fff" } }), /背景色或文字色/);
});

test("sanitizeAppearance restricts theme tokens and clamps background controls", () => {
  const custom = normalizeTheme({
    name: "Safe",
    colors: { background: "#101010", text: "#f0f0f0" },
  });
  const state = sanitizeAppearance({
    activeTheme: custom.id,
    accent: { id: "picked", color: "#ABC" },
    customThemes: [{ ...custom, colors: { ...custom.colors, "--evil": "url(https://x)" } }],
    background: {
      enabled: true,
      immersive: true,
      image: { file: "../outside.png", name: "bad", mime: "image/png" },
      fit: "invalid",
      imageOpacity: 999,
      blur: -10,
      overlayOpacity: 91,
      surfaceOpacity: 1,
    },
  });
  assert.equal(state.activeTheme, custom.id);
  assert.equal(state.accent.color, "#aabbcc");
  assert.equal(state.customThemes[0].colors["--evil"], undefined);
  assert.equal(state.background.enabled, false);
  assert.equal(state.background.immersive, false);
  assert.equal(state.background.image, null);
  assert.equal(state.background.fit, "cover");
  assert.equal(state.background.imageOpacity, 100);
  assert.equal(state.background.blur, 0);
  assert.equal(state.background.overlayOpacity, 80);
  assert.equal(state.background.surfaceOpacity, 20);
});

test("detectImage validates supported format dimensions and pixel limits", () => {
  const png = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(png);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(320, 16);
  png.writeUInt32BE(180, 20);
  assert.deepEqual(detectImage(png), { mime: "image/png", extension: "png", width: 320, height: 180 });
  png.writeUInt32BE(20000, 16);
  assert.equal(detectImage(png), null);

  const jpeg = Buffer.alloc(21);
  Buffer.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x78, 0x00, 0xa0]).copy(jpeg);
  assert.deepEqual(detectImage(jpeg), { mime: "image/jpeg", extension: "jpg", width: 160, height: 120 });

  const webp = Buffer.alloc(30);
  webp.write("RIFF", 0, "ascii");
  webp.writeUInt32LE(22, 4);
  webp.write("WEBPVP8X", 8, "ascii");
  webp.writeUInt32LE(10, 16);
  webp.writeUIntLE(639, 24, 3);
  webp.writeUIntLE(359, 27, 3);
  assert.deepEqual(detectImage(webp), { mime: "image/webp", extension: "webp", width: 640, height: 360 });
});

test("AppearanceStore imports, selects, persists, and deletes custom themes", (t) => {
  const { dir, configStore, store } = fixture(t);
  const themeFile = path.join(dir, "vscode-theme.jsonc");
  fs.writeFileSync(themeFile, `{
    "name": "Imported Ocean",
    "type": "dark",
    "colors": {
      "editor.background": "#0a1624",
      "editor.foreground": "#edf6ff",
      "sideBar.background": "#10243a",
    },
  }`);

  const imported = store.importTheme(themeFile);
  assert.equal(imported.configured, true);
  assert.equal(imported.customThemes.length, 1);
  assert.equal(imported.activeTheme, imported.customThemes[0].id);
  assert.equal(configStore.read().appearance.activeTheme, imported.activeTheme);

  const updated = store.updatePreferences({
    activeTheme: "light",
    accent: { id: "green", color: "#3fb97f" },
    customThemes: [],
    background: { blur: 17, image: { file: "outside.png" } },
  });
  assert.equal(updated.activeTheme, "light");
  assert.equal(updated.accent.color, "#3fb97f");
  assert.equal(updated.customThemes.length, 1);
  assert.equal(updated.background.blur, 17);
  assert.equal(updated.background.image, null);

  const deleted = store.deleteTheme(imported.customThemes[0].id);
  assert.equal(deleted.customThemes.length, 0);
});

test("AppearanceStore copies validated backgrounds and survives source removal", (t) => {
  const { dir, store } = fixture(t);
  const source = path.join(dir, "wallpaper.any-extension");
  const png = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
    "base64"
  );
  fs.writeFileSync(source, png);

  let state = store.importBackground(source);
  assert.equal(state.background.enabled, true);
  assert.equal(state.background.image.mime, "image/png");
  assert.equal(state.background.image.width, 1);
  assert.equal(state.background.image.height, 1);
  assert.match(state.background.image.file, /^background-[a-f0-9]{16}\.png$/);
  assert.match(state.background.image.dataUrl, /^data:image\/png;base64,/);
  const copied = path.join(dir, "appearance", state.background.image.file);
  assert.equal(fs.existsSync(copied), true);

  fs.rmSync(source);
  state = store.getState();
  assert.match(state.background.image.dataUrl, /^data:image\/png;base64,/);

  state = store.updatePreferences({ background: {
    enabled: true,
    immersive: true,
    fit: "tile",
    position: "bottom right",
    imageOpacity: 35,
    blur: 7,
    overlayOpacity: 12,
    surfaceOpacity: 76,
  } });
  assert.equal(state.background.image.dataUrl, undefined);
  assert.deepEqual(
    {
      fit: state.background.fit,
      immersive: state.background.immersive,
      position: state.background.position,
      imageOpacity: state.background.imageOpacity,
      blur: state.background.blur,
      overlayOpacity: state.background.overlayOpacity,
      surfaceOpacity: state.background.surfaceOpacity,
    },
    {
      fit: "tile",
      immersive: true,
      position: "bottom right",
      imageOpacity: 35,
      blur: 7,
      overlayOpacity: 12,
      surfaceOpacity: 76,
    }
  );

  state = store.clearBackground();
  assert.equal(state.background.image, null);
  assert.equal(state.background.enabled, false);
  assert.equal(fs.existsSync(copied), false);
});

test("AppearanceStore rejects disguised non-images and oversized theme files", (t) => {
  const { dir, store } = fixture(t);
  const fakeImage = path.join(dir, "fake.png");
  fs.writeFileSync(fakeImage, "not really an image");
  assert.throws(() => store.importBackground(fakeImage), /图片无效/);

  const largeTheme = path.join(dir, "large.json");
  fs.writeFileSync(largeTheme, Buffer.alloc(512 * 1024 + 1, 0x20));
  assert.throws(() => store.importTheme(largeTheme), /上限 512KB/);
});

test("AppearanceStore reports configuration write failures", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-appearance-readonly-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const configStore = { read: () => ({}), update: () => undefined };
  const store = new AppearanceStore({ configStore, assetDir: path.join(dir, "appearance") });
  assert.throws(() => store.updatePreferences({ activeTheme: "light" }), /无法写入/);

  const source = path.join(dir, "valid.png");
  fs.writeFileSync(source, Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Y9ZQmcAAAAASUVORK5CYII=",
    "base64"
  ));
  assert.throws(() => store.importBackground(source), /无法写入/);
  assert.deepEqual(fs.readdirSync(path.join(dir, "appearance")), []);
});
