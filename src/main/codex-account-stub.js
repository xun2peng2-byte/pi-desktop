"use strict";

// Stub implementation for removed codex-account module
// Provides minimal interface to prevent runtime errors

class CodexAccountStub {
  async status() {
    return { ok: true, connected: false };
  }

  async usage() {
    return { ok: false, error: "Codex usage tracking is not available" };
  }

  async login() {
    return { ok: false, error: "Codex login is not available" };
  }

  async logout() {
    return { ok: true, connected: false };
  }
}

module.exports = { CodexAccountStub };
