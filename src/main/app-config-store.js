"use strict";

const fs = require("fs");
const { VIRTUAL_SESSION_PREFIX, kernelForVirtualSession, isKernelId } = require("./agent-kernels");

// 旧版本切到 dsh 内核时会把 dsh 自己会话表里的会话并进索引，标题是 `dsh 会话 <id 前 8 位>`。
// 那批条目既不是桌面端建的会话，也没有历史镜像，等于空会话：只做兼容过滤，不再产生新条目。
const LEGACY_DSH_PLACEHOLDER_TITLE = /^dsh 会话 .{8}$/;

// 高频小改动合并为一次落盘（逐条 sessionKernels、逐次模型选择等都走全量写）。
const WRITE_DEBOUNCE_MS = 200;

class AppConfigStore {
  constructor(file, fallbackCwd, options = {}) {
    this.file = file;
    this.fallbackCwd = fallbackCwd;
    this.cachedConfig = null;
    this.loaded = false;
    this.writeTimer = null;
    this.excludedProjects = new Set(
      Array.isArray(options.excludedProjects) ? options.excludedProjects.filter(Boolean) : []
    );
  }

  isProject(cwd) {
    return typeof cwd === "string" && !!cwd && !this.excludedProjects.has(cwd);
  }

  /** 已解析的配置本体：只读访问直接用它，不要再整份 structuredClone（342 KB × 每次列会话）。 */
  load() {
    if (!this.loaded) {
      try {
        this.cachedConfig = JSON.parse(fs.readFileSync(this.file, "utf8"));
      } catch (error) {
        this.cachedConfig = {};
        // 只有「内容解析不了」才隔离备份：此时原文件已经无用，留着现场能救回数据。
        // 路径本身不可读（EISDIR/EACCES/ENOENT）是另一回事，改名会动用户的目录，不碰。
        if (error instanceof SyntaxError) this.quarantineCorruptConfig(error);
        else if (error && error.code !== "ENOENT") console.warn(`[pi-desktop] 配置无法读取：${error.message || error}`);
      }
      this.loaded = true;
    }
    return this.cachedConfig;
  }

  quarantineCorruptConfig(error) {
    const backup = `${this.file}.corrupt-${Date.now()}`;
    try {
      fs.renameSync(this.file, backup);
    } catch {
      // 备份失败不阻断启动，下面的警告仍然要说清楚发生了什么
    }
    console.warn(`[pi-desktop] 配置文件无法解析，已备份为 ${backup}：${error && error.message ? error.message : error}`);
  }

  read() {
    return cloneConfig(this.load());
  }

  cancelPendingWrite() {
    if (!this.writeTimer) return;
    clearTimeout(this.writeTimer);
    this.writeTimer = null;
  }

  /** 把已改动的内存配置延迟落盘；重复调用只留一个定时器。 */
  scheduleWrite() {
    if (this.writeTimer) return;
    this.writeTimer = setTimeout(() => {
      this.writeTimer = null;
      this.write(this.load());
    }, WRITE_DEBOUNCE_MS);
    if (this.writeTimer && typeof this.writeTimer.unref === "function") this.writeTimer.unref();
  }

  /** 退出前把防抖中的改动落盘。 */
  flush() {
    if (!this.writeTimer) return;
    this.cancelPendingWrite();
    this.write(this.load());
  }

  /** 临时文件 + rename 落盘：进程在写一半被杀也不会留下无法解析的半截 JSON
   *  （旧写法直接覆盖，parse 失败后 load() 回退成 {}，项目/pin/模型选择会全丢）。 */
  writeFileAtomic(config) {
    const temporary = `${this.file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(config, null, 2));
      // rename 在 Windows 上也原子替换目标（MoveFileEx REPLACE_EXISTING），不需要先删原文件：
      // 先删会留下一个「文件不存在」的窗口，正好是崩溃丢配置的路径。
      fs.renameSync(temporary, this.file);
      this.cachedConfig = cloneConfig(config);
      this.loaded = true;
    } catch (error) {
      fs.rmSync(temporary, { force: true });
      throw error;
    }
  }

  write(config) {
    this.cancelPendingWrite();
    try {
      this.writeFileAtomic(config);
    } catch (error) {
      // 仍然不让调用方失败（导航状态不该阻断界面），但不能再无声无息。
      console.warn(`[pi-desktop] 配置写入失败：${error && error.message ? error.message : error}`);
    }
  }

  update(mutator, { strict = true } = {}) {
    const config = this.read();
    const result = mutator(config);
    if (strict) {
      this.writeStrict(config);
      this.cancelPendingWrite();
    } else this.write(config);
    return result;
  }

  writeStrict(config) {
    this.writeFileAtomic(config);
  }

  normalizeProjectState(config) {
    const projects = [];
    const seen = new Set();
    for (const project of Array.isArray(config.projects) ? config.projects : []) {
      if (!this.isProject(project) || seen.has(project)) continue;
      seen.add(project);
      projects.push(project);
      if (projects.length >= 20) break;
    }
    if (!projects.length) {
      const initialCwd = this.isProject(config.lastCwd) ? config.lastCwd : this.fallbackCwd;
      if (this.isProject(initialCwd)) projects.push(initialCwd);
    }

    const requestedPins = new Set(
      Array.isArray(config.pinnedProjects) ? config.pinnedProjects.filter(Boolean) : []
    );
    const pinnedProjects = projects.filter((project) => requestedPins.has(project));
    const pinnedSet = new Set(pinnedProjects);
    const orderedProjects = [
      ...pinnedProjects,
      ...projects.filter((project) => !pinnedSet.has(project)),
    ];
    const changed =
      JSON.stringify(config.projects) !== JSON.stringify(orderedProjects) ||
      JSON.stringify(config.pinnedProjects) !== JSON.stringify(pinnedProjects);
    config.projects = orderedProjects;
    config.pinnedProjects = pinnedProjects;
    return { projects: orderedProjects, pinnedProjects, changed };
  }

  rememberCwd(cwd) {
    this.update((config) => {
      config.lastCwd = cwd;
      const recent = (config.recentCwds || []).filter((item) => item !== cwd && this.isProject(item));
      config.recentCwds = this.isProject(cwd) ? [cwd, ...recent].slice(0, 12) : recent.slice(0, 12);
      const projectState = this.normalizeProjectState(config);
      if (this.isProject(cwd) && !projectState.projects.includes(cwd)) {
        config.projects.splice(projectState.pinnedProjects.length, 0, cwd);
        config.projects = config.projects.slice(0, 20);
      }
    }, { strict: false });
  }

  getPinned() {
    const pinned = this.load().pinned;
    return Array.isArray(pinned) ? pinned.filter(Boolean) : [];
  }

  setPinned(file, pinned) {
    return this.update((config) => {
      const files = new Set(Array.isArray(config.pinned) ? config.pinned : []);
      if (pinned) files.add(file);
      else files.delete(file);
      config.pinned = [...files];
      return config.pinned;
    });
  }

  // ---------------------------------------------------------------------------
  // 最后选用的供应商/模型配置（跨会话、跨频道重启持久化）
  // 空会话（未发过消息）的模型选择只存在于 pi 进程内存里，频道一旦重启就丢；
  // 这里把用户最后一次选择落盘，供新频道/空会话恢复。
  // ---------------------------------------------------------------------------

  getLastSelectedModel(kernel = null) {
    const config = this.load();
    const value = (kernel && config.lastSelectedModels?.[kernel]) || config.lastSelectedModel;
    if (!value || typeof value !== "object") return null;
    const provider = typeof value.provider === "string" ? value.provider : "";
    const modelId = typeof value.modelId === "string" ? value.modelId : "";
    if (!provider || !modelId) return null;
    if (kernel && value.kernel !== kernel) return null;
    return { provider, modelId, kernel: typeof value.kernel === "string" ? value.kernel : null };
  }

  rememberLastSelectedModel(provider, modelId, kernel = null) {
    if (typeof provider !== "string" || !provider || typeof modelId !== "string" || !modelId) {
      return false;
    }
    return this.update((config) => {
      const previous = config.lastSelectedModel;
      const selections = { ...config.lastSelectedModels };
      if (isKernelId(previous?.kernel) && !selections[previous.kernel]) selections[previous.kernel] = previous;
      config.lastSelectedModel = {
        provider,
        modelId,
        ...(typeof kernel === "string" && kernel ? { kernel } : {}),
        timestamp: Date.now(),
      };
      if (isKernelId(kernel)) selections[kernel] = config.lastSelectedModel;
      config.lastSelectedModels = selections;
      return true;
    });
  }

  getCodexFastMode() {
    return this.load().codexFastMode === true;
  }

  setCodexFastMode(enabled) {
    return this.update((config) => {
      config.codexFastMode = enabled === true;
      return config.codexFastMode;
    });
  }

  getSessionStorageDir() {
    const value = this.load().sessionStorageDir;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  getSessionKernel(file) {
    if (typeof file !== "string" || !file) return null;
    const value = this.load().sessionKernels;
    const kernel = value && typeof value === "object" ? value[file] : null;
    return isKernelId(kernel) ? kernel : null;
  }

  setSessionKernel(file, kernel) {
    if (typeof file !== "string" || !file || !isKernelId(kernel)) return null;
    const config = this.load();
    const kernels = config.sessionKernels && typeof config.sessionKernels === "object" ? config.sessionKernels : null;
    // 每条用户消息都会调到这里：值未变化就不重写 342 KB 配置文件。
    if (kernels && kernels[file] === kernel) return kernel;
    config.sessionKernels = kernels || {};
    config.sessionKernels[file] = kernel;
    this.scheduleWrite();
    return kernel;
  }

  /** 清理 sessionKernels 中会话文件已不存在的条目：这张表只增不减，
   *  每次列会话都要整份读走，失效条目会持续放大读写成本。 */
  async pruneMissingSessionKernels({ exists = async (file) => { try { await fs.promises.access(file); return true; } catch { return false; } } } = {}) {
    const kernels = this.load().sessionKernels;
    if (!kernels || typeof kernels !== "object") return 0;
    const files = Object.keys(kernels).filter((file) => !kernelForVirtualSession(file));
    const missing = [];
    let index = 0;
    const worker = async () => {
      while (index < files.length) {
        const file = files[index];
        index += 1;
        if (!(await exists(file))) missing.push(file);
      }
    };
    await Promise.all(Array.from({ length: Math.min(8, files.length) }, worker));
    if (!missing.length) return 0;
    return this.update((config) => {
      for (const file of missing) delete config.sessionKernels[file];
      return missing.length;
    });
  }

  // ---------------------------------------------------------------------------
  // 外部内核（Codex / DeepSeek Harness）的会话索引
  // 这些会话不由 pi-desktop 落盘，虚拟文件名与内核侧 id 的映射存在这里。
  // ---------------------------------------------------------------------------

  getExternalSessions(kernel) {
    const prefix = VIRTUAL_SESSION_PREFIX[kernel];
    if (!prefix) return [];
    const value = this.load()[externalSessionsKey(kernel)];
    if (!value || typeof value !== "object") return [];
    return Object.values(value)
      .filter((session) => session && typeof session.file === "string" && session.file.startsWith(prefix))
      .map((session) => ({
        file: session.file,
        id: typeof session.id === "string" ? session.id : session.file.slice(prefix.length),
        cwd: typeof session.cwd === "string" ? session.cwd : "",
        ...(session.agentEnvironment ? { agentEnvironment: { ...session.agentEnvironment } } : {}),
        timestamp: typeof session.timestamp === "string" ? session.timestamp : null,
        name: typeof session.name === "string" ? session.name : null,
        title: typeof session.title === "string" && session.title ? session.title : "(empty session)",
        model: session.model && typeof session.model === "object" && typeof session.model.id === "string"
          ? { ...session.model, supportedReasoningEfforts: Array.isArray(session.model.supportedReasoningEfforts) ? [...session.model.supportedReasoningEfforts] : [] }
          : null,
        thinkingLevel: typeof session.thinkingLevel === "string" && session.thinkingLevel ? session.thinkingLevel : "off",
        mtime: Number.isFinite(session.mtime) ? session.mtime : 0,
        size: Number.isSafeInteger(session.size) ? session.size : 0,
        kernel,
      }))
      .filter((session) => (session.title !== "(empty session)" && !LEGACY_DSH_PLACEHOLDER_TITLE.test(session.title)) || !!session.name)
      .sort((a, b) => b.mtime - a.mtime);
  }

  setExternalSession(session) {
    if (!session || typeof session !== "object") return null;
    const kernel = session.kernel;
    const prefix = VIRTUAL_SESSION_PREFIX[kernel];
    if (!prefix) return null;
    const file = typeof session.file === "string" ? session.file.trim() : "";
    if (!file.startsWith(prefix)) return null;
    const now = Date.now();
    const next = {
      file,
      id: typeof session.id === "string" && session.id ? session.id : file.slice(prefix.length),
      cwd: typeof session.cwd === "string" ? session.cwd : "",
      ...(session.agentEnvironment ? { agentEnvironment: { ...session.agentEnvironment } } : {}),
      timestamp: typeof session.timestamp === "string" ? session.timestamp : new Date(now).toISOString(),
      name: typeof session.name === "string" ? session.name : null,
      title: typeof session.title === "string" && session.title ? session.title : "(empty session)",
      model: session.model && typeof session.model === "object" && typeof session.model.id === "string"
        ? {
            id: session.model.id,
            name: typeof session.model.name === "string" ? session.model.name : session.model.id,
            provider: typeof session.model.provider === "string" ? session.model.provider : kernel,
            reasoning: session.model.reasoning === true,
            supportedReasoningEfforts: Array.isArray(session.model.supportedReasoningEfforts)
              ? session.model.supportedReasoningEfforts.filter((item) => typeof item === "string")
              : [],
          }
        : null,
      thinkingLevel: typeof session.thinkingLevel === "string" && session.thinkingLevel ? session.thinkingLevel : "off",
      mtime: Number.isFinite(session.mtime) ? session.mtime : now,
      size: Number.isSafeInteger(session.size) ? session.size : 0,
      kernel,
    };
    return this.update((config) => {
      const key = externalSessionsKey(kernel);
      config[key] = config[key] && typeof config[key] === "object" ? config[key] : {};
      config.sessionKernels = config.sessionKernels && typeof config.sessionKernels === "object"
        ? config.sessionKernels
        : {};
      config.sessionKernels[file] = kernel;
      const previous = config[key][file] && typeof config[key][file] === "object" ? config[key][file] : {};
      config[key][file] = {
        ...previous,
        ...next,
        name: next.name || previous.name || null,
        title: next.title !== "(empty session)" ? next.title : previous.title || next.title,
        model: next.model || previous.model || null,
        thinkingLevel: next.thinkingLevel || previous.thinkingLevel || "off",
      };
      return config[key][file];
    });
  }

  removeExternalSession(file) {
    const kernel = kernelForVirtualSession(file);
    if (!kernel) return false;
    return this.update((config) => {
      const key = externalSessionsKey(kernel);
      const existed = !!(config[key] && typeof config[key] === "object" && config[key][file]);
      if (existed) delete config[key][file];
      if (config.sessionKernels && typeof config.sessionKernels === "object") delete config.sessionKernels[file];
      return existed;
    });
  }

  getCodexSessions() {
    return this.getExternalSessions("codex");
  }

  getDshSessions() {
    return this.getExternalSessions("dsh");
  }

  setCodexSession(session) {
    return this.setExternalSession({ ...(session || {}), kernel: "codex" });
  }

  setDshSession(session) {
    return this.setExternalSession({ ...(session || {}), kernel: "dsh" });
  }

  removeCodexSession(file) {
    return this.removeExternalSession(file);
  }

  removeDshSession(file) {
    return this.removeExternalSession(file);
  }

  getProjectState() {
    const config = this.load();
    const state = this.normalizeProjectState(config);
    if (state.changed) this.write(config);
    return { projects: [...state.projects], pinnedProjects: [...state.pinnedProjects] };
  }

  getProjects() {
    return this.getProjectState().projects;
  }

  addProject(project) {
    if (!this.isProject(project)) return this.getProjects();
    this.update((config) => {
      const state = this.normalizeProjectState(config);
      if (!state.projects.includes(project)) {
        config.projects.splice(state.pinnedProjects.length, 0, project);
        config.projects = config.projects.slice(0, 20);
      }
    });
    return this.getProjects();
  }

  removeProject(project) {
    this.update((config) => {
      config.projects = (config.projects || []).filter((item) => item !== project);
      config.pinnedProjects = (config.pinnedProjects || []).filter((item) => item !== project);
    });
    return this.getProjects();
  }

  setProjectPinned(project, pinned) {
    return this.update((config) => {
      const state = this.normalizeProjectState(config);
      if (!state.projects.includes(project)) {
        return { projects: state.projects, pinnedProjects: state.pinnedProjects };
      }
      const pins = new Set(state.pinnedProjects);
      if (pinned) pins.add(project);
      else pins.delete(project);
      config.pinnedProjects = state.projects.filter((item) => pins.has(item));
      const next = this.normalizeProjectState(config);
      return { projects: next.projects, pinnedProjects: next.pinnedProjects };
    });
  }

  reorderProjects(order) {
    return this.update((config) => {
      const state = this.normalizeProjectState(config);
      const current = new Set(state.projects);
      const requested = [];
      const seen = new Set();
      for (const project of Array.isArray(order) ? order : []) {
        if (!current.has(project) || seen.has(project)) continue;
        seen.add(project);
        requested.push(project);
      }
      config.projects = [...requested, ...state.projects.filter((project) => !seen.has(project))];
      const next = this.normalizeProjectState(config);
      return { projects: next.projects, pinnedProjects: next.pinnedProjects };
    });
  }
}

function cloneConfig(config) {
  return config && typeof config === "object" ? structuredClone(config) : {};
}

/** 会话索引在配置里的键：codex 沿用历史键名，其余内核用 <kernel>Sessions。 */
function externalSessionsKey(kernel) {
  return kernel === "codex" ? "codexSessions" : `${kernel}Sessions`;
}

/** 启动用的项目目录：上次打开的目录可能已不存在（换机迁移、目录被删、外接盘
 *  未挂载）。用不存在的工作目录启动只会得到把锅甩给可执行文件的
 *  "spawn node.exe ENOENT"，所以这里回退到空项目。 */
function usableProjectCwd(candidate, fallbackCwd) {
  return candidate && fs.existsSync(candidate) ? candidate : fallbackCwd;
}

module.exports = { AppConfigStore, usableProjectCwd };
