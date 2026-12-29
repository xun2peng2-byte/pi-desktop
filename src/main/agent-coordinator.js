"use strict";

const path = require("node:path");
const { agentBudget } = require("./agent-budget");
const { providerBackend } = require("./chat-kernels");

function projectKey(value) {
  if (!value) return "";
  const key = path.resolve(value);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

class AgentCoordinator {
  constructor({ workers, terminalSwarm, remote, now = Date.now }) {
    Object.assign(this, { workers, terminalSwarm, remote, now });
    this.signatures = new Map();
    this.timer = setInterval(() => this.refresh().catch(() => {}), 30000);
    this.timer.unref?.();
    this.changed = ({ worker }) => {
      if (!worker.parentSessionFile || this.refreshTimer) return;
      this.refreshTimer = setTimeout(() => {
        this.refreshTimer = null;
        this.refresh().catch(() => {});
      }, 1200);
      this.refreshTimer.unref?.();
    };
    workers.on("worker_update", this.changed);
  }

  shutdown() {
    clearInterval(this.timer);
    clearTimeout(this.refreshTimer);
    this.workers.off("worker_update", this.changed);
    this.signatures.clear();
  }

  async refresh() {
    if (this.refreshing || !this.remote.mobileCount || !this.remote.pairing) return;
    this.refreshing = true;
    try {
      const targets = this.remote.watched();
      const records = await this.scan();
      for (const file of targets) {
        const session = this.remote.channelStates().find(item => item.file === file);
        if (!session?.cwd) continue;
        const tasks = this.rows(file, session.cwd, records);
        const signature = JSON.stringify(tasks);
        if (this.signatures.get(file) === signature) continue;
        const prior = JSON.parse(this.signatures.get(file) || "[]");
        this.signatures.set(file, signature);
        if (this.signatures.size > 64) this.signatures.delete(this.signatures.keys().next().value);
        if (!tasks.length && !prior.length) continue;
        const alert = tasks.find(t => t.alert && !prior.some(old => old.id === t.id && old.alert === t.alert));
        await this.remote.publish({ type: "agent_status", file, tasks, alert: alert?.alert || "" });
        if (alert) this.remote.notify("settled", file);
      }
    } finally { this.refreshing = false; }
  }

  scan() {
    if (!this.scanning) this.scanning = this.terminalSwarm.coordinationRecords().finally(() => { this.scanning = null; });
    return this.scanning;
  }

  rows(file, cwd, records) {
    const match = projectKey(cwd);
    if (!match) return [];
    const tasks = this.workers.listWorkers().filter(w => w.parentSessionFile === file ||
      (!w.parentSessionFile && projectKey(w.requestedCwd) === match)).map(w => ({
      id: w.id, name: w.title.slice(0, 100), kernel: w.kernel || providerBackend(w.provider),
      model: w.provider + "/" + w.modelId, status: w.status,
      alert: /quota|429|配额|RESOURCE_EXHAUSTED/i.test(w.error || "") ? "配额不足" :
        (w.status === "running" && this.now() - w.lastActivity > 180000 ? "超过三分钟无进展" : ""),
    }));
    for (const { summary, snapshot } of records) {
      if (!summary.boundTerminalId || !summary.hasLiveProcess || !summary.workspacePaths?.some(dir => projectKey(dir) === match)) continue;
      for (const member of snapshot.members) {
        tasks.push({ id: "swarm:" + summary.id + ":" + member.name, name: member.name, kernel: "agy",
          model: member.model || "", status: member.state, alert: ({ stuck: "卡住", quota: "配额不足", error: "执行异常" })[member.alert?.kind] || "" });
      }
    }
    return tasks.slice(0, 100);
  }

  async handle(file, cwd, command, stillAllowed = () => true) {
    const records = await this.scan();
    const tasks = this.rows(file, cwd, records);
    if (!stillAllowed()) throw new Error("设备或会话已变化");
    if (command.type === "agents_list") return { tasks, budget: agentBudget.status(),
      models: this.workers.listAvailableModels().map(m => m.provider + "/" + m.id).slice(0, 500),
      swarmModels: (this.terminalSwarm.antigravityService?.cachedModels?.() || []).map(m => m.id) };
    const task = tasks.find(t => t.id === command.id);
    if (!task || !["nudge", "switch-model"].includes(command.action)) throw new Error("无效的协作任务");
    if (task.kernel === "agy") {
      const record = records.find(r => r.snapshot.members.some(m => "swarm:" + r.summary.id + ":" + m.name === task.id));
      if (command.action === "switch-model" && command.model &&
        !this.terminalSwarm.antigravityService?.cachedModels?.().some(m => m.id === command.model)) throw new Error("未知的蜂群模型");
      const result = await this.terminalSwarm.memberAction({ swarmId: record.summary.id, memberName: task.name,
        action: command.action, model: command.model, terminalId: record.summary.boundTerminalId });
      if (!result.dispatched) throw new Error("蜂群终端已离线");
    } else {
      await this.workers.control(command.id, { action: command.action, model: command.model });
    }
    return { accepted: true };
  }
}

module.exports = { AgentCoordinator };
