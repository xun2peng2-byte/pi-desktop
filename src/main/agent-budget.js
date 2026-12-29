"use strict";

// Count actual live children, including ones still exiting after a channel switch.
class AgentBudget {
  constructor(limit = process.env.PI_DESKTOP_MAX_AGENT_PROCESSES) {
    this.limit = Math.max(2, Math.min(64, Math.trunc(Number(limit)) || 14));
    this.children = new Map();
  }

  spawn(kernel, launch) {
    if (this.children.size >= this.limit) {
      const error = new Error(`代理进程已达到全局上限（${this.limit}），请关闭空闲会话或等待任务完成`);
      error.code = "AGENT_CAPACITY";
      throw error;
    }
    const child = launch();
    this.children.set(child, kernel);
    const release = () => this.children.delete(child);
    child.once("exit", release);
    child.once("close", release);
    child.once("error", () => { if (!child.pid) release(); });
    return child;
  }

  status() {
    const kernels = {};
    for (const name of this.children.values()) kernels[name] = (kernels[name] || 0) + 1;
    return { limit: this.limit, used: this.children.size, kernels };
  }
}

module.exports = { AgentBudget, agentBudget: new AgentBudget() };
