"use strict";

const fs = require("fs");

class AppConfigStore {
  constructor(file, fallbackCwd, options = {}) {
    this.file = file;
    this.fallbackCwd = fallbackCwd;
    this.excludedProjects = new Set(
      Array.isArray(options.excludedProjects) ? options.excludedProjects.filter(Boolean) : []
    );
  }

  isProject(cwd) {
    return typeof cwd === "string" && !!cwd && !this.excludedProjects.has(cwd);
  }

  read() {
    try {
      return JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch {
      return {};
    }
  }

  write(config) {
    try {
      fs.writeFileSync(this.file, JSON.stringify(config, null, 2));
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

  rememberCwd(cwd) {
    this.update((config) => {
      config.lastCwd = cwd;
      const recent = (config.recentCwds || []).filter((item) => item !== cwd && this.isProject(item));
      const projects = (config.projects || []).filter((item) => item !== cwd && this.isProject(item));
      config.recentCwds = this.isProject(cwd) ? [cwd, ...recent].slice(0, 12) : recent.slice(0, 12);
      config.projects = this.isProject(cwd) ? [cwd, ...projects].slice(0, 20) : projects.slice(0, 20);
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

  getProjects() {
    const config = this.read();
    const projects = Array.isArray(config.projects) ? config.projects.filter((item) => this.isProject(item)) : [];
    if (projects.length) {
      if (projects.length !== (config.projects || []).length) {
        config.projects = projects;
        this.write(config);
      }
      return projects;
    }
    const initialCwd = this.isProject(config.lastCwd) ? config.lastCwd : this.fallbackCwd;
    const initial = this.isProject(initialCwd) ? [initialCwd] : [];
    config.projects = initial;
    this.write(config);
    return initial;
  }

  addProject(project) {
    if (!this.isProject(project)) return this.getProjects();
    this.update((config) => {
      config.projects = [project, ...(config.projects || []).filter((item) => item !== project)].slice(0, 20);
    });
    return this.getProjects();
  }

  removeProject(project) {
    this.update((config) => {
      config.projects = (config.projects || []).filter((item) => item !== project);
    });
    return this.getProjects();
  }
}

module.exports = { AppConfigStore };
