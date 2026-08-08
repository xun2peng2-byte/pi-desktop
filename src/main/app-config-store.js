"use strict";

const fs = require("fs");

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

  read() {
    if (!this.loaded) {
      try {
        this.cachedConfig = JSON.parse(fs.readFileSync(this.file, "utf8"));
      } catch {
        this.cachedConfig = {};
      }
      this.loaded = true;
    }
    return cloneConfig(this.cachedConfig);
  }

  write(config) {
    try {
      fs.writeFileSync(this.file, JSON.stringify(config, null, 2));
      this.cachedConfig = cloneConfig(config);
      this.loaded = true;
    } catch {
      // Persisted navigation state is best-effort; the app must remain usable.
    }
  }

  update(mutator) {
    const config = this.read();
    const result = mutator(config);
    this.write(config);
    return result;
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
    });
  }

  getPinned() {
    const pinned = this.read().pinned;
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

  getProjectState() {
    const config = this.read();
    const state = this.normalizeProjectState(config);
    if (state.changed) this.write(config);
    return { projects: state.projects, pinnedProjects: state.pinnedProjects };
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

module.exports = { AppConfigStore };
