"use strict";

const fs = require("fs");
const path = require("path");

function providerFamily(id, config) {
  const family = config && typeof config.family === "string" ? config.family.trim() : "";
  return family || id;
}

function describeProviders(providers) {
  const providerNames = {};
  const providerMeta = {};
  for (const [id, config] of Object.entries(providers || {})) {
    const name = config && typeof config.name === "string" ? config.name.trim() : "";
    const keyLabel = config && typeof config.keyLabel === "string" ? config.keyLabel.trim() : "";
    if (name) providerNames[id] = name;
    providerMeta[id] = { family: providerFamily(id, config), keyLabel };
  }
  return { providerNames, providerMeta };
}

function familyMemberIds(providers, familyId) {
  return Object.keys(providers || {}).filter((id) => providerFamily(id, providers[id]) === familyId);
}

function enableMappedReasoningEffort(provider) {
  if (!Array.isArray(provider.models)) return provider;
  const models = provider.models.map((model) => {
    if ((model.api || provider.api) !== "openai-completions" || !model.reasoning) return model;
    const supportsEffort = model.compat?.supportsReasoningEffort ?? provider.compat?.supportsReasoningEffort;
    const hasMapping = Object.values(model.thinkingLevelMap || {}).some((value) => typeof value === "string" && value.trim());
    if (supportsEffort !== false || !hasMapping) return model;
    // 显式思考映射优先于旧版兼容模式；不改变同供应商其他模型的兼容设置。
    return { ...model, compat: { ...model.compat, supportsReasoningEffort: true } };
  });
  return models.every((model, index) => model === provider.models[index]) ? provider : { ...provider, models };
}

function normalizeThinkingEffort(providers) {
  const entries = Object.entries(providers).map(([id, config]) => [id, enableMappedReasoningEffort(config)]);
  return entries.every(([id, config]) => config === providers[id]) ? providers : Object.fromEntries(entries);
}

class ModelsStore {
  constructor(agentDir) {
    this.file = path.join(agentDir, "models.json");
    this._cache = null; // { mtimeMs, size, data }
  }

  read() {
    try {
      const stat = fs.statSync(this.file);
      if (this._cache && this._cache.mtimeMs === stat.mtimeMs && this._cache.size === stat.size) {
        const cloned = structuredClone(this._cache.data);
        return {
          providers: cloned.providers,
          visionModel: cloned.visionModel,
          imageModel: cloned.imageModel,
          path: this.file,
          error: null,
        };
      }
      const json = JSON.parse(fs.readFileSync(this.file, "utf8"));
      const data = {
        providers: json.providers || {},
        visionModel: json.visionModel || null,
        imageModel: json.imageModel || null,
      };
      this._cache = { mtimeMs: stat.mtimeMs, size: stat.size, data };
      const cloned = structuredClone(data);
      return {
        providers: cloned.providers,
        visionModel: cloned.visionModel,
        imageModel: cloned.imageModel,
        path: this.file,
        error: null,
      };
    } catch (error) {
      this._cache = null;
      if (error && error.code === "ENOENT") {
        return { providers: {}, visionModel: null, imageModel: null, path: this.file, error: null };
      }
      return { providers: {}, visionModel: null, imageModel: null, path: this.file, error: error.message };
    }
  }

  migrateThinkingEffort() {
    const { providers, error } = this.read();
    if (error) return { changed: false, error };
    const normalized = normalizeThinkingEffort(providers);
    if (normalized === providers) return { changed: false };
    this.writeProviders(normalized);
    return { changed: true };
  }

  updateJson(update) {
    let json = {};
    try {
      json = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch (error) {
      if (error && error.code !== "ENOENT") throw new Error("models.json 损坏，已保留原文件，请先修正后再保存");
    }
    update(json);
    if (json.providers) json.providers = normalizeThinkingEffort(json.providers);
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    const temp = `${this.file}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(json, null, 2) + "\n");
    fs.renameSync(temp, this.file);
    this._cache = null;
  }

  writeProviders(providers) {
    this.updateJson((json) => {
      if (providers && Object.keys(providers).length) json.providers = providers;
      else delete json.providers;
    });
  }

  /** 保存识图模型配置（顶层 visionModel: { provider, model }；null 恢复默认） */
  saveVisionModel(visionModel) {
    this.updateJson((json) => {
      if (visionModel && visionModel.provider && visionModel.model) json.visionModel = visionModel;
      else delete json.visionModel;
    });
  }

  /** 保存生图模型配置（顶层 imageModel: { provider, model }；null 恢复自动选择） */
  saveImageModel(imageModel) {
    this.updateJson((json) => {
      if (imageModel && imageModel.provider && imageModel.model) json.imageModel = imageModel;
      else delete json.imageModel;
    });
  }

  saveProvider(id, previousId, config) {
    const { providers } = this.read();
    if (previousId && previousId !== id) delete providers[previousId];
    providers[id] = config;
    this.writeProviders(providers);
  }

  saveProviders(entries) {
    const { providers } = this.read();
    for (const [id, config] of Object.entries(entries || {})) providers[id] = config;
    this.writeProviders(providers);
  }

  saveProviderFamily(familyId, members) {
    const { providers } = this.read();
    const ids = Object.keys(members || {});
    const existingFamilyIds = new Set(familyMemberIds(providers, familyId));
    for (const id of ids) {
      if (providers[id] && !existingFamilyIds.has(id)) {
        throw new Error(`供应商 Key ID 已存在：${id}`);
      }
    }
    for (const id of existingFamilyIds) delete providers[id];
    const multi = ids.length > 1;
    for (const [id, config] of Object.entries(members || {})) {
      if (!config) continue;
      const next = { ...config };
      if (multi) next.family = familyId;
      else delete next.family;
      providers[id] = next;
    }
    this.writeProviders(providers);
  }

  deleteProvider(id) {
    const { providers } = this.read();
    const family = providerFamily(id, providers[id]);
    for (const memberId of familyMemberIds(providers, family)) delete providers[memberId];
    this.writeProviders(providers);
  }
}

module.exports = { ModelsStore, providerFamily, describeProviders, familyMemberIds };
