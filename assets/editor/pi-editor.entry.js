// 侧栏与内置编辑器运行时入口：tools/build-editor.js 用 esbuild 打成同目录的 pi-editor.js（经典脚本，挂 window.PiEditor）。
// 渲染层是 file:// 下的经典脚本、不能直接 import，统一在此暴露编辑器核心、主题与语言解析。
import {
  EditorView,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  Decoration,
  ViewPlugin,
  WidgetType,
} from "@codemirror/view";
import { EditorState, Compartment, Prec, RangeSetBuilder, StateField, StateEffect } from "@codemirror/state";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import {
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  defaultHighlightStyle,
  bracketMatching,
  indentOnInput,
} from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { javascript } from "@codemirror/lang-javascript";
import { python } from "@codemirror/lang-python";
import { markdown } from "@codemirror/lang-markdown";
import { json } from "@codemirror/lang-json";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { rust } from "@codemirror/lang-rust";
import { go } from "@codemirror/lang-go";
import { java } from "@codemirror/lang-java";
import { cpp } from "@codemirror/lang-cpp";
import { sql } from "@codemirror/lang-sql";
import { yaml } from "@codemirror/lang-yaml";
import { xml } from "@codemirror/lang-xml";
import { php } from "@codemirror/lang-php";
import { sass } from "@codemirror/lang-sass";
import { less } from "@codemirror/lang-less";
import { shell as shellMode } from "@codemirror/legacy-modes/mode/shell";
import { toml as tomlMode } from "@codemirror/legacy-modes/mode/toml";
import { dockerFile as dockerfileMode } from "@codemirror/legacy-modes/mode/dockerfile";
import { ruby as rubyMode } from "@codemirror/legacy-modes/mode/ruby";
import { swift as swiftMode } from "@codemirror/legacy-modes/mode/swift";
import {
  csharp as csharpMode,
  kotlin as kotlinMode,
  scala as scalaMode,
  dart as dartMode,
  objectiveC as objectiveCMode,
  objectiveCpp as objectiveCppMode,
  shader as shaderMode,
} from "@codemirror/legacy-modes/mode/clike";
import { powerShell as powerShellMode } from "@codemirror/legacy-modes/mode/powershell";
import { properties as propertiesMode } from "@codemirror/legacy-modes/mode/properties";
import { diff as diffMode } from "@codemirror/legacy-modes/mode/diff";
import { lua as luaMode } from "@codemirror/legacy-modes/mode/lua";
import { perl as perlMode } from "@codemirror/legacy-modes/mode/perl";
import { r as rMode } from "@codemirror/legacy-modes/mode/r";
import { groovy as groovyMode } from "@codemirror/legacy-modes/mode/groovy";
import { nginx as nginxMode } from "@codemirror/legacy-modes/mode/nginx";
import { protobuf as protobufMode } from "@codemirror/legacy-modes/mode/protobuf";
import { cmake as cmakeMode } from "@codemirror/legacy-modes/mode/cmake";
import { haskell as haskellMode } from "@codemirror/legacy-modes/mode/haskell";
import { clojure as clojureMode } from "@codemirror/legacy-modes/mode/clojure";
import { erlang as erlangMode } from "@codemirror/legacy-modes/mode/erlang";
import { unifiedMergeView, MergeView, goToNextChunk, goToPreviousChunk } from "@codemirror/merge";
import { oneDark } from "@codemirror/theme-one-dark";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";

// 浅色主题交互与语法配色（One Light 色板，背景与正文色仍由外层 CSS 变量控制以兼容浅色/暖沙/自定义浅色主题）
const oneLightTheme = EditorView.theme({
  ".cm-content": { caretColor: "var(--accent, #3b71e8)" },
  ".cm-cursor, .cm-dropCursor": { borderLeftColor: "var(--accent, #3b71e8)" },
  "&.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "rgba(59, 113, 232, 0.18)",
  },
  ".cm-panels": {
    backgroundColor: "var(--bg-panel, #f7f8fa)",
    color: "var(--text, #0f1115)",
  },
  ".cm-panels.cm-panels-top": { borderBottom: "1px solid var(--border, rgba(15, 17, 21, 0.08))" },
  ".cm-panels.cm-panels-bottom": { borderTop: "1px solid var(--border, rgba(15, 17, 21, 0.08))" },
  ".cm-searchMatch": {
    backgroundColor: "rgba(250, 204, 21, 0.34)",
    outline: "1px solid rgba(202, 138, 4, 0.52)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "rgba(249, 115, 22, 0.3)",
  },
  ".cm-selectionMatch": { backgroundColor: "rgba(59, 113, 232, 0.13)" },
  "&.cm-focused .cm-matchingBracket, &.cm-focused .cm-nonmatchingBracket": {
    backgroundColor: "rgba(59, 113, 232, 0.16)",
    outline: "1px solid rgba(59, 113, 232, 0.35)",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "transparent",
    border: "none",
    color: "#6c727f",
  },
});

const oneLightHighlightStyle = HighlightStyle.define([
  { tag: [tags.keyword, tags.modifier, tags.operatorKeyword], color: "#a626a4" },
  { tag: [tags.definition(tags.variableName)], color: "#383a42" },
  { tag: [tags.function(tags.definition(tags.variableName)), tags.function(tags.variableName), tags.function(tags.propertyName), tags.labelName, tags.macroName], color: "#4078f2" },
  { tag: [tags.typeName, tags.className, tags.namespace, tags.changed, tags.annotation], color: "#c18401" },
  { tag: [tags.color, tags.number, tags.bool, tags.atom, tags.self, tags.attributeName, tags.constant(tags.name), tags.standard(tags.name), tags.special(tags.variableName)], color: "#986801" },
  { tag: [tags.propertyName, tags.tagName, tags.deleted, tags.character], color: "#e45649" },
  { tag: [tags.string, tags.inserted, tags.processingInstruction], color: "#50a14f" },
  { tag: [tags.operator, tags.url, tags.escape, tags.regexp, tags.special(tags.string)], color: "#0184bc" },
  { tag: [tags.meta, tags.comment], color: "#8c93a0", fontStyle: "italic" },
  { tag: tags.heading, fontWeight: "bold", color: "#e45649" },
  { tag: tags.strong, fontWeight: "bold" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: tags.link, color: "#4078f2", textDecoration: "underline" },
  { tag: tags.invalid, color: "#e45649", textDecoration: "underline wavy" },
]);

const oneLight = [oneLightTheme, syntaxHighlighting(oneLightHighlightStyle)];

// 缓存流式语言实例，避免切换标签/重建编辑器时重复包装
const streamCache = new WeakMap();
function streamLang(parser) {
  let lang = streamCache.get(parser);
  if (!lang) {
    lang = StreamLanguage.define(parser);
    streamCache.set(parser, lang);
  }
  return lang;
}

const shell = () => streamLang(shellMode);
const toml = () => streamLang(tomlMode);
const dockerfile = () => streamLang(dockerfileMode);
const ruby = () => streamLang(rubyMode);
const swift = () => streamLang(swiftMode);
const csharp = () => streamLang(csharpMode);
const kotlin = () => streamLang(kotlinMode);
const scala = () => streamLang(scalaMode);
const dart = () => streamLang(dartMode);
const objectiveC = () => streamLang(objectiveCMode);
const objectiveCpp = () => streamLang(objectiveCppMode);
const shader = () => streamLang(shaderMode);
const powershell = () => streamLang(powerShellMode);
const properties = () => streamLang(propertiesMode);
const diff = () => streamLang(diffMode);
const lua = () => streamLang(luaMode);
const perl = () => streamLang(perlMode);
const r = () => streamLang(rMode);
const groovy = () => streamLang(groovyMode);
const nginx = () => streamLang(nginxMode);
const protobuf = () => streamLang(protobufMode);
const cmake = () => streamLang(cmakeMode);
const haskell = () => streamLang(haskellMode);
const clojure = () => streamLang(clojureMode);
const erlang = () => streamLang(erlangMode);

const EXT_FACTORIES = {
  // JavaScript / TypeScript
  js: () => javascript(),
  mjs: () => javascript(),
  cjs: () => javascript(),
  jsx: () => javascript({ jsx: true }),
  ts: () => javascript({ typescript: true }),
  mts: () => javascript({ typescript: true }),
  cts: () => javascript({ typescript: true }),
  tsx: () => javascript({ jsx: true, typescript: true }),
  // Python
  py: () => python(),
  pyw: () => python(),
  pyi: () => python(),
  python: () => python(),
  // Rust / Go / Java / C / C++
  rs: () => rust(),
  rust: () => rust(),
  go: () => go(),
  golang: () => go(),
  java: () => java(),
  c: () => cpp(),
  h: () => cpp(),
  cpp: () => cpp(),
  cc: () => cpp(),
  cxx: () => cpp(),
  hpp: () => cpp(),
  hh: () => cpp(),
  hxx: () => cpp(),
  ino: () => cpp(),
  "c++": () => cpp(),
  // C# / Kotlin / Swift / Scala / Dart / Objective-C / Shaders
  cs: () => csharp(),
  csx: () => csharp(),
  csharp: () => csharp(),
  kt: () => kotlin(),
  kts: () => kotlin(),
  kotlin: () => kotlin(),
  swift: () => swift(),
  scala: () => scala(),
  sc: () => scala(),
  sbt: () => scala(),
  dart: () => dart(),
  m: () => objectiveC(),
  mm: () => objectiveCpp(),
  glsl: () => shader(),
  vert: () => shader(),
  frag: () => shader(),
  hlsl: () => shader(),
  wgsl: () => shader(),
  // Web: HTML / CSS / Sass / Less / XML / JSON / PHP
  html: () => html(),
  htm: () => html(),
  xhtml: () => html(),
  vue: () => html(),
  svelte: () => html(),
  ejs: () => html(),
  hbs: () => html(),
  astro: () => html(),
  css: () => css(),
  scss: () => sass(),
  sass: () => sass({ indented: true }),
  less: () => less(),
  json: () => json(),
  jsonl: () => json(),
  ndjson: () => json(),
  jsonc: () => javascript(),
  json5: () => javascript(),
  xml: () => xml(),
  svg: () => xml(),
  plist: () => xml(),
  xsl: () => xml(),
  xsd: () => xml(),
  xaml: () => xml(),
  csproj: () => xml(),
  fsproj: () => xml(),
  vbproj: () => xml(),
  props: () => xml(),
  targets: () => xml(),
  pom: () => xml(),
  php: () => php(),
  phtml: () => php(),
  // Data / Config / DevOps / Scripting
  sql: () => sql(),
  ddl: () => sql(),
  dml: () => sql(),
  yml: () => yaml(),
  yaml: () => yaml(),
  toml: () => toml(),
  sh: () => shell(),
  bash: () => shell(),
  zsh: () => shell(),
  ksh: () => shell(),
  shell: () => shell(),
  shellscript: () => shell(),
  mk: () => shell(),
  dockerfile: () => dockerfile(),
  ps1: () => powershell(),
  psm1: () => powershell(),
  psd1: () => powershell(),
  powershell: () => powershell(),
  pwsh: () => powershell(),
  rb: () => ruby(),
  ruby: () => ruby(),
  rake: () => ruby(),
  gemspec: () => ruby(),
  ru: () => ruby(),
  lua: () => lua(),
  pl: () => perl(),
  pm: () => perl(),
  perl: () => perl(),
  r: () => r(),
  groovy: () => groovy(),
  gradle: () => groovy(),
  nginx: () => nginx(),
  proto: () => protobuf(),
  protobuf: () => protobuf(),
  cmake: () => cmake(),
  hs: () => haskell(),
  lhs: () => haskell(),
  haskell: () => haskell(),
  clj: () => clojure(),
  cljs: () => clojure(),
  cljc: () => clojure(),
  edn: () => clojure(),
  clojure: () => clojure(),
  erl: () => erlang(),
  hrl: () => erlang(),
  erlang: () => erlang(),
  ini: () => properties(),
  cfg: () => properties(),
  conf: () => properties(),
  properties: () => properties(),
  env: () => properties(),
  diff: () => diff(),
  patch: () => diff(),
};

const EXACT_FILENAMES = {
  dockerfile: () => dockerfile(),
  containerfile: () => dockerfile(),
  makefile: () => shell(),
  gnumakefile: () => shell(),
  "cmakelists.txt": () => cmake(),
  "cargo.lock": () => toml(),
  "poetry.lock": () => toml(),
  "uv.lock": () => toml(),
  "pdm.lock": () => toml(),
  pipfile: () => toml(),
  gemfile: () => ruby(),
  rakefile: () => ruby(),
  podfile: () => ruby(),
  vagrantfile: () => ruby(),
  fastfile: () => ruby(),
  brewfile: () => ruby(),
  jenkinsfile: () => groovy(),
  "nginx.conf": () => nginx(),
  ".bashrc": () => shell(),
  ".bash_profile": () => shell(),
  ".bash_aliases": () => shell(),
  ".zshrc": () => shell(),
  ".zprofile": () => shell(),
  ".profile": () => shell(),
  ".envrc": () => shell(),
  ".env": () => properties(),
  ".gitignore": () => properties(),
  ".gitattributes": () => properties(),
  ".gitconfig": () => properties(),
  ".gitmodules": () => properties(),
  ".editorconfig": () => properties(),
  ".npmrc": () => properties(),
  ".yarnrc": () => properties(),
  ".dockerignore": () => properties(),
  ".eslintignore": () => properties(),
  ".prettierignore": () => properties(),
  ".eslintrc": () => json(),
  ".prettierrc": () => json(),
  ".babelrc": () => json(),
};

function codeFenceLanguage(info) {
  const token = String(info || "").trim().toLowerCase().replace(/^\./, "");
  if (!token || token === "md" || token === "markdown" || token === "mdx") return null;
  const factory = EXT_FACTORIES[token];
  if (!factory) return null;
  const result = factory();
  if (!result) return null;
  if (result.language && result.language.parser) return result.language;
  if (result.parser) return result;
  return null;
}

const markdownWithCode = (config = {}) => markdown({ codeLanguages: codeFenceLanguage, ...config });

function shebangLanguage(text) {
  if (typeof text !== "string" || !text.startsWith("#!")) return null;
  const firstLine = text.slice(0, Math.min(text.length, 200)).split(/\r?\n/, 1)[0].toLowerCase();
  if (/\bpython[\d.]*\b/.test(firstLine)) return python();
  if (/\b(?:node|nodejs|deno|bun)\b/.test(firstLine)) return javascript();
  if (/\b(?:ba|z|da|k|a)?sh\b/.test(firstLine)) return shell();
  if (/\bruby\b/.test(firstLine)) return ruby();
  if (/\bperl\b/.test(firstLine)) return perl();
  if (/\bphp\b/.test(firstLine)) return php();
  if (/\blua\b/.test(firstLine)) return lua();
  if (/\bpwsh\b/.test(firstLine)) return powershell();
  return null;
}

function normalizeFileName(input) {
  if (!input) return { base: "", ext: "", text: "" };
  if (typeof input === "string") {
    const clean = input.replace(/\\/g, "/");
    const base = clean.includes("/") ? clean.slice(clean.lastIndexOf("/") + 1) : clean;
    const lowerBase = base.toLowerCase();
    const dot = lowerBase.lastIndexOf(".");
    const ext = dot > 0 ? lowerBase.slice(dot + 1) : (dot === -1 ? lowerBase : "");
    return { base: lowerBase, ext, text: "" };
  }
  const rawName = String(input.name || input.resolved || "").replace(/\\/g, "/");
  const base = (rawName.includes("/") ? rawName.slice(rawName.lastIndexOf("/") + 1) : rawName).toLowerCase();
  const explicitExt = String(input.ext || "").replace(/^\./, "").toLowerCase();
  const dot = base.lastIndexOf(".");
  const derivedExt = dot > 0 ? base.slice(dot + 1) : "";
  return { base, ext: explicitExt || derivedExt, text: typeof input.text === "string" ? input.text : "" };
}

function languageFor(input) {
  const { base, ext, text } = normalizeFileName(input);
  if (base) {
    if (EXACT_FILENAMES[base]) return EXACT_FILENAMES[base]();
    if (base.startsWith("dockerfile.") || base.endsWith(".dockerfile")) return dockerfile();
    if (base.startsWith(".env.")) return properties();
  }
  if (ext === "md" || ext === "markdown" || ext === "mdx") return markdownWithCode();
  if (ext && EXT_FACTORIES[ext]) return EXT_FACTORIES[ext]();
  const byShebang = shebangLanguage(text);
  if (byShebang) return byShebang;
  return [];
}

function themeFor(isDark) {
  return isDark ? [oneDark] : [oneLight];
}

window.PiEditor = {
  EditorView,
  EditorState,
  Compartment,
  Prec,
  RangeSetBuilder,
  StateField,
  StateEffect,
  Decoration,
  ViewPlugin,
  WidgetType,
  keymap,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
  HighlightStyle,
  StreamLanguage,
  syntaxHighlighting,
  defaultHighlightStyle,
  bracketMatching,
  indentOnInput,
  unifiedMergeView,
  MergeView,
  goToNextChunk,
  goToPreviousChunk,
  oneDark,
  oneLight,
  oneLightTheme,
  oneLightHighlightStyle,
  themeFor,
  languageFor,
  searchKeymap,
  highlightSelectionMatches,
  languages: {
    javascript,
    python,
    markdown: markdownWithCode,
    json,
    css,
    html,
    rust,
    go,
    java,
    cpp,
    sql,
    yaml,
    xml,
    php,
    sass,
    less,
    shell,
    toml,
    dockerfile,
    ruby,
    swift,
    csharp,
    kotlin,
    scala,
    dart,
    objectiveC,
    objectiveCpp,
    shader,
    powershell,
    properties,
    diff,
    lua,
    perl,
    r,
    groovy,
    nginx,
    protobuf,
    cmake,
    haskell,
    clojure,
    erlang,
  },
};
