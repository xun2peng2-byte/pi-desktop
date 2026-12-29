"use strict";

const { parentPort, workerData } = require("node:worker_threads");
const path = require("node:path");
const ts = require("typescript");
const { docs, root, offset } = workerData;
const normalize = file => path.resolve(file).replace(/\\/g, "/");
const sources = new Map(docs.map(([file, text]) => [normalize(file), text]));
const target = normalize(docs[0][0]);
const options = { allowJs: true, checkJs: true, noEmit: true, skipLibCheck: true, target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler, jsx: ts.JsxEmit.Preserve, types: [] };
const lib = normalize(path.dirname(ts.getDefaultLibFilePath(options))) + "/";
function read(file) {
  const key = normalize(file);
  if (sources.has(key)) return sources.get(key);
  if (key.startsWith(lib) && /^lib[.\w-]*\.d\.ts$/.test(path.basename(file))) return ts.sys.readFile(file);
  return undefined;
}
const service = ts.createLanguageService({
  getCompilationSettings: () => options,
  getScriptFileNames: () => [...sources.keys()],
  getScriptVersion: () => "1",
  getScriptSnapshot(file) { const text = read(file); return text == null ? undefined : ts.ScriptSnapshot.fromString(text); },
  getDefaultLibFileName: ts.getDefaultLibFilePath, getCurrentDirectory: () => normalize(root),
  fileExists: file => read(file) != null, readFile: read, readDirectory: () => [],
});
function location(file, start) {
  const doc = service.getProgram().getSourceFile(file);
  const pos = doc.getLineAndCharacterOfPosition(start || 0);
  return { path: file, line: pos.line + 1, column: pos.character + 1 };
}
const diagnostics = [...service.getSyntacticDiagnostics(target), ...service.getSemanticDiagnostics(target)].slice(0, 100)
  .map(d => ({ ...location(target, d.start), text: "TS" + d.code + " · " + ts.flattenDiagnosticMessageText(d.messageText, "\n") }));
const definitions = (service.getDefinitionAtPosition(target, Number(offset) || 0) || [])
  .filter(d => sources.has(normalize(d.fileName))).map(d => ({ ...location(d.fileName, d.textSpan.start), text: d.name }));
parentPort.postMessage({ diagnostics, definitions, files: sources.size });
service.dispose();
