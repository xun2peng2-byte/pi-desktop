"use strict";

const fs = require("node:fs");
const path = require("node:path");
const globals = require("globals");

/**
 * 渲染层是按 renderer-script-manifest.js 顺序加载的普通脚本，共享同一个全局作用域。
 * 把每个脚本的顶层声明登记为彼此可见的全局，no-undef 才能跨文件发现拼错的名字和缺失的依赖。
 */
function rendererScriptGlobals(dir) {
  const declared = {};
  const patterns = [
    /^(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/gm,
    /^(?:const|let|var|class)\s+([A-Za-z_$][\w$]*)/gm,
    // 也包括 IIFE 内部挂到全局对象上的模块（如 window.Markdown、UMD 的 root.ChatReference）。
    /^\s*(?:if \([^)]*\)\s*)?(?:window|globalThis)\.([A-Za-z_$][\w$]*)\s*=(?!=)/gm,
    /\broot\.([A-Za-z_$][\w$]*)\s*=(?!=)/g,
  ];
  for (const file of fs.readdirSync(dir).filter((name) => name.endsWith(".js"))) {
    const source = fs.readFileSync(path.join(dir, file), "utf8");
    for (const pattern of patterns) for (const match of source.matchAll(pattern)) declared[match[1]] = "writable";
    for (const match of source.matchAll(/^(?:const|let|var)\s*\{([^}]*)\}\s*=/gm)) {
      for (const part of match[1].split(",")) {
        const name = part.split(":").pop().split("=")[0].trim();
        if (name) declared[name] = "writable";
      }
    }
  }
  return declared;
}

const unusedVars = ["error", { args: "none", caughtErrors: "none", varsIgnorePattern: "^_", destructuredArrayIgnorePattern: "^_", ignoreRestSiblings: true }];

const correctnessRules = {
  "constructor-super": "error",
  "for-direction": "error",
  "getter-return": "error",
  "no-async-promise-executor": "error",
  "no-class-assign": "error",
  "no-compare-neg-zero": "error",
  "no-const-assign": "error",
  "no-constant-binary-expression": "error",
  "no-dupe-args": "error",
  "no-dupe-class-members": "error",
  "no-dupe-else-if": "error",
  "no-dupe-keys": "error",
  "no-duplicate-case": "error",
  "no-empty": ["error", { allowEmptyCatch: false }],
  "no-empty-character-class": "error",
  "no-ex-assign": "error",
  "no-extra-boolean-cast": "error",
  "no-func-assign": "error",
  "no-import-assign": "error",
  "no-invalid-regexp": "error",
  "no-irregular-whitespace": "error",
  "no-loss-of-precision": "error",
  "no-new-native-nonconstructor": "error",
  "no-obj-calls": "error",
  "no-self-assign": "error",
  "no-setter-return": "error",
  "no-shadow-restricted-names": "error",
  "no-sparse-arrays": "error",
  "no-this-before-super": "error",
  "no-unexpected-multiline": "error",
  "no-unreachable": "error",
  "no-unreachable-loop": "error",
  "no-unsafe-finally": "error",
  "no-unsafe-negation": "error",
  "no-unsafe-optional-chaining": "error",
  "no-unused-labels": "error",
  "no-useless-backreference": "error",
  "no-with": "error",
  "require-yield": "error",
  "use-isnan": "error",
  "valid-typeof": "error",
};

module.exports = [
  // 只含 ignores 的对象才是全局忽略；带上 linterOptions 就不再是，vendor / release 等目录实际并没有被忽略。
  {
    ignores: ["node_modules/**", "vendor/**", "release/**", "assets/**", "deploy/**", "src/renderer/vendor/**"],
  },
  {
    linterOptions: { reportUnusedDisableDirectives: false },
  },
  {
    files: ["src/main/**/*.js", "tools/**/*.js", "devtools/**/*.js", "test/*.test.js", "test/*-smoke.js", "test/helpers/*.js", "eslint.config.js"],
    ignores: ["devtools/panel.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: globals.node,
    },
    rules: { ...correctnessRules, "no-undef": "error", "no-unused-vars": unusedVars },
  },
  {
    files: ["src/renderer/**/*.mjs"],
    languageOptions: { ecmaVersion: "latest", sourceType: "module", globals: globals.browser },
    rules: { ...correctnessRules, "no-undef": "error", "no-unused-vars": unusedVars },
  },
  {
    files: ["src/renderer/**/*.js", "devtools/panel.js"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "script",
      // module：同时被主进程 require 的脚本按 typeof module 判断后导出。
      globals: { ...globals.browser, TerminalSwarm: "readonly", ...rendererScriptGlobals(path.join(__dirname, "src", "renderer")), module: "readonly" },
    },
    // 顶层声明是跨脚本共享的全局，只检查函数内的局部变量是否闲置。
    rules: { ...correctnessRules, "no-undef": "error", "no-unused-vars": [unusedVars[0], { ...unusedVars[1], vars: "local" }] },
  },
  {
    files: ["src/renderer/terminal-workspace.js"],
    languageOptions: { sourceType: "module", globals: globals.browser },
    rules: { "no-unused-vars": unusedVars },
  },
];
