"use strict";

const RECOVERY_VERSION = 1;

function createRestartRecoveryStore({ fs, path, file, sessionsRoot = null, mapSessionFile = (file) => file }) {
  const target = path.resolve(file);
  const root = sessionsRoot ? path.resolve(sessionsRoot) : null;

  function isSessionFile(file) {
    if (!root) return true;
    const relative = path.relative(root, file);
    return !!relative && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  }

  function normalize(sessions) {
    if (!Array.isArray(sessions)) throw new TypeError("重启恢复会话列表无效");
    return sessions.map((session) => {
      if (!session || typeof session.cwd !== "string" || !session.cwd) {
        throw new TypeError("重启恢复项目路径无效");
      }
      const file = typeof session.file === "string" ? path.resolve(mapSessionFile(session.file)) : "";
      if (!file.endsWith(".jsonl") || !isSessionFile(file)) {
        throw new TypeError("重启恢复会话路径无效");
      }
      return { cwd: path.resolve(session.cwd), file };
    });
  }

  function clear() {
    fs.rmSync(target, { force: true });
  }

  return {
    save(sessions) {
      const normalized = normalize(sessions);
      if (!normalized.length) {
        clear();
        return;
      }
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const temporary = `${target}.${process.pid}.tmp`;
      fs.writeFileSync(temporary, JSON.stringify({ version: RECOVERY_VERSION, sessions: normalized }));
      fs.renameSync(temporary, target);
    },

    take() {
      let payload;
      try {
        payload = JSON.parse(fs.readFileSync(target, "utf8"));
      } catch (error) {
        if (error && error.code === "ENOENT") return [];
        throw error;
      }
      clear();
      if (!payload || payload.version !== RECOVERY_VERSION) {
        throw new Error("重启恢复记录版本不兼容");
      }
      return normalize(payload.sessions);
    },
  };
}

module.exports = { RECOVERY_VERSION, createRestartRecoveryStore };
