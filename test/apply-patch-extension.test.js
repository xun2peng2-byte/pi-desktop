"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const test = require("node:test");

const core = require("../src/main/extensions/apply-patch-core");

const ROOT = path.join(__dirname, "..");
const EXTENSION_PATH = path.join(ROOT, "src", "main", "extensions", "apply-patch.ts");

async function temporaryProject(t) {
  const directory = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-apply-patch-"));
  t.after(() => fsp.rm(directory, { recursive: true, force: true }));
  return directory;
}

function patch(...lines) {
  return ["*** Begin Patch", ...lines, "*** End Patch"].join("\n");
}

function proxyFs(overrides) {
  return new Proxy(fsp, {
    get(target, property) {
      if (Object.prototype.hasOwnProperty.call(overrides, property)) return overrides[property];
      const value = target[property];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

test("parser supports CRLF, add, update, delete, move, and multiple chunks", () => {
  const parsed = core.parsePatch([
    "*** Begin Patch",
    "*** Add File: added.txt",
    "+hello",
    "*** Update File: old.txt",
    "*** Move to: moved.txt",
    "@@ function one",
    "-old",
    "+new",
    "@@",
    " tail",
    "*** Delete File: gone.txt",
    "*** End Patch",
  ].join("\r\n"));

  assert.equal(parsed.hunks.length, 3);
  assert.deepEqual(parsed.hunks[0], { type: "add", path: "added.txt", lines: ["hello"], line: 2 });
  assert.equal(parsed.hunks[1].movePath, "moved.txt");
  assert.equal(parsed.hunks[1].chunks.length, 2);
  assert.equal(parsed.hunks[2].type, "delete");
});

test("accepts whitespace-padded outer markers without misreading indented context", async (t) => {
  const cwd = await temporaryProject(t);
  await fsp.writeFile(path.join(cwd, "file.txt"), "one\n");
  await core.applyPatch([
    " *** Begin Patch ",
    "*** Update File: file.txt",
    "@@",
    "-one",
    "+two",
    " *** End Patch ",
  ].join("\n"), cwd);
  assert.equal(await fsp.readFile(path.join(cwd, "file.txt"), "utf8"), "two\n");
});

test("parser rejects malformed and incomplete patches with line-aware errors", () => {
  assert.throws(() => core.parsePatch("*** Add File: a.txt\n+x"), /first line/i);
  assert.throws(() => core.parsePatch("*** Begin Patch\n*** Add File: a.txt\n+x"), /last line/i);
  assert.throws(
    () => core.parsePatch(patch("*** Update File: a.txt", "@@", "*** End of File")),
    /End of File.*non-empty.*line 4/i,
  );
  assert.throws(
    () => core.parsePatch(`${patch("*** Add File: a.txt", "+x")}\nnot allowed`),
    /Content is not allowed.*line 5/i,
  );
});

test("applies a validated multi-file add, update, delete, and move", async (t) => {
  const cwd = await temporaryProject(t);
  await fsp.writeFile(path.join(cwd, "source.txt"), "alpha\nbeta\ngamma\n");
  await fsp.writeFile(path.join(cwd, "rename.txt"), "old name\n");
  await fsp.writeFile(path.join(cwd, "destination.txt"), "replace me\n");
  await fsp.writeFile(path.join(cwd, "obsolete.txt"), "gone\n");

  const result = await core.applyPatch(patch(
    "*** Add File: nested/new.txt",
    "+new file",
    "*** Update File: source.txt",
    "@@",
    " alpha",
    "-beta",
    "+BETA",
    " gamma",
    "*** Update File: rename.txt",
    "*** Move to: destination.txt",
    "@@",
    "-old name",
    "+new name",
    "*** Delete File: obsolete.txt",
  ), cwd);

  assert.equal(await fsp.readFile(path.join(cwd, "source.txt"), "utf8"), "alpha\nBETA\ngamma\n");
  assert.equal(await fsp.readFile(path.join(cwd, "nested", "new.txt"), "utf8"), "new file\n");
  assert.equal(await fsp.readFile(path.join(cwd, "destination.txt"), "utf8"), "new name\n");
  assert.equal(fs.existsSync(path.join(cwd, "rename.txt")), false);
  assert.equal(fs.existsSync(path.join(cwd, "obsolete.txt")), false);
  assert.match(result.content[0].text, /M rename\.txt -> destination\.txt/);
  assert.equal(result.details.changes.length, 5);
});

test("validates every hunk before writing any file", async (t) => {
  const cwd = await temporaryProject(t);
  await fsp.writeFile(path.join(cwd, "target.txt"), "original\n");
  const input = patch(
    "*** Add File: should-not-exist.txt",
    "+created",
    "*** Update File: target.txt",
    "@@",
    "-missing context",
    "+replacement",
  );

  await assert.rejects(core.applyPatch(input, cwd), /Could not find expected context/);
  assert.equal(await fsp.readFile(path.join(cwd, "target.txt"), "utf8"), "original\n");
  assert.equal(fs.existsSync(path.join(cwd, "should-not-exist.txt")), false);
});

test("rejects absolute, traversal, drive, ADS, and non-portable paths", async (t) => {
  const cwd = await temporaryProject(t);
  const unsafe = ["../outside.txt", "/outside.txt", "C:\\outside.txt", "file.txt:stream", "CON.txt", "trailing.", "bad*.txt"];
  for (const file of unsafe) {
    await assert.rejects(
      core.applyPatch(patch(`*** Add File: ${file}`, "+bad"), cwd),
      /project root|unsupported ':'|not portable/i,
    );
  }
});

test("preserves UTF-8 BOM, line endings, and final-newline state", async (t) => {
  const cwd = await temporaryProject(t);
  const file = path.join(cwd, "windows.txt");
  const noFinalNewline = path.join(cwd, "no-final-newline.txt");
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  await fsp.writeFile(file, Buffer.concat([bom, Buffer.from("one\r\ntwo\r\n", "utf8")]));
  await fsp.writeFile(noFinalNewline, "one\ntwo");

  await core.applyPatch(patch(
    "*** Update File: windows.txt",
    "@@",
    " one",
    "-two",
    "+second",
    "*** Update File: no-final-newline.txt",
    "@@",
    "-two",
    "+second",
    "*** End of File",
  ), cwd);

  const result = await fsp.readFile(file);
  assert.equal(result.subarray(0, 3).equals(bom), true);
  assert.equal(result.subarray(3).toString("utf8"), "one\r\nsecond\r\n");
  assert.equal(await fsp.readFile(noFinalNewline, "utf8"), "one\nsecond");
});

test("matches trailing whitespace, indentation, and Unicode punctuation progressively", async (t) => {
  const cwd = await temporaryProject(t);
  await fsp.writeFile(path.join(cwd, "fuzzy.txt"), "    alpha   \nvalue — quoted “text”\n");

  const result = await core.applyPatch(patch(
    "*** Update File: fuzzy.txt",
    "@@",
    "-alpha",
    "+beta",
    "@@",
    "-value - quoted \"text\"",
    "+normalized",
  ), cwd);

  assert.equal(await fsp.readFile(path.join(cwd, "fuzzy.txt"), "utf8"), "beta\nnormalized\n");
  assert.equal(result.details.stats.fuzzyMatches, 2);
});

test("places pure insertions at the current context or exact end of file", async (t) => {
  const cwd = await temporaryProject(t);
  await fsp.writeFile(path.join(cwd, "positions.txt"), "one\ntwo\n");
  await fsp.writeFile(path.join(cwd, "tail.txt"), "one\ntwo\nthree\n");

  await core.applyPatch(patch(
    "*** Update File: positions.txt",
    "@@",
    "+zero",
    "@@ one",
    "+middle",
    "@@",
    "+last",
    "*** End of File",
    "*** Update File: tail.txt",
    "@@",
    "-three",
    "+THREE",
    "*** End of File",
  ), cwd);

  assert.equal(await fsp.readFile(path.join(cwd, "positions.txt"), "utf8"), "zero\none\nmiddle\ntwo\nlast\n");
  assert.equal(await fsp.readFile(path.join(cwd, "tail.txt"), "utf8"), "one\ntwo\nTHREE\n");
});

test("simulates repeated operations on the same path before committing", async (t) => {
  const cwd = await temporaryProject(t);
  await core.applyPatch(patch(
    "*** Add File: sequence.txt",
    "+one",
    "*** Update File: sequence.txt",
    "@@",
    "-one",
    "+two",
  ), cwd);
  assert.equal(await fsp.readFile(path.join(cwd, "sequence.txt"), "utf8"), "two\n");
});

test("adds overwrite existing files and moves preserve source permissions", async (t) => {
  const cwd = await temporaryProject(t);
  const overwritten = path.join(cwd, "existing.txt");
  const source = path.join(cwd, "executable.sh");
  await fsp.writeFile(overwritten, "before\n");
  await fsp.writeFile(source, "echo before\n");
  if (process.platform !== "win32") await fsp.chmod(source, 0o755);

  await core.applyPatch(patch(
    "*** Add File: existing.txt",
    "+after",
    "*** Update File: executable.sh",
    "*** Move to: moved.sh",
    "@@",
    "-echo before",
    "+echo after",
  ), cwd);

  assert.equal(await fsp.readFile(overwritten, "utf8"), "after\n");
  assert.equal(await fsp.readFile(path.join(cwd, "moved.sh"), "utf8"), "echo after\n");
  if (process.platform !== "win32") {
    assert.equal((await fsp.stat(path.join(cwd, "moved.sh"))).mode & 0o777, 0o755);
  }
});

test("rejects binary update targets without corrupting them", async (t) => {
  const cwd = await temporaryProject(t);
  const file = path.join(cwd, "binary.dat");
  const original = Buffer.from([0xff, 0xfe, 0x00, 0x80]);
  await fsp.writeFile(file, original);

  await assert.rejects(core.applyPatch(patch(
    "*** Update File: binary.dat",
    "@@",
    "-x",
    "+y",
  ), cwd), /non-UTF-8/);
  assert.deepEqual(await fsp.readFile(file), original);
});

test("rejects targets reached through a symbolic-link directory", async (t) => {
  const cwd = await temporaryProject(t);
  const external = await fsp.mkdtemp(path.join(os.tmpdir(), "pi-apply-patch-external-"));
  t.after(() => fsp.rm(external, { recursive: true, force: true }));
  const link = path.join(cwd, "linked");
  try {
    await fsp.symlink(external, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    t.skip(`symbolic links unavailable: ${error.code || error.message}`);
    return;
  }

  await assert.rejects(core.applyPatch(patch(
    "*** Add File: linked/outside.txt",
    "+blocked",
  ), cwd), /symbolic links/i);
  assert.equal(fs.existsSync(path.join(external, "outside.txt")), false);
});

test("rolls back files already committed when a later publish fails", async (t) => {
  const cwd = await temporaryProject(t);
  const injectedFs = proxyFs({
    async link(source, destination) {
      if (source.includes(".pi-apply-patch-") && source.endsWith(".tmp") && destination.endsWith(`${path.sep}b.txt`)) {
        const error = new Error("injected link failure");
        error.code = "EIO";
        throw error;
      }
      return fsp.link(source, destination);
    },
  });

  await assert.rejects(core.applyPatch(patch(
    "*** Add File: a.txt",
    "+a",
    "*** Add File: b.txt",
    "+b",
  ), cwd, { fs: injectedFs }), /rolled back.*injected link failure/i);

  assert.deepEqual(await fsp.readdir(cwd), []);
});

test("does not overwrite a file that appears during transactional publish", async (t) => {
  const cwd = await temporaryProject(t);
  const destination = path.join(cwd, "appeared.txt");
  let injected = false;
  const injectedFs = proxyFs({
    async link(source, target) {
      if (!injected && source.endsWith(".tmp") && target.endsWith(`${path.sep}appeared.txt`)) {
        injected = true;
        await fsp.writeFile(destination, "external writer\n");
      }
      return fsp.link(source, target);
    },
  });

  await assert.rejects(core.applyPatch(patch(
    "*** Add File: appeared.txt",
    "+patch content",
  ), cwd, { fs: injectedFs }), /commit failed.*rolled back|commit failed and was rolled back/i);

  assert.equal(await fsp.readFile(destination, "utf8"), "external writer\n");
  assert.deepEqual(await fsp.readdir(cwd), ["appeared.txt"]);
});

test("restores overwritten originals when a transactional commit fails", async (t) => {
  const cwd = await temporaryProject(t);
  await fsp.writeFile(path.join(cwd, "a.txt"), "old-a\n");
  await fsp.writeFile(path.join(cwd, "b.txt"), "old-b\n");
  const injectedFs = proxyFs({
    async link(source, destination) {
      if (source.includes(".pi-apply-patch-") && source.endsWith(".tmp") && destination.endsWith(`${path.sep}b.txt`)) {
        const error = new Error("injected overwrite failure");
        error.code = "EIO";
        throw error;
      }
      return fsp.link(source, destination);
    },
  });

  await assert.rejects(core.applyPatch(patch(
    "*** Update File: a.txt",
    "@@",
    "-old-a",
    "+new-a",
    "*** Update File: b.txt",
    "@@",
    "-old-b",
    "+new-b",
  ), cwd, { fs: injectedFs }), /rolled back.*injected overwrite failure/i);

  assert.equal(await fsp.readFile(path.join(cwd, "a.txt"), "utf8"), "old-a\n");
  assert.equal(await fsp.readFile(path.join(cwd, "b.txt"), "utf8"), "old-b\n");
  assert.deepEqual((await fsp.readdir(cwd)).sort(), ["a.txt", "b.txt"]);
});

test("extension loads through pi, exposes strict schema, and serializes concurrent patches", async (t) => {
  const cwd = await temporaryProject(t);
  await fsp.writeFile(path.join(cwd, "counter.txt"), "value=0\n");
  const { loadExtensions } = await import("../vendor/pi/dist/core/extensions/loader.js");
  const loaded = await loadExtensions([EXTENSION_PATH], ROOT);
  assert.deepEqual(loaded.errors, []);
  const definition = loaded.extensions[0].tools.get("apply_patch").definition;
  assert.equal(definition.parameters.additionalProperties, false);
  assert.match(definition.description, /transactional/i);

  const first = patch("*** Update File: counter.txt", "@@", "-value=0", "+value=1");
  const second = patch("*** Update File: counter.txt", "@@", "-value=1", "+value=2");
  await Promise.all([
    definition.execute("patch-1", { patch: first }, undefined, undefined, { cwd }),
    definition.execute("patch-2", { patch: second }, undefined, undefined, { cwd }),
  ]);
  assert.equal(await fsp.readFile(path.join(cwd, "counter.txt"), "utf8"), "value=2\n");
});

test("indexed line matching handles a large file and many chunks without quadratic scanning", () => {
  const lineCount = 200_000;
  const chunkCount = 250;
  const lines = Array.from({ length: lineCount }, (_, index) => `line-${index}`);
  const chunks = Array.from({ length: chunkCount }, (_, index) => {
    const target = Math.floor((index + 1) * lineCount / (chunkCount + 1));
    return {
      context: null,
      oldLines: [`line-${target}`],
      newLines: [`changed-${target}`],
      eof: false,
      line: index + 1,
    };
  });

  const startedAt = performance.now();
  const result = core.applyUpdateChunks(lines, chunks, "large.txt");
  const elapsedMs = performance.now() - startedAt;
  assert.equal(result.lines.length, lineCount);
  assert.equal(result.lines.includes(chunks[chunks.length - 1].newLines[0]), true);
  assert.ok(elapsedMs < 5000, `indexed matching took ${elapsedMs.toFixed(1)}ms`);
});
