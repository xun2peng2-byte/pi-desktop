"use strict";

const fs = require("fs");
const path = require("path");

class ModelsStore {
  constructor(agentDir) {
    this.file = path.join(agentDir, "models.json");
  }

  read() {
    try {
      const json = JSON.parse(fs.readFileSync(this.file, "utf8"));
      return { providers: json.providers || {}, path: this.file, error: null };
    } catch (error) {
      if (error && error.code === "ENOENT") {
        return { providers: {}, path: this.file, error: null };
      }
      return { providers: {}, path: this.file, error: error.message };
    }
  }

  writeProviders(providers) {
    let json = {};
    try {
      json = JSON.parse(fs.readFileSync(this.file, "utf8"));
    } catch (error) {
      if (error && error.code !== "ENOENT") json = {};
    }
    if (providers && Object.keys(providers).length) json.providers = providers;
    else delete json.providers;
    fs.mkdirSync(path.dirname(this.file), { recursive: true });
    fs.writeFileSync(this.file, JSON.stringify(json, null, 2) + "\n");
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

  deleteProvider(id) {
    const { providers } = this.read();
    delete providers[id];
    this.writeProviders(providers);
  }
}

module.exports = { ModelsStore };
