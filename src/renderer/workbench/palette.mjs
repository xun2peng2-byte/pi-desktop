export function sources({ api, cwd, tabs, database, refresh, confirm, report }) {
  return [
    api.sshList().then(({ connections = [] }) => connections.map(c => ({
      label: c.name, detail: c.host, group: "SSH", keys: "ssh host " + c.name, run: () => tabs.openSsh(c.id),
    }))),
    api.dbListSources().then(({ sources = [] }) => sources.map(s => ({
      label: s.name, detail: s.type, keys: "db database 数据源 " + s.name, group: "数据库", run: () => database(s.id),
    }))),
    api.terminalWorkflowsList(cwd).then(({ workflows = [] }) => workflows.map(w => ({
      label: w.name, detail: w.description || "填入终端", group: "工作流", keys: "terminal workflows 终端 " + (w.tags || []).join(" "),
      run: () => {
        if (/[\r\n]/.test(w.command)) throw new Error("多行工作流请从终端工作流抽屉确认执行");
        tabs.openTerminal({ cwd, prefillCommand: w.command });
      },
    }))),
    api.gitInspect({ root: cwd, action: "branches" }).then(({ local = [], root }) => local.map(b => ({
      label: b.name, detail: b.subject, keys: "git branch 分支 " + b.name, group: "Git 分支",
      run: async () => {
        if (!await confirm({ title: "切换分支", message: root + "\n切换到 " + b.name + "？", okText: "切换" })) return;
        const result = await api.gitInspect({ root: cwd, repo: root, action: "checkout", branch: b.name });
        if (!result.ok) throw new Error(result.error);
        report("已切换到 " + b.name);
        refresh();
      },
    }))),
  ];
}

export function usageKey(row) {
  return JSON.stringify([row.group, row.label, row.detail || ""]);
}

export function weight(row, history, now) {
  const record = history[usageKey(row)];
  if (!record || !Number.isFinite(record.time) || !Number.isFinite(record.count)) return 0;
  return Math.round(180 * Math.log2(1 + record.count) / (1 + Math.max(0, now - record.time) / 604800000));
}

export function remember(row, history, now) {
  const key = usageKey(row);
  history[key] = { count: Math.min(200, (Number(history[key]?.count) || 0) + 1), time: now };
  return Object.fromEntries(Object.entries(history).sort((a, b) => b[1].time - a[1].time).slice(0, 160));
}
