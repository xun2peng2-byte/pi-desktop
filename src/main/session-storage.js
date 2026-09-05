"use strict";

const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

function inside(root, file) {
  const relative = path.relative(root, file);
  return !path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`);
}

function validateMigration(sourceRoot, targetRoot) {
  if (typeof targetRoot !== "string" || !path.isAbsolute(targetRoot)) throw new Error("新存储位置必须是绝对路径");
  fs.mkdirSync(sourceRoot, { recursive: true });
  const source = fs.realpathSync(sourceRoot);
  const target = fs.realpathSync(targetRoot);
  if (source === target || inside(source, target) || inside(target, source)) throw new Error("新旧会话目录不能相同或互相包含");
  if (fs.readdirSync(target).length) throw new Error("请选择空文件夹，迁移不会覆盖已有文件");
  return { source, target };
}

function remapSessionPath(file, migration) {
  if (!migration || typeof file !== "string" || !path.isAbsolute(file) || !inside(migration.source, file)) return file;
  return path.join(migration.target, path.relative(migration.source, file));
}

function listStorageFiles(root) {
  const files = [];
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isSymbolicLink()) throw new Error(`会话目录包含符号链接，无法迁移：${file}`);
    if (entry.isDirectory()) files.push(...listStorageFiles(file));
    else if (entry.isFile()) files.push(file);
    else throw new Error(`会话目录包含不支持的文件：${file}`);
  }
  return files;
}

function migratedConfig(config, migration) {
  const next = { ...config, sessionStorageDir: migration.target, sessionStorageMigration: migration };
  delete next.pendingSessionMigration;
  if (Array.isArray(config.pinned)) next.pinned = config.pinned.map((file) => remapSessionPath(file, migration));
  if (config.sessionKernels) next.sessionKernels = Object.fromEntries(
    Object.entries(config.sessionKernels).map(([file, kernel]) => [remapSessionPath(file, migration), kernel])
  );
  return next;
}

function digest(buffer) {
  return crypto.createHash("sha256").update(buffer).digest("hex");
}

function copyStorageFile(file, options) {
  const data = fs.readFileSync(file);
  const hash = digest(data);
  const destination = path.join(options.stage, path.relative(options.source, file));
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.writeFileSync(destination, data, { flag: "wx" });
  if (digest(fs.readFileSync(destination)) !== hash || digest(fs.readFileSync(file)) !== hash) {
    throw new Error(`会话复制校验失败或文件仍在写入：${file}`);
  }
  if (file.endsWith(".jsonl")) rewriteParentSession(destination, data, options);
  const stat = fs.statSync(file);
  fs.utimesSync(destination, stat.atime, stat.mtime);
}

function rewriteParentSession(file, data, migration) {
  const newline = data.indexOf(10);
  const header = JSON.parse(data.subarray(0, newline < 0 ? data.length : newline).toString("utf8"));
  const parentSession = remapSessionPath(header.parentSession, migration);
  if (parentSession === header.parentSession) return;
  const head = Buffer.from(JSON.stringify({ ...header, parentSession }));
  fs.writeFileSync(file, newline < 0 ? head : Buffer.concat([head, data.subarray(newline)]));
}

// Startup only: the old app has exited and no new RPC channel has been started.
function applyPendingSessionMigration(configStore) {
  const pending = configStore.read().pendingSessionMigration;
  if (!pending) return null;
  let stage;
  let installed = false;
  let migration;
  try {
    migration = validateMigration(pending.source, pending.target);
    const files = listStorageFiles(migration.source);
    stage = fs.mkdtempSync(path.join(path.dirname(migration.target), ".pi-migration-"));
    for (const file of files) copyStorageFile(file, { ...migration, stage });
    fs.rmdirSync(migration.target);
    fs.renameSync(stage, migration.target);
    stage = null;
    installed = true;
    configStore.writeStrict(migratedConfig(configStore.read(), migration));
  } catch (error) {
    if (stage) fs.rmSync(stage, { recursive: true });
    if (installed) {
      fs.rmSync(migration.target, { recursive: true });
      fs.mkdirSync(migration.target);
    }
    const config = configStore.read();
    delete config.pendingSessionMigration;
    configStore.writeStrict(config);
    return { ok: false, error: String(error.message || error) };
  }
  try {
    fs.rmSync(migration.source, { recursive: true });
    return { ok: true, ...migration };
  } catch (error) {
    return { ok: true, ...migration, warning: `新位置已生效，旧目录清理失败：${error.message}` };
  }
}

async function requestSessionMigration({ dialog, parent, source, configStore }) {
  const selection = await dialog.showOpenDialog(parent, {
    title: "选择新的会话存储位置（空文件夹）", properties: ["openDirectory", "createDirectory"],
  });
  if (selection.canceled || !selection.filePaths[0]) return { ok: true, canceled: true };
  const migration = validateMigration(source, selection.filePaths[0]);
  const confirmation = await dialog.showMessageBox(parent, {
    type: "question", title: "迁移会话存储位置", message: "迁移全部本地会话并重启 PI Desktop？",
    detail: `当前位置：${migration.source}\n新位置：${migration.target}\n\n应用将重启后搬迁文件。复制校验成功后才清理旧目录；正在运行的任务会在重启时中断。`,
    buttons: ["取消", "迁移并重启"], defaultId: 0, cancelId: 0, noLink: true,
  });
  if (confirmation.response !== 1) return { ok: true, canceled: true };
  configStore.writeStrict({ ...configStore.read(), pendingSessionMigration: migration });
  return { ok: true, scheduled: true, ...migration };
}

module.exports = { validateMigration, remapSessionPath, applyPendingSessionMigration, requestSessionMigration };
