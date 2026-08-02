"use strict";

const fs = require("fs");

class AppConfigStore {
  constructor(file, fallbackCwd) {
    this.file = file;
    this.fallbackCwd = fallbackCwd;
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
      config.recentCwds = [cwd, ...(config.recentCwds || []).filter((item) => item !== cwd)].slice(0, 12);
      config.projects = [cwd, ...(config.projects || []).filter((item) => item !== cwd)].slice(0, 20);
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
    const projects = Array.isArray(config.projects) ? config.projects.filter(Boolean) : [];
    if (projects.length) return projects;
    const initial = [config.lastCwd || this.fallbackCwd];
    config.projects = initial;
    this.write(config);
    return initial;
  }

  addProject(project) {
    if (typeof project !== "string" || !project) return this.getProjects();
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
