"use strict";

// 终端补全规则库：从 Fig 开源规则（@withfig/autocomplete，MIT）里挑常用命令，写进 assets/terminal-specs/。
// 整包 76MB（aws/gcloud/az 就占 62MB），不进 package.json —— git 更新的用户会被依赖自愈装上整包；
// 这里按锁定版本临时下载、裁剪后提交生成结果。升级：改 SPEC_VERSION，重跑 `node tools/build-terminal-specs.js`。

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { pathToFileURL } = require("node:url");
const { spawnSync } = require("node:child_process");

const ROOT = path.join(__dirname, "..");
const OUT_DIR = path.join(ROOT, "assets", "terminal-specs");
const SPEC_PACKAGE = "@withfig/autocomplete";
const SPEC_VERSION = "2.692.3";

const COMMANDS = [
  // 文件与文本
  "ls", "cd", "pwd", "cp", "mv", "rm", "mkdir", "rmdir", "touch", "ln", "chmod", "chown", "cat", "less", "more", "head", "tail",
  "grep", "rg", "find", "fd", "sed", "sort", "uniq", "wc", "cut", "tr", "tee", "diff", "xargs", "tree", "file", "stat", "du", "df",
  "tar", "zip", "unzip", "base64", "shasum", "xxd", "jq", "bat", "eza", "fzf", "echo", "env", "export", "source", "which",
  "whereis", "man", "time", "sudo", "su",
  // 进程与系统
  "ps", "top", "htop", "kill", "killall", "pkill", "lsof", "crontab", "uname", "hostname", "id", "chsh", "passwd",
  "open", "defaults", "launchctl", "brew", "mas", "softwareupdate", "xcode-select", "xcrun", "xcodebuild", "codesign", "pmset",
  "caffeinate", "mdfind", "networksetup", "osascript", "plutil", "apt", "dpkg", "systemctl", "lsblk", "mount",
  // 网络
  "curl", "wget", "ssh", "scp", "sftp", "rsync", "ping", "dig", "nc", "ssh-keygen",
  // 编辑器与终端
  "vim", "nvim", "nano", "code", "subl", "zed", "tmux", "screen",
  // 版本控制
  "git", "gh", "svn",
  // JavaScript
  "node", "npm", "npx", "pnpm", "pnpx", "yarn", "bun", "bunx", "deno", "nvm", "fnm", "volta", "tsc", "ts-node", "tsx", "eslint",
  "prettier", "vite", "webpack", "esbuild", "turbo", "nx", "jest", "playwright", "electron", "next", "vue", "ng", "pm2",
  // Python
  "python", "python3", "pip", "pip3", "pipx", "pipenv", "poetry", "uv", "pyenv", "conda", "mamba", "pytest", "black", "ruff",
  "mypy", "jupyter",
  // 其他语言与构建
  "cargo", "rustc", "rustup", "go", "java", "mvn", "gradle", "ruby", "gem", "bundle", "rails", "rake", "php", "composer", "dotnet",
  "swift", "flutter", "dart", "make", "cmake", "gcc", "g++", "clang", "clang++",
  // 容器与云
  "docker", "docker-compose", "podman", "kubectl", "kubectx", "kubens", "helm", "minikube", "kind", "terraform", "ansible",
  "ansible-playbook", "vercel", "netlify", "wrangler", "firebase", "flyctl",
  // 数据库与其他
  "mysql", "psql", "pg_dump", "sqlite3", "mongosh", "ffmpeg", "pandoc", "ollama", "nginx", "ngrok",
];

function log(message) {
  process.stdout.write(`[terminal-specs] ${message}\n`);
}

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], shell: process.platform === "win32" });
  if (result.error || result.status !== 0) throw new Error(`${command} ${args.join(" ")} 失败：${result.error ? result.error.message : `退出码 ${result.status}`}`);
  return result.stdout;
}

/** 规则文件里写死的 loadSpec:"xxx" 会在运行时加载另一份规则，一并带上。 */
function referencedSpecs(source) {
  return [...source.matchAll(/loadSpec:"([^"]+)"/g)].map((match) => match[1]);
}

async function main() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-terminal-specs-"));
  try {
    log(`下载 ${SPEC_PACKAGE}@${SPEC_VERSION}…`);
    const packed = JSON.parse(run("npm", ["pack", `${SPEC_PACKAGE}@${SPEC_VERSION}`, "--json", "--silent"], workDir))[0];
    run("tar", ["xzf", packed.filename], workDir);
    const buildDir = path.join(workDir, "package", "build");

    const pending = [...COMMANDS];
    const included = new Set();
    while (pending.length) {
      const name = pending.shift();
      if (included.has(name)) continue;
      const source = path.join(buildDir, `${name}.js`);
      if (!fs.existsSync(source)) {
        if (COMMANDS.includes(name)) throw new Error(`规则库里没有 ${name}`);
        continue;
      }
      included.add(name);
      pending.push(...referencedSpecs(fs.readFileSync(source, "utf8")));
    }

    fs.rmSync(OUT_DIR, { recursive: true, force: true });
    const commands = [];
    let bytes = 0;
    for (const name of [...included].sort()) {
      // .mjs：规则是 ES 模块，扩展名写明后 Node/Electron 不用再猜模块类型。
      const target = path.join(OUT_DIR, `${name}.mjs`);
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.copyFileSync(path.join(buildDir, `${name}.js`), target);
      bytes += fs.statSync(target).size;
      if (!COMMANDS.includes(name)) continue;
      const spec = (await import(pathToFileURL(target).href)).default;
      const description = spec && typeof spec === "object" && typeof spec.description === "string" ? spec.description : "";
      commands.push({ name, description });
    }
    fs.copyFileSync(path.join(workDir, "package", "LICENSE"), path.join(OUT_DIR, "LICENSE"));
    const index = { package: SPEC_PACKAGE, version: SPEC_VERSION, integrity: packed.integrity, commands };
    fs.writeFileSync(path.join(OUT_DIR, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
    log(`已写入 ${commands.length} 个命令（含依赖共 ${included.size} 个文件，${(bytes / 1024 / 1024).toFixed(1)}MB）`);
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  process.stderr.write(`[terminal-specs] ${error.message}\n`);
  process.exitCode = 1;
});
