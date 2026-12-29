import { confirmAction, button, el, box, checked, field, select, panel } from "./ui.mjs";

const triggers = [["cron", "定时任务"], ["turn_end", "对话轮次结束"], ["tool_before", "工具开始"],
  ["tool_after", "工具结束"], ["git_before_commit", "Git 面板提交前"], ["test_failed", "测试失败"]];
const actions = [["notify", "发送通知"], ["program", "运行本地程序"], ["agent", "交给执行模型"]];

function check(title, value) {
  const label = el("label");
  const input = field(title, "", "checkbox");
  input.checked = !!value;
  label.append(input, " " + title);
  return { label, input };
}

export async function automation({ api, cwd }) {
  const { body, dialog, status, bar } = panel("自动化 · 定时任务与 Hooks");
  const sidebar = box("wb-list"), form = box("wb-preview wb-form");
  body.append(box("wb-columns", sidebar, form));
  const request = (action, params) => checked(api.automation({ action, ...params }));
  const { models } = await checked(api.piWorkerModels());
  let nativeModels;
  let data;
  function edit(rule = {}) {
    const title = field("任务名称", rule.title), project = select(data.projects, rule.cwd || cwd);
    const trigger = select(triggers, rule.trigger), action = select(actions, rule.action);
    const cron = field("Cron 表达式", rule.cron || "0 2 * * *");
    const filter = field("仅指定工具，留空匹配全部", rule.filter);
    const program = field("可执行程序绝对路径", rule.program);
    const args = el("textarea");
    args.placeholder = "每行一个参数，无需额外引号";
    args.value = (rule.args || []).join("\n");
    const model = select(models.map(m => m.provider + "/" + m.id), rule.model);
    const refreshModels = button("刷新三内核模型", async () => {
      nativeModels = checked(api.piWorkerModels(true));
      const available = await nativeModels;
      models.splice(0, models.length, ...available.models);
      const prior = model.value || rule.model;
      model.replaceChildren(...models.map(m => {
        const id = m.provider + "/" + m.id;
        return new Option(id, id, false, id === prior);
      }));
    });
    const task = el("textarea");
    task.value = rule.task || "";
    task.placeholder = "任务内容";
    const timeout = field("超时秒数", rule.timeout || 300, "number");
    const enabled = check("启用", rule.enabled);
    const notify = check("通知桌面和已配对手机", rule.notify !== false);
    const tree = check("使用独立 Git 工作树", rule.worktree);
    const timing = box("wb-form", cron, el("small", "分钟 小时 日期 月份 星期，使用电脑本地时间。应用运行时生效。"));
    const programFields = box("wb-form", program, args, el("small", "直接运行该程序，参数逐行传入。请勿填写密码或令牌。"));
    const agentFields = box("wb-form", model, refreshModels, task, tree.label);
    const hint = el("small");
    const update = () => {
      timing.hidden = trigger.value !== "cron";
      filter.hidden = !["tool_before", "tool_after", "test_failed"].includes(trigger.value);
      programFields.hidden = action.value !== "program";
      agentFields.hidden = action.value !== "agent";
      if (!agentFields.hidden && !nativeModels) refreshModels.click();
      hint.textContent = trigger.value === "tool_before" ? "Pi 等待检查通过。Codex 和 ACP 的原生工具启动事件用于异步检查与通知。"
        : trigger.value === "git_before_commit" ? "检查进程失败将阻止本次面板提交。模型审查仅在任务执行失败时阻止提交。" : "";
    };
    action.onchange = trigger.onchange = update;
    const save = button("保存规则", async () => {
      const value = { title: title.value, cwd: project.value, trigger: trigger.value, action: action.value,
        cron: cron.value, filter: filter.hidden ? "" : filter.value, enabled: enabled.input.checked, notify: notify.input.checked,
        program: program.value, args: args.value ? args.value.split("\n") : [], timeout: Number(timeout.value),
        task: task.value, model: model.value, worktree: tree.input.checked };
      if (value.enabled && value.action !== "notify" && !await confirmAction("确认按所选触发条件自动执行？\n" +
        value.cwd + "\n" + (value.action === "program" ? [value.program, ...value.args].join(" ") : value.model + "\n" + value.task))) return;
      await request("save", { id: rule.id, rule: value });
      await refresh();
      status.textContent = "规则已保存";
    }, "wb-primary");
    const controls = box("wb-row", save);
    if (rule.id) {
      const running = data.running.includes(rule.id);
      controls.append(button(running ? "停止" : "立即运行", async () => {
        if (!running && !await confirmAction("立即运行「" + rule.title + "」？")) return;
        const pending = request(running ? "stop" : "run", { id: rule.id });
        status.textContent = running ? "正在停止…" : "运行中…";
        setTimeout(() => { if (dialog.open) refresh(rule.id).catch(() => {}); }, 400);
        try { await pending; } finally { await refresh(rule.id); }
      }), button("删除", async () => {
        if (!await confirmAction("删除规则「" + rule.title + "」？")) return;
        await request("remove", { id: rule.id });
        await refresh();
      }));
    }
    form.replaceChildren(el("strong", rule.id ? "编辑规则" : "新建规则"), title, project, trigger, timing, filter,
      hint, action, programFields, agentFields, box("wb-row", "超时（秒）", timeout), box("wb-row", enabled.label, notify.label), controls);
    update();
  }
  async function refresh(id) {
    data = await request("list");
    sidebar.replaceChildren(el("strong", "规则"));
    for (const rule of data.rules) {
      const label = data.running.includes(rule.id) ? "运行中" : rule.enabled ? "已启用" : "停用";
      sidebar.append(button(rule.title + " · " + label + "\n" + (rule.cron || triggers.find(x => x[0] === rule.trigger)?.[1]) +
        "   " + rule.cwd, () => edit(rule)));
    }
    sidebar.append(el("strong", "最近运行"));
    for (const run of data.history) sidebar.append(button(run.title + " · " + run.status + " · " +
      new Date(run.startedAt).toLocaleString(), () => form.replaceChildren(el("strong", run.title + " · " + run.duration + " ms"),
        el("pre", run.detail || run.status, "wb-code"))));
    edit(data.rules.find(r => r.id === id));
    status.textContent = data.projects.length ? "规则仅存本机。通知可包含输出摘要。" : "请先添加项目";
  }
  bar.append(button("刷新", () => refresh()), button("新建规则", () => edit()));
  await refresh();
}

export async function agents({ api, file }) {
  const { body, bar, status, dialog } = panel("协作任务与蜂群");
  const request = (type, extra) => checked(api.agentRequest({ type, file, ...extra }));
  const tasks = box("wb-list");
  const task = el("textarea");
  task.placeholder = "描述要委派的任务";
  task.rows = 6;
  const model = el("select"), role = select([["implementer", "执行"], ["@verifier", "只读审查"]]);
  const tree = check("独立 Git 工作树", false);
  const toggle = check("允许模型委派", false);
  toggle.input.onchange = async () => {
    try {
      await checked(api.piWorkerConfigure({ enabled: toggle.input.checked }));
      await refresh();
    } catch (error) { status.textContent = error.message; }
  };
  const launch = button("派发任务", async () => {
    await request("start", { model: model.value, task: task.value, role: role.value, worktree: tree.input.checked });
    task.value = "";
    await refresh();
  }, "wb-primary");
  body.append(box("wb-columns", tasks, box("wb-preview wb-form", el("strong", "新任务"), toggle.label, model, role, task,
    tree.label, launch, el("small", "切换模型会停止原任务并在原目录启动新任务，保留已经写入的文件。"))));
  let refreshing;
  async function refresh() {
    if (refreshing) return;
    refreshing = true;
    try {
      const [data, settings] = await Promise.all([request("agents_list"), checked(api.piWorkerStatus())]);
      toggle.input.checked = settings.enabled;
      if (data.models.join("\n") !== Array.from(model.options, opt => opt.value).join("\n")) {
        const prior = model.value || (settings.resolvedModel ? settings.resolvedModel.provider + "/" + settings.resolvedModel.id : null);
        model.replaceChildren(...data.models.map(id => new Option(id, id, false, id === prior)));
      }
      status.textContent = "代理进程 " + data.budget.used + "/" + data.budget.limit + " · 运行中 " + settings.runningCount;
      tasks.replaceChildren(el("strong", "当前会话与项目蜂群"));
      for (const row of data.tasks) {
        const picker = select(row.kernel === "agy" ? data.swarmModels : data.models, row.model);
        const control = async action => {
          if (action === "switch-model" && !await confirmAction("切换到 " + picker.value + " 并继续任务？")) return;
          await request("agent_control", { id: row.id, action, model: picker.value });
          await refresh();
        };
        const actions = box("wb-row", button("催办", () => control("nudge")), button("换模型", () => control("switch-model")));
        if (row.kernel !== "agy") actions.append(button("查看输出", async () => {
          const { worker } = await checked(api.piWorkerGet(row.id));
          const viewer = panel(worker.title);
          viewer.body.append(el("pre", worker.finalOutput || worker.error || worker.currentActivity, "wb-code"));
        }), button("停止", async () => { await checked(api.piWorkerAbort(row.id)); await refresh(); }));
        tasks.append(box("wb-preview wb-task", el("strong", row.name), el("span", row.status + " · " + row.model + " " + row.alert), picker, actions));
      }
    } finally { refreshing = false; }
  }
  bar.append(button("刷新", async () => { await checked(api.piWorkerModels(true)); await refresh(); }));
  await refresh();
  checked(api.piWorkerModels(true)).then(() => dialog.open && refresh()).catch(error => { status.textContent = error.message; });
  let timer;
  const off = api.onPiWorkerEvent(() => {
    clearTimeout(timer);
    timer = setTimeout(() => refresh().catch(error => { status.textContent = error.message; }), 700);
  });
  dialog.addEventListener("close", () => { clearTimeout(timer); off?.(); });
}
