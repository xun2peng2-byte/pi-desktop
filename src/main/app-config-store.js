"use strict";

const fs = require("fs");
const { errorText } = require("./error-text");
const { normalizeKernelMode, providerBackend } = require("./chat-kernels");

// 旧版本多内核（Codex / DeepSeek Harness）遗留的配置键：会话归属表只增不减，
// 曾占配置文件的大半体积，而每次列会话都要整份读取。
const LEGACY_KERNEL_KEYS = Object.freeze([
  "sessionKernels", "codexSessions", "dshSessions", "agentKernel", "agentKernels",
  "wslAgentKernel", "wslAgentKernels", "dshPath", "wslDshPath", "lastSelectedModels",
]);

class AppConfigStore {
  constructor(file, fallbackCwd, options = {}) {
    this.file = file;
    this.fallbackCwd = fallbackCwd;
    this.cachedConfig = null;
    this.loaded = false;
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
    console.warn(`[pi-desktop] 配置文件无法解析，已备份为 ${backup}：${errorText(error)}`);
  }

  read() {
    return cloneConfig(this.load());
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
    try {
      this.writeFileAtomic(config);
    } catch (error) {
      // 仍然不让调用方失败（导航状态不该阻断界面），但不能再无声无息。
      console.warn(`[pi-desktop] 配置写入失败：${errorText(error)}`);
    }
  }

  update(mutator, { strict = true } = {}) {
    const config = this.read();
    const result = mutator(config);
    if (strict) this.writeStrict(config);
    else this.write(config);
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
      !stringArrayEqual(config.projects, orderedProjects) ||
      !stringArrayEqual(config.pinnedProjects, pinnedProjects);
    config.projects = orderedProjects;
    config.pinnedProjects = pinnedProjects;
    return { projects: orderedProjects, pinnedProjects, changed };
  }

  rememberCwd(cwd) {
    const current = this.load();
    const validProject = this.isProject(cwd);
    const sameLast = current.lastCwd === cwd;
    const recentOk = validProject
      ? Array.isArray(current.recentCwds) && current.recentCwds[0] === cwd
      : !Array.isArray(current.recentCwds) || !current.recentCwds.includes(cwd);
    const projectsOk = !validProject || (Array.isArray(current.projects) && current.projects.includes(cwd));
    if (sameLast && recentOk && projectsOk) return;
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
      if (pinned) {
        files.add(file);
        if (Array.isArray(config.archived) && config.archived.includes(file)) {
          config.archived = config.archived.filter((item) => item !== file);
        }
      } else {
        files.delete(file);
      }
      config.pinned = [...files];
      return config.pinned;
    });
  }

  ensurePinned(file) {
    if (typeof file !== "string" || !file || file.startsWith("ephemeral-")) return null;
    if (this.getPinned().includes(file)) return null;
    return this.setPinned(file, true);
  }

  getArchived() {
    const archived = this.load().archived;
    return Array.isArray(archived) ? archived.filter(Boolean) : [];
  }

  setArchived(file, archived) {
    return this.update((config) => {
      const files = new Set(Array.isArray(config.archived) ? config.archived : []);
      const pins = new Set(Array.isArray(config.pinned) ? config.pinned : []);
      if (archived) {
        if (typeof file === "string" && file && !file.startsWith("ephemeral-")) {
          files.add(file);
          pins.delete(file);
        }
      } else {
        files.delete(file);
      }
      config.archived = [...files];
      config.pinned = [...pins];
      return { archived: config.archived, pinned: config.pinned };
    });
  }

  unarchiveIfNeeded(file) {
    if (typeof file !== "string" || !file || !this.getArchived().includes(file)) return null;
    return this.setArchived(file, false).archived;
  }

  getAutoPin() {
    return this.load().autoPin === true;
  }

  getFullAccess() {
    return this.load().generalSettings?.fullAccess === true;
  }

  setAutoPin(enabled) {
    return this.update((config) => {
      config.autoPin = enabled === true;
      return config.autoPin;
    });
  }

  // ---------------------------------------------------------------------------
  // 最后选用的供应商/模型配置（跨会话、跨频道重启持久化）
  // 空会话（未发过消息）的模型选择只存在于 pi 进程内存里，频道一旦重启就丢；
  // 这里把用户最后一次选择落盘，供新频道/空会话恢复。
  // ---------------------------------------------------------------------------

  getLastSelectedModel() {
    const value = this.load().lastSelectedModel;
    if (!value || typeof value !== "object") return null;
    const provider = typeof value.provider === "string" ? value.provider : "";
    const modelId = typeof value.modelId === "string" ? value.modelId : "";
    return provider && modelId ? { provider, modelId } : null;
  }

  getLastPiSelectedModel() {
    const value = this.load().lastPiSelectedModel;
    if (!value || typeof value !== "object") return null;
    const provider = typeof value.provider === "string" ? value.provider : "";
    const modelId = typeof value.modelId === "string" ? value.modelId : "";
    return provider && providerBackend(provider) === "pi" && modelId ? { provider, modelId } : null;
  }

  getKernelMode() {
    return normalizeKernelMode(this.load().chatKernelMode);
  }

  rememberLastSelectedModel(provider, modelId, mode) {
    if (typeof provider !== "string" || !provider || typeof modelId !== "string" || !modelId) {
      return false;
    }
    return this.update((config) => {
      const now = Date.now();
      if (mode !== undefined) config.chatKernelMode = normalizeKernelMode(mode);
      config.lastSelectedModel = { provider, modelId, timestamp: now };
      if (providerBackend(provider) === "pi") {
        config.lastPiSelectedModel = { provider, modelId, timestamp: now };
      }
      return true;
    });
  }

  getLastSelectedThinkingLevel() {
    const value = this.load().lastSelectedThinkingLevel;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  rememberLastSelectedThinkingLevel(level) {
    const normalized = typeof level === "string" ? level.trim() : "";
    if (!normalized) return false;
    return this.update((config) => {
      if (config.lastSelectedThinkingLevel === normalized) return false;
      config.lastSelectedThinkingLevel = normalized;
      return true;
    }, { strict: false });
  }

  getLastThinkingLevels() {
    const raw = this.load().lastThinkingLevels;
    if (!Array.isArray(raw)) return [];
    return raw.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim());
  }

  setLastThinkingLevels(levels) {
    if (!Array.isArray(levels)) return [];
    const normalized = [...new Set(levels.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))];
    if (!normalized.length) return [];
    const previous = this.getLastThinkingLevels();
    if (JSON.stringify(previous) === JSON.stringify(normalized)) return normalized;
    this.update((config) => {
      config.lastThinkingLevels = normalized;
      return normalized;
    }, { strict: false });
    return normalized;
  }

  getPiModelsCache() {
    const raw = this.load().piModelsCache;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
    const models = Array.isArray(raw.models)
      ? raw.models.filter((item) => item && typeof item === "object" && typeof item.provider === "string" && item.provider && typeof item.id === "string" && item.id)
      : [];
    return models.map((item) => ({
      provider: String(item.provider),
      id: String(item.id),
      name: String(item.name || item.id),
      ...(typeof item.api === "string" && item.api ? { api: item.api } : {}),
      reasoning: item.reasoning === true,
      ...(Number.isFinite(item.contextWindow) ? { contextWindow: item.contextWindow } : {}),
      ...(Array.isArray(item.input) ? { input: item.input.filter((part) => typeof part === "string") } : {}),
    }));
  }

  setPiModelsCache(models) {
    if (!Array.isArray(models)) return [];
    const normalized = [];
    const seen = new Set();
    for (const item of models) {
      if (!item || typeof item !== "object" || !item.provider || !item.id) continue;
      if (providerBackend(item.provider) !== "pi") continue;
      const key = `${item.provider}/${item.id}`;
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push({
        provider: String(item.provider),
        id: String(item.id),
        name: String(item.name || item.id),
        ...(typeof item.api === "string" && item.api ? { api: item.api } : {}),
        reasoning: item.reasoning === true,
        ...(Number.isFinite(item.contextWindow) ? { contextWindow: item.contextWindow } : {}),
        ...(Array.isArray(item.input) ? { input: item.input.filter((part) => typeof part === "string") } : {}),
      });
    }
    const previous = this.getPiModelsCache();
    if (JSON.stringify(previous) === JSON.stringify(normalized)) return normalized;
    this.update((config) => {
      config.piModelsCache = { models: normalized, updatedAt: Date.now() };
      return normalized;
    }, { strict: false });
    return normalized;
  }

  getAntigravityAcpMode() {
    const mode = this.load().antigravityAcpMode;
    return ["inherit", "default", "accept-edits", "auto", "plan"].includes(mode) ? mode : "inherit";
  }

  setAntigravityAcpMode(mode) {
    const normalized = ["inherit", "default", "accept-edits", "auto", "plan"].includes(mode) ? mode : "inherit";
    return this.update((config) => {
      config.antigravityAcpMode = normalized;
      return config.antigravityAcpMode;
    });
  }

  getAntigravityAcpCache() {
    const raw = this.load().antigravityAcpCache;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const thinkingLevels = Array.isArray(raw.thinkingLevels)
      ? [...new Set(raw.thinkingLevels.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))]
      : [];
    const models = Array.isArray(raw.models)
      ? raw.models
        .filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id)
        .map((item) => {
          const levels = Array.isArray(item.levels)
            ? [...new Set(item.levels.filter((level) => typeof level === "string" && level.trim()).map((level) => level.trim()))]
            : (item.reasoning === true && thinkingLevels.length ? [...thinkingLevels] : null);
          return levels ? { ...item, levels } : { ...item };
        })
      : [];
    const modes = Array.isArray(raw.modes)
      ? raw.modes.filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id)
      : [];
    const acpMode = typeof raw.acpMode === "string" && ["inherit", "default", "accept-edits", "auto", "plan"].includes(raw.acpMode)
      ? raw.acpMode
      : this.getAntigravityAcpMode();
    return {
      connected: raw.connected === true,
      version: typeof raw.version === "string" && raw.version ? raw.version : null,
      models,
      modes,
      acpModes: modes,
      acpMode,
      thinkingLevels,
      updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0,
    };
  }

  setAntigravityAcpCache(snapshot) {
    if (!snapshot || typeof snapshot !== "object") return null;
    const thinkingLevels = Array.isArray(snapshot.thinkingLevels)
      ? [...new Set(snapshot.thinkingLevels.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()))]
      : [];
    const rawModes = Array.isArray(snapshot.modes) ? snapshot.modes
      : Array.isArray(snapshot.acpModes) ? snapshot.acpModes : [];
    const modes = rawModes.filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id);
    const models = (Array.isArray(snapshot.models) ? snapshot.models : [])
      .filter((item) => item && typeof item === "object" && typeof item.id === "string" && item.id)
      .map((item) => {
        const levels = Array.isArray(item.levels)
          ? [...new Set(item.levels.filter((level) => typeof level === "string" && level.trim()).map((level) => level.trim()))]
          : (item.reasoning === true && thinkingLevels.length ? [...thinkingLevels] : null);
        return levels ? { ...item, levels } : { ...item };
      });
    const acpMode = typeof snapshot.acpMode === "string" && ["inherit", "default", "accept-edits", "auto", "plan"].includes(snapshot.acpMode)
      ? snapshot.acpMode
      : this.getAntigravityAcpMode();
    const comparable = {
      connected: snapshot.connected === true,
      version: typeof snapshot.version === "string" && snapshot.version ? snapshot.version : null,
      models,
      modes,
      acpMode,
      thinkingLevels,
    };
    const previous = this.getAntigravityAcpCache();
    if (previous) {
      const prevComparable = {
        connected: previous.connected,
        version: previous.version,
        models: previous.models,
        modes: previous.modes,
        acpMode: previous.acpMode,
        thinkingLevels: previous.thinkingLevels,
      };
      if (JSON.stringify(prevComparable) === JSON.stringify(comparable)) {
        return previous;
      }
    }
    const next = {
      ...comparable,
      updatedAt: Date.now(),
    };
    return this.update((config) => {
      config.antigravityAcpCache = next;
      return { ...next, acpModes: modes };
    }, { strict: false });
  }

  getAntigravityAcpUsageCache() {
    const raw = this.load().antigravityAcpUsageCache;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    if (!Array.isArray(raw.groups)) return null;
    return {
      description: typeof raw.description === "string" && raw.description.trim() ? raw.description.trim() : null,
      groups: raw.groups,
      fetchedAt: Number.isFinite(raw.fetchedAt) ? raw.fetchedAt : 0,
    };
  }

  setAntigravityAcpUsageCache(usage) {
    if (!usage || typeof usage !== "object" || Array.isArray(usage) || !Array.isArray(usage.groups)) {
      return this.update((config) => {
        delete config.antigravityAcpUsageCache;
        return null;
      }, { strict: false });
    }
    const next = {
      description: typeof usage.description === "string" && usage.description.trim() ? usage.description.trim() : null,
      groups: usage.groups,
      fetchedAt: Number.isFinite(usage.fetchedAt) ? usage.fetchedAt : Date.now(),
    };
    return this.update((config) => {
      config.antigravityAcpUsageCache = next;
      return next;
    }, { strict: false });
  }

  getSessionStorageDir() {
    const value = this.load().sessionStorageDir;
    return typeof value === "string" && value.trim() ? value.trim() : null;
  }

  /** 删除多内核时代遗留的配置键；上次选择的模型若属于外部内核，换成 Pi 自己的那一份。返回是否有改动。 */
  pruneLegacyKernelState() {
    const config = this.load();
    if (!LEGACY_KERNEL_KEYS.some((key) => key in config) && !config.lastSelectedModel?.kernel) return false;
    this.update((next) => {
      const selected = next.lastSelectedModel;
      if (selected && typeof selected === "object" && selected.kernel && selected.kernel !== "pi") {
        const pi = next.lastSelectedModels && next.lastSelectedModels.pi;
        if (pi && typeof pi === "object") next.lastSelectedModel = pi;
        else delete next.lastSelectedModel;
      }
      if (next.lastSelectedModel && typeof next.lastSelectedModel === "object") delete next.lastSelectedModel.kernel;
      for (const key of LEGACY_KERNEL_KEYS) delete next[key];
    });
    return true;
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

function stringArrayEqual(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function cloneConfig(config) {
  return config && typeof config === "object" ? structuredClone(config) : {};
}

/** 启动用的项目目录：上次打开的目录可能已不存在（换机迁移、目录被删、外接盘
 *  未挂载）。用不存在的工作目录启动只会得到把锅甩给可执行文件的
 *  "spawn node.exe ENOENT"，所以这里回退到空项目。 */
function usableProjectCwd(candidate, fallbackCwd) {
  return candidate && fs.existsSync(candidate) ? candidate : fallbackCwd;
}

module.exports = { AppConfigStore, usableProjectCwd };
