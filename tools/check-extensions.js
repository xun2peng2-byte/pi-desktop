"use strict";

// 校验 src/main/extensions/*.ts 的 TypeScript 语法与相对导入，补齐 ESLint 仅扫描 .js 时的检查盲区。
const fs = require("node:fs");
const path = require("node:path");

const ROOT = path.join(__dirname, "..");

function loadEsbuild() {
  if (process.env.PI_ESBUILD_MODULE) return require(process.env.PI_ESBUILD_MODULE);
  try {
    return require("esbuild");
  } catch (error) {
    const fast = path.join(ROOT, ".fast-esbuild", "node_modules", "esbuild");
    if (fs.existsSync(fast)) return require(fast);
    throw error;
  }
}

const EXTENSIONS_DIR = path.join(ROOT, "src", "main", "extensions");

function collectTsFiles(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectTsFiles(full, out);
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".d.ts")) out.push(full);
  }
  return out;
}

function resolveRelativeImport(fromFile, specifier) {
  const base = path.resolve(path.dirname(fromFile), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.js`,
    `${base}.cjs`,
    `${base}.mjs`,
    `${base}.json`,
    path.join(base, "index.ts"),
    path.join(base, "index.js"),
  ];
  if (specifier.endsWith(".js")) {
    candidates.unshift(base.replace(/\.js$/, ".ts"));
  }
  return candidates.some((candidate) => fs.existsSync(candidate));
}

async function checkExtensions() {
  const esbuild = loadEsbuild();
  const files = collectTsFiles(EXTENSIONS_DIR).sort();
  if (!files.length) return { checked: 0, errors: [] };
  const errors = [];
  for (const file of files) {
    const rel = path.relative(ROOT, file);
    const source = fs.readFileSync(file, "utf8");
    let transformed;
    try {
      transformed = await esbuild.transform(source, {
        loader: "ts",
        sourcefile: rel,
        target: "node22",
      });
    } catch (error) {
      errors.push(`${rel}: ${error.message}`);
      continue;
    }
    // 使用 esbuild 擦除纯类型导入（如 import type ... from "../../../vendor/pi/..."）后的运行时代码检查相对导入，
    // 保证零 vendor/pi 的快路径构建也能准确校验所有真实运行时相对依赖。
    const runtimeCode = transformed.code;
    const importMatches = [
      ...runtimeCode.matchAll(/\b(?:import|export)\s+(?:[^"'`]*?\s+from\s+)?["'](\.[^"']+)["']/g),
      ...runtimeCode.matchAll(/\brequire\(\s*["'](\.[^"']+)["']\s*\)/g),
    ];
    for (const match of importMatches) {
      const specifier = match[1];
      if (!resolveRelativeImport(file, specifier)) {
        errors.push(`${rel}: 相对导入目标不存在 "${specifier}"`);
      }
    }
  }
  return { checked: files.length, errors };
}

if (require.main === module) {
  checkExtensions().then(({ checked, errors }) => {
    if (errors.length) {
      for (const message of errors) console.error(`[check-extensions] ${message}`);
      process.exit(1);
    }
    console.log(`[check-extensions] ${checked} TypeScript extension files verified.`);
  }).catch((error) => {
    console.error(`[check-extensions] ${error.message || error}`);
    process.exit(1);
  });
}

module.exports = { checkExtensions };
