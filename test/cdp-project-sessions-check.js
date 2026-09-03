// 验证项目会话默认折叠、最近仅收纳无项目会话，以及侧栏使用统一滚动区。
"use strict";

const path = require("node:path");
const { createCdpClient } = require("./cdp-client");

const PORT = process.env.CDP_PORT || 9556;
const TEST_PROJECT = path.resolve(__dirname, "..");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let ws;
let evaluate;
let failures = 0;

function check(name, condition, details) {
  console.log(`${condition ? "PASS" : "FAIL"}  ${name}${details ? `  | ${details}` : ""}`);
  if (!condition) failures += 1;
}

async function waitFor(expression, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await evaluate(expression)) return true;
    await sleep(100);
  }
  return false;
}

async function main() {
  let target;
  for (let attempt = 0; attempt < 60; attempt += 1) {
    try {
      const response = await fetch(`http://127.0.0.1:${PORT}/json`);
      target = (await response.json()).find((item) => item.type === "page" && item.url.includes("index.html"));
      if (target) break;
    } catch {}
    await sleep(250);
  }
  if (!target) throw new Error("找不到 CDP 页面目标");

  ws = new WebSocket(target.webSocketDebuggerUrl);
  ({ evaluate } = createCdpClient(ws));
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  check("应用启动完成", await waitFor("state.bootReady === true"));
  await evaluate(`(async () => {
    if (!state.projects.length) state.projects = await window.piDesktop.addProject(${JSON.stringify(TEST_PROJECT)});
    renderProjects();
  })()`);
  check("项目列表已渲染", await waitFor("document.querySelectorAll('#project-list .project-item').length > 0"));
  const order = await evaluate(`(() => {
    const items = [...document.querySelectorAll("#project-list .project-item")];
    return {
      names: items.map((item) => item.querySelector(".project-name")?.textContent || ""),
      emptyRows: items.filter((item) => item.dataset.projectKind === "empty").length,
      quickButtons: items.filter((item) => item.querySelector(".project-new-session")).length,
    };
  })()`);
  check("项目列表不显示空项目行", order.emptyRows === 0, JSON.stringify(order));
  check("每个项目都有快捷新建按钮", order.quickButtons === order.names.length, JSON.stringify(order));

  const project = await evaluate(`document.querySelector("#project-list .project-item")?.dataset.cwd || ""`);
  if (project) {
    const sessionFixture = await evaluate(`(() => {
      const cwd = ${JSON.stringify(project)};
      const now = Date.now();
      state.cwd = cwd;
      state.connected = true;
      state.projectConnecting = false;
      state.sessionFilter = "";
      state.pinned = new Set();
      state.sessions = [
        ...Array.from({ length: 7 }, (_, index) => ({
          file: ${JSON.stringify(project)} + "\\session-" + index + ".jsonl",
          cwd,
          title: "项目会话 " + index,
          mtime: now - index * 1000,
          size: 1000,
        })),
        { file: "unscoped-session.jsonl", cwd: state.emptyProjectCwd, title: "无项目会话", mtime: now + 1000, size: 1000 },
        { file: "legacy-unscoped-session.jsonl", cwd: "", title: "未记录项目的会话", mtime: now + 500, size: 1000 },
        { file: "other-project-session.jsonl", cwd: cwd + "-other", title: "其他项目会话", mtime: now + 1500, size: 1000 },
      ];
      state.runningSessions.clear();
      state.runDetails.clear();
      state.runStarts.clear();
      expandedProjectCwds.delete(cwd);
      expandedProjectSessionCwds.delete(cwd);
      renderSessionList();
      const item = [...document.querySelectorAll("#project-list .project-item")]
        .find((candidate) => candidate.dataset.cwd === cwd);
      return {
        expanded: item?.dataset.expanded,
        projectSessions: !![...document.querySelectorAll("#project-list .project-sessions")]
          .find((candidate) => candidate.dataset.cwd === cwd),
        recentTitles: [...document.querySelectorAll("#session-list .session-title")]
          .map((candidate) => candidate.textContent.trim()),
      };
    })()`);
    check("项目会话默认折叠", sessionFixture.expanded === "false" && !sessionFixture.projectSessions, sessionFixture);
    check(
      "最近只显示无项目会话",
      sessionFixture.recentTitles.join(",") === "无项目会话,未记录项目的会话",
      sessionFixture
    );

    const runningGroup = await evaluate(`(() => {
      const cwd = ${JSON.stringify(project)};
      state.runningSessions = new Map([
        [cwd + "\\session-0.jsonl", cwd],
        ["other-project-session.jsonl", cwd + "-other"],
      ]);
      renderSessionList();
      const group = [...document.querySelectorAll("#session-list .session-status-group.running")]
        .find((head) => head.textContent.includes("运行中"));
      const titles = [];
      let node = group?.nextElementSibling;
      while (node && !node.classList.contains("session-group-head")) {
        const title = node.querySelector?.(".session-title");
        if (title) titles.push(title.textContent.trim());
        node = node.nextElementSibling;
      }
      state.runningSessions = new Map();
      renderSessionList();
      return { hasGroup: !!group, titles };
    })()`);
    check(
      "运行中分组跨项目展示项目会话",
      runningGroup.hasGroup &&
        runningGroup.titles.includes("项目会话 0") &&
        runningGroup.titles.includes("其他项目会话"),
      runningGroup
    );

    const expandedProject = await evaluate(`(() => {
      const item = [...document.querySelectorAll("#project-list .project-item")]
        .find((candidate) => candidate.dataset.cwd === ${JSON.stringify(project)});
      item?.querySelector(".project-name")?.click();
      const nextItem = [...document.querySelectorAll("#project-list .project-item")]
        .find((candidate) => candidate.dataset.cwd === ${JSON.stringify(project)});
      const group = [...document.querySelectorAll("#project-list .project-sessions")]
        .find((candidate) => candidate.dataset.cwd === ${JSON.stringify(project)});
      return {
        expanded: nextItem?.getAttribute("aria-expanded"),
        visible: group?.querySelectorAll(".session-item").length || 0,
        more: !!group?.querySelector(".project-session-more"),
      };
    })()`);
    check("点击项目名称展开会话", expandedProject.expanded === "true", expandedProject);
    check("展开后默认显示五个会话", expandedProject.visible === 5, expandedProject);
    check("超过五个会话显示展开按钮", expandedProject.more, expandedProject);

    const expandedSessions = await evaluate(`(() => {
      const group = [...document.querySelectorAll("#project-list .project-sessions")]
        .find((item) => item.dataset.cwd === ${JSON.stringify(project)});
      group?.querySelector(".project-session-more")?.click();
      const nextGroup = [...document.querySelectorAll("#project-list .project-sessions")]
        .find((item) => item.dataset.cwd === ${JSON.stringify(project)});
      return {
        visible: nextGroup ? nextGroup.querySelectorAll(".session-item").length : 0,
        expanded: nextGroup?.querySelector(".project-session-more")?.getAttribute("aria-expanded"),
      };
    })()`);
    check("展开按钮显示剩余项目会话", expandedSessions.visible === 7 && expandedSessions.expanded === "true", expandedSessions);

    const collapsedAgain = await evaluate(`(() => {
      const item = [...document.querySelectorAll("#project-list .project-item")]
        .find((candidate) => candidate.dataset.cwd === ${JSON.stringify(project)});
      item?.querySelector(".project-name")?.click();
      const nextItem = [...document.querySelectorAll("#project-list .project-item")]
        .find((candidate) => candidate.dataset.cwd === ${JSON.stringify(project)});
      return {
        expanded: nextItem?.getAttribute("aria-expanded"),
        projectSessions: !![...document.querySelectorAll("#project-list .project-sessions")]
          .find((candidate) => candidate.dataset.cwd === ${JSON.stringify(project)}),
      };
    })()`);
    check("再次点击项目名称折叠会话", collapsedAgain.expanded === "false" && !collapsedAgain.projectSessions, collapsedAgain);

    const scrollLayout = await evaluate(`(() => {
      const cwd = ${JSON.stringify(project)};
      const now = Date.now();
      state.sessions = [
        ...Array.from({ length: 30 }, (_, index) => ({
          file: ${JSON.stringify(project)} + "\\long-" + index + ".jsonl",
          cwd,
          title: "长项目会话 " + index,
          mtime: now - index * 1000,
          size: 1000,
        })),
        ...Array.from({ length: 25 }, (_, index) => ({
          file: "unscoped-long-" + index + ".jsonl",
          cwd: state.emptyProjectCwd,
          title: "长无项目会话 " + index,
          mtime: now - index * 1000,
          size: 1000,
        })),
      ];
      expandedProjectCwds.add(cwd);
      expandedProjectSessionCwds.add(cwd);
      renderSessionList();
      const sidebarScroll = document.getElementById("sidebar-scroll");
      const projectList = document.getElementById("project-list");
      const sessionList = document.getElementById("session-list");
      const projectRect = projectList.getBoundingClientRect();
      const sessionRect = sessionList.getBoundingClientRect();
      return {
        scrollable: sidebarScroll.scrollHeight > sidebarScroll.clientHeight,
        overflowY: getComputedStyle(sidebarScroll).overflowY,
        ordered: projectRect.bottom <= sessionRect.top,
      };
    })()`);
    check("项目和最近共用侧栏滚动区", scrollLayout.scrollable && scrollLayout.overflowY === "auto" && scrollLayout.ordered, scrollLayout);
  }

  ws.close();
  console.log(failures ? `\n${failures} 项失败` : "\n全部通过");
  process.exit(failures ? 1 : 0);
}

main().catch((error) => {
  console.error("测试异常:", error.message);
  process.exit(2);
});
