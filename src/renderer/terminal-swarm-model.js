"use strict";

(function (root) {
  const FALLBACK_MODELS = Object.freeze([
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)", reasoning: true },
    { id: "gemini-4-carbon-high", name: "Gemini 4 Carbon (High)", reasoning: true },
    { id: "gemini-4-hydrogen-high", name: "Gemini 4 Hydrogen (High)", reasoning: true },
    { id: "gemini-pro-orchestrator", name: "Gemini Pro Orchestrator", reasoning: true },
    { id: "claude-opus-5-5-high", name: "Claude Opus 5.5 (High)", reasoning: true },
    { id: "claude-sonnet-5-5-high", name: "Claude Sonnet 5.5 (High)", reasoning: true },
  ]);

  const EFFORT_OPTIONS = Object.freeze([
    { id: "default", label: "默认" },
    { id: "low", label: "low" },
    { id: "medium", label: "medium" },
    { id: "high", label: "high" },
    { id: "xhigh", label: "xhigh" },
    { id: "max", label: "max" },
  ]);

  const PERMISSION_OPTIONS = Object.freeze([
    { id: "default", label: "default" },
    { id: "auto", label: "auto" },
    { id: "accept-edits", label: "accept-edits" },
    { id: "plan", label: "plan" },
    { id: "skip-permissions", label: "skip-permissions" },
  ]);

  const TEAM_HINTS = Object.freeze([
    { id: "verifier", label: "独立验证者 verifier", promptText: "包含独立验证者 verifier 负责单测与回归验收" },
    { id: "monitor", label: "停滞监控 monitor", promptText: "启用停滞监控 monitor 巡检超时与配额限流" },
    { id: "share", label: "隔离工作区 share", promptText: "并行编码角色使用 workspace:share 隔离工作区" },
    { id: "readonly", label: "仅只读调研", promptText: "所有成员仅执行只读调研与审查，不修改源码文件" },
  ]);

  const PRESETS = Object.freeze([
    {
      id: "parallel-dev",
      title: "并行开发",
      subtitle: "前后端拆分独立副本并行编码与联调",
      icon: "parallel",
      promptTemplate: "按模块拆分并行实现以下需求，先对齐接口契约再分头编码，最终由独立验证者跑完测试与静态检查：",
      defaultHints: ["verifier", "monitor", "share"],
    },
    {
      id: "code-audit",
      title: "全面代码审查",
      subtitle: "安全、性能、边界与单测覆盖多视角审计",
      icon: "audit",
      promptTemplate: "对当前项目开展多视角代码审计（安全/CSP、边界与错误处理、性能、测试覆盖），汇总分级问题清单与修复建议：",
      defaultHints: ["verifier", "readonly"],
    },
    {
      id: "bug-hunt",
      title: "疑难排错",
      subtitle: "日志定位、最小复现、修复与回归验证",
      icon: "bug",
      promptTemplate: "并行排查以下故障：一路定位根因与日志证据，一路构造最小复现用例，修复后补齐回归测试：",
      defaultHints: ["verifier", "share"],
    },
    {
      id: "refactor-verify",
      title: "重构与验证",
      subtitle: "结构解耦并由独立验证者执行单测兜底",
      icon: "refactor",
      promptTemplate: "在不破坏既有行为的前提下重构以下模块，拆分职责、清理坏味道，并由独立验证者做全量单测与 lint 验收：",
      defaultHints: ["verifier", "monitor", "share"],
    },
  ]);

  // --------------------------------------------------------------------------
  // 纯辅助函数（导出并覆盖单元测试）
  // --------------------------------------------------------------------------

  function round1(value) {
    return Math.round(value * 10) / 10;
  }

  function compactLabel(text, maxLen = 11) {
    const clean = String(text || "").trim();
    if (!clean) return "";
    return clean.length > maxLen ? `${clean.slice(0, maxLen - 1)}…` : clean;
  }

  function formatDurationShort(ms) {
    if (!Number.isFinite(ms) || ms <= 0) return "";
    const sec = Math.max(1, Math.floor(ms / 1000));
    if (sec < 60) return `${sec}s`;
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m`;
    const hr = Math.floor(min / 60);
    return `${hr}h${min % 60}m`;
  }

  function shortTime(raw) {
    const text = String(raw || "").trim();
    const match = /\b(\d{2}:\d{2}:\d{2})\b/.exec(text);
    return match ? match[1] : text.slice(-8);
  }

  function shortModelName(modelId) {
    const clean = String(modelId || "").trim();
    if (!clean) return "";
    return clean
      .replace(/-(?:high|medium|low|xhigh|max)$/i, "")
      .replace(/^claude-/, "claude-")
      .replace(/^gemini-/, "gemini-");
  }

  /**
   * 计算蜂群交互式 SVG 拓扑布局：
   * - coordinator 位于画布中心
   * - 1..6 名 worker 均匀分布于外椭圆（4 名时精准落在四角，与暗色原型一致）
   * - 7..12+ 名 worker 自动拆分为双同心椭圆并平滑缩小半径，防止节点重叠
   * - 边使用平滑二次贝塞尔曲线，双向边反向拱起，并计算 #seq 胶囊落点
   */
  function computeTopologyLayout(snapshot, width = 382, height = 178) {
    const w = Math.max(180, Number.isFinite(Number(width)) && Number(width) > 0 ? Number(width) : 382);
    const h = Math.max(120, Number.isFinite(Number(height)) && Number(height) > 0 ? Number(height) : 178);
    const rawMembers = Array.isArray(snapshot?.members) ? snapshot.members : [];
    if (!rawMembers.length) return { nodes: [], edges: [] };

    const cx = w / 2;
    const cy = h / 2;

    const coordIndex = rawMembers.findIndex(
      (m) => m && (m.role === "coordinator" || String(m.name || "").toLowerCase() === "coordinator")
    );
    const coordinator = coordIndex >= 0 ? rawMembers[coordIndex] : null;
    const workers = rawMembers.filter((_, idx) => idx !== coordIndex);

    const workerCount = workers.length;
    const baseMin = Math.min(w, h);
    const coordR = round1(
      workerCount <= 6
        ? Math.max(16, Math.min(23, baseMin * 0.13))
        : workerCount <= 8
          ? Math.max(15, Math.min(20, baseMin * 0.112))
          : Math.max(14, Math.min(18, baseMin * 0.1))
    );
    const workerR = round1(
      workerCount <= 4
        ? Math.max(15, Math.min(20, baseMin * 0.112))
        : workerCount <= 6
          ? Math.max(14, Math.min(17.5, baseMin * 0.098))
          : workerCount <= 8
            ? Math.max(12.5, Math.min(15.5, baseMin * 0.086))
            : Math.max(11, Math.min(13.5, baseMin * 0.074))
    );

    const nodes = [];
    const nodeByName = new Map();

    const pushNode = (member, x, y, r, isCoordinator) => {
      const node = {
        name: String(member?.name || ""),
        role: String(member?.role || (isCoordinator ? "coordinator" : "worker")),
        state: String(member?.state || (member?.killed ? "killed" : "waiting")),
        x: round1(x),
        y: round1(y),
        r: round1(r),
        isCoordinator: Boolean(isCoordinator),
        hasAlert: Boolean(member?.alert),
        alertKind: member?.alert?.kind || "",
        activity: String(member?.activity || ""),
      };
      nodes.push(node);
      nodeByName.set(node.name, node);
    };

    if (coordinator) {
      pushNode(coordinator, cx, cy, coordR, true);
    }

    const padX = workerR + 12;
    const padY = workerR + 10;
    const maxRx = Math.max(44, cx - padX);
    const maxRy = Math.max(36, cy - padY);

    if (workerCount > 0) {
      const canDualRing = workerCount > 12 && maxRy * 0.56 >= coordR + workerR + 12;
      if (!canDualRing) {
        let angles;
        if (workerCount === 1) {
          angles = [0];
        } else if (workerCount === 2) {
          angles = [Math.PI, 0];
        } else if (workerCount === 3) {
          angles = [(-5 * Math.PI) / 6, -Math.PI / 6, Math.PI / 2];
        } else if (workerCount === 4) {
          // NW, NE, SW, SE —— 贴合暗色原型布局
          angles = [(-148 * Math.PI) / 180, (-32 * Math.PI) / 180, (148 * Math.PI) / 180, (32 * Math.PI) / 180];
        } else {
          // 5..12 名 worker 均匀分布于宽外椭圆，彻底杜绝与中心 coordinator 及相邻节点碰撞
          const startAngle = workerCount === 8 ? -Math.PI / 2 + Math.PI / 8 : -Math.PI / 2;
          angles = workers.map((_, idx) => startAngle + (idx * 2 * Math.PI) / workerCount);
        }

        const rx = workerCount === 1 ? Math.min(maxRx, w * 0.32) : maxRx * (workerCount > 6 ? 0.96 : 0.92);
        const ry = Math.max(
          Math.min(maxRy, coordR + workerR + 14),
          maxRy * (workerCount > 6 ? 0.94 : 0.88)
        );
        workers.forEach((member, idx) => {
          const theta = angles[idx];
          pushNode(member, cx + Math.cos(theta) * rx, cy + Math.sin(theta) * ry, workerR, false);
        });
      } else {
        // 13+ 名超大规模蜂群且画布高度足够时，采用安全间距的双同心椭圆
        const innerCount = Math.min(6, Math.ceil(workerCount * 0.38));
        const outerCount = workerCount - innerCount;
        const innerRx = Math.max(coordR + workerR + 14, maxRx * 0.58);
        const innerRy = Math.max(coordR + workerR + 12, maxRy * 0.56);
        const outerRx = maxRx * 0.96;
        const outerRy = maxRy * 0.95;

        for (let i = 0; i < innerCount; i += 1) {
          const theta = -Math.PI / 2 + (i * 2 * Math.PI) / innerCount;
          pushNode(workers[i], cx + Math.cos(theta) * innerRx, cy + Math.sin(theta) * innerRy, workerR, false);
        }
        const phase = outerCount > 0 ? Math.PI / outerCount : 0;
        for (let j = 0; j < outerCount; j += 1) {
          const theta = -Math.PI / 2 + phase + (j * 2 * Math.PI) / outerCount;
          pushNode(
            workers[innerCount + j],
            cx + Math.cos(theta) * outerRx,
            cy + Math.sin(theta) * outerRy,
            workerR,
            false
          );
        }
      }
    }

    const rawEdges = Array.isArray(snapshot?.edges) ? snapshot.edges : [];
    const edgeSet = new Set();
    for (const e of rawEdges) {
      if (e && e.from && e.to && e.from !== e.to) {
        edgeSet.add(`${e.from}->${e.to}`);
      }
    }

    const edges = [];
    for (const raw of rawEdges) {
      if (!raw || !raw.from || !raw.to || raw.from === raw.to) continue;
      const fromNode = nodeByName.get(raw.from);
      const toNode = nodeByName.get(raw.to);
      if (!fromNode || !toNode) continue;

      const dx = toNode.x - fromNode.x;
      const dy = toNode.y - fromNode.y;
      const dist = Math.hypot(dx, dy);
      if (dist < 1) continue;

      const ux = dx / dist;
      const uy = dy / dist;
      const startPad = fromNode.r + 3.5;
      const endPad = toNode.r + 6.5;
      const usable = dist - startPad - endPad;
      const x1 = usable > 4 ? fromNode.x + ux * startPad : fromNode.x;
      const y1 = usable > 4 ? fromNode.y + uy * startPad : fromNode.y;
      const x2 = usable > 4 ? toNode.x - ux * endPad : toNode.x;
      const y2 = usable > 4 ? toNode.y - uy * endPad : toNode.y;

      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2;
      const nx = -uy;
      const ny = ux;

      const hasReverse = edgeSet.has(`${raw.to}->${raw.from}`);
      const baseBow = Math.min(26, Math.max(10, dist * (hasReverse ? 0.19 : 0.15)));

      let dirSign = 1;
      if (!hasReverse && !fromNode.isCoordinator && !toNode.isCoordinator) {
        // Worker 之间的边尽量向外拱起，避开中心 coordinator 节点
        const dPlus = Math.hypot(mx + nx * baseBow - cx, my + ny * baseBow - cy);
        const dMinus = Math.hypot(mx - nx * baseBow - cx, my - ny * baseBow - cy);
        dirSign = dPlus >= dMinus ? 1 : -1;
      }

      const qx = round1(Math.max(12, Math.min(w - 12, mx + nx * baseBow * dirSign)));
      const qy = round1(Math.max(10, Math.min(h - 10, my + ny * baseBow * dirSign)));
      const sx = round1(x1);
      const sy = round1(y1);
      const ex = round1(x2);
      const ey = round1(y2);

      const labelX = round1(0.25 * sx + 0.5 * qx + 0.25 * ex);
      const labelY = round1(0.25 * sy + 0.5 * qy + 0.25 * ey);

      let kind = "collab";
      if (
        fromNode.role === "monitor"
        || toNode.role === "monitor"
        || fromNode.role === "narrator"
        || toNode.role === "narrator"
      ) {
        kind = "monitor";
      } else if (fromNode.isCoordinator) {
        kind = "dispatch";
      }

      edges.push({
        from: raw.from,
        to: raw.to,
        count: Number(raw.count) || 1,
        lastSeq: Number(raw.lastSeq) || 0,
        pathD: `M ${sx} ${sy} Q ${qx} ${qy} ${ex} ${ey}`,
        labelX,
        labelY,
        kind,
      });
    }

    return { nodes, edges };
  }

  /**
   * 构造面向 coordinator PTY 的精炼中文引导指令
   */
  function buildSteeringPrompt(action, ctx = {}) {
    const kind = String(action || "").trim().toLowerCase();
    const member = String(ctx.member || "").trim().replace(/^@+/, "");
    const model = String(ctx.model || "").trim();
    const text = String(ctx.text || "").trim();

    if (kind === "status") {
      return "请调用 swarm{action:\"status\"} 并结合最新消息板，简要汇报所有蜂群成员当前进度、阻塞项与下一步计划。";
    }
    if (kind === "switch-model") {
      const targetName = member || "<member>";
      if (model) {
        return `请执行 swarm{action:"model", name:"${targetName}", model:"${model}"} 切换 ${targetName} 的模型并恢复其未完成任务，完成后在消息板同步状态。`;
      }
      return `请先执行 swarm{action:"models"} 查看可用模型，再调用 swarm{action:"model", name:"${targetName}", model:"<备选模型>"} 为 ${targetName} 切换模型并恢复执行。`;
    }
    if (kind === "kill") {
      const targetName = member || "<member>";
      return `请执行 swarm{action:"kill", name:"${targetName}"} 移除成员 ${targetName}（若使用独立工作区请先确认结果已合入），完成后在消息板同步状态。`;
    }
    if (kind === "nudge") {
      if (member) {
        return `请催办 @${member}：检查当前停滞或阻塞原因，必要时在消息板点名唤醒、调整分工或切换模型继续推进。`;
      }
      return "请排查当前处于停滞、告警或长期等待状态的蜂群成员，协助解阻、重新分配任务或唤醒继续推进。";
    }
    if (kind === "unblock") {
      if (member) {
        return `请检查 @${member} 当前停滞或阻塞原因，必要时在消息板直接点名解阻、调整分工或调用 swarm{action:"model"} 切换模型使其继续推进。`;
      }
      return "请排查当前处于停滞、告警或长期等待状态的蜂群成员，协助解阻、重新分配任务或唤醒继续推进。";
    }
    if (kind === "cleanup-idle") {
      return "请调用 swarm{action:\"status\"} 检查已完工、长期空闲或仅剩驻留角色（如 @monitor）的成员，确认产出已合入后执行 swarm{action:\"kill\"} 清理空闲成员并在消息板同步。";
    }
    if (kind === "finish" || kind === "graceful" || kind === "stop" || kind === "stop-graceful") {
      return "请核对所有蜂群成员交付结果与验证状态，确认验收通过后清理已结束的 worker 与驻留角色，并汇总完整修改清单与验证结论优雅收尾。";
    }
    if (kind === "mention") {
      if (member && text) {
        const cleanBody = text.replace(new RegExp(`^@${member.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*`, "i"), "");
        return `@${member} ${cleanBody || "请同步最新进展。"}`;
      }
      if (member) {
        return `@${member} 请汇报当前进度与下一步计划。`;
      }
      return text || "请同步当前蜂群状态。";
    }
    return text || "请汇报当前蜂群状态。";
  }

  /**
   * 为可清理/残留蜂群生成简明自然的中文文案（不暴露内部技术术语）
   */
  function describeCleanableReason(item) {
    if (!item || typeof item !== "object") return "已完工可清理";
    const reason = String(item.cleanableReason || "").trim();
    if (reason === "finished_lingering_role" || reason === "finished" || item.lifecycle === "finished") {
      return "该蜂群已完工";
    }
    return "该蜂群已离线可清理";
  }

  /**
   * 统计负载中的可清理残留蜂群数量
   */
  function getCleanableCount(payload) {
    if (!payload || typeof payload !== "object") return 0;
    if (typeof payload.cleanableCount === "number" && Number.isFinite(payload.cleanableCount)) {
      return Math.max(0, Math.floor(payload.cleanableCount));
    }
    const list = Array.isArray(payload.list) ? payload.list : [];
    const ids = new Set();
    for (const item of list) {
      if (item && item.cleanable) {
        ids.add(item.id || item.swarmId || `idx-${ids.size}`);
      }
    }
    if (payload.snapshot && payload.snapshot.cleanable) {
      ids.add(payload.snapshot.id || payload.snapshot.swarmId || "__snapshot__");
    }
    return ids.size;
  }

  /**
   * 从 terminalSwarm:watch / terminalSwarm:update 负载提取统一状态摘要
   */
  function extractSwarmSummary(payload) {
    if (!payload || typeof payload !== "object") {
      return {
        hasActive: false,
        title: "",
        workingCount: 0,
        waitingCount: 0,
        totalMembers: 0,
        alertCount: 0,
        messageCount: 0,
        boundSwarmId: null,
        bindingSource: "none",
        lifecycle: "none",
        cleanable: false,
        cleanableCount: 0,
        boundTerminalId: null,
      };
    }

    const snapshot = payload.snapshot && typeof payload.snapshot === "object"
      ? payload.snapshot
      : (Array.isArray(payload.members) ? payload : null);
    const list = Array.isArray(payload.list) ? payload.list : [];
    const cleanableCount = getCleanableCount(payload);
    const boundSwarmId = payload.boundSwarmId || snapshot?.id || null;
    const bindingSource = typeof payload.bindingSource === "string" && payload.bindingSource
      ? payload.bindingSource
      : (snapshot ? "manual" : "none");

    const listEntry = boundSwarmId
      ? list.find((item) => item && (item.id === boundSwarmId || item.swarmId === boundSwarmId)) || null
      : null;

    if (!snapshot && !listEntry) {
      return {
        hasActive: false,
        title: "",
        workingCount: 0,
        waitingCount: 0,
        totalMembers: 0,
        alertCount: 0,
        messageCount: 0,
        boundSwarmId: null,
        bindingSource: "none",
        lifecycle: "none",
        cleanable: false,
        cleanableCount,
        boundTerminalId: null,
      };
    }

    if (snapshot) {
      const members = Array.isArray(snapshot.members) ? snapshot.members : [];
      const workingCount = members.filter((m) => m?.state === "working").length;
      const waitingCount = members.filter((m) => m?.state === "waiting").length;
      const totalMembers = members.length;
      const alertCount = Array.isArray(snapshot.alerts)
        ? snapshot.alerts.length
        : members.filter((m) => Boolean(m?.alert)).length;
      const messages = Array.isArray(snapshot.messages) ? snapshot.messages : [];
      const messageCount = messages.filter((m) => m && !m.control).length;
      const explicitLifecycle = typeof snapshot.lifecycle === "string" && snapshot.lifecycle
        ? snapshot.lifecycle
        : (typeof listEntry?.lifecycle === "string" ? listEntry.lifecycle : "");
      const hasActive = explicitLifecycle && explicitLifecycle !== "active"
        ? Boolean(snapshot.active)
        : Boolean(snapshot.active || workingCount > 0 || waitingCount > 0);
      const lifecycle = explicitLifecycle || (hasActive ? "active" : "finished");
      return {
        hasActive,
        title: String(snapshot.title || listEntry?.title || ""),
        workingCount,
        waitingCount,
        totalMembers,
        alertCount,
        messageCount,
        boundSwarmId,
        bindingSource,
        lifecycle,
        cleanable: Boolean(snapshot.cleanable || listEntry?.cleanable),
        cleanableCount,
        boundTerminalId: snapshot.boundTerminalId || listEntry?.boundTerminalId || null,
      };
    }

    const workingCount = Number(listEntry.workingCount) || 0;
    const waitingCount = Number(listEntry.waitingCount) || 0;
    const explicitLifecycle = typeof listEntry.lifecycle === "string" ? listEntry.lifecycle : "";
    const hasActive = explicitLifecycle && explicitLifecycle !== "active"
      ? Boolean(listEntry.active)
      : Boolean(listEntry.active || workingCount > 0 || waitingCount > 0);
    const lifecycle = explicitLifecycle || (hasActive ? "active" : "finished");
    return {
      hasActive,
      title: String(listEntry.title || ""),
      workingCount,
      waitingCount,
      totalMembers: Number(listEntry.memberCount) || 0,
      alertCount: Number(listEntry.alertCount) || 0,
      messageCount: Number(listEntry.messageCount) || 0,
      boundSwarmId,
      bindingSource,
      lifecycle,
      cleanable: Boolean(listEntry.cleanable),
      cleanableCount,
      boundTerminalId: listEntry.boundTerminalId || null,
    };
  }

  // --------------------------------------------------------------------------
  // 本地即时命令预览（与主进程 buildLaunchCommand 保持一致，无 IPC 时也可离线预览）
  // --------------------------------------------------------------------------

  function localQuoteArg(value) {
    const clean = String(value ?? "").replace(/\0/g, "");
    if (!clean) return "''";
    if (/^[A-Za-z0-9_./:@%+=,-]+$/.test(clean)) return clean;
    return `'${clean.replace(/'/g, "'\\''")}'`;
  }

  function buildLocalLaunchPreview({ prompt = "", model = "", effort = "", permissionMode = "", presetHints = [] } = {}) {
    const args = [];
    const cleanModel = String(model || "").trim();
    if (cleanModel) args.push("--model", cleanModel);
    const cleanEffort = String(effort || "").trim().toLowerCase();
    if (cleanEffort && cleanEffort !== "default") args.push("--effort", cleanEffort);
    const cleanPerm = String(permissionMode || "").trim().toLowerCase();
    if (cleanPerm && cleanPerm !== "default") {
      if (cleanPerm === "skip-permissions") args.push("--dangerously-skip-permissions");
      else args.push("--mode", cleanPerm);
    }
    const cleanPrompt = String(prompt || "").replace(/[\r\n]+/g, " ").replace(/\s+/g, " ").trim();
    const hints = Array.isArray(presetHints) ? presetHints.map((h) => String(h || "").trim()).filter(Boolean) : [];
    const hintText = hints.join("; ");
    let body = cleanPrompt;
    if (hintText) body = body ? `${body} (${hintText})` : hintText;
    const slashCommand = !body ? "/swarm" : (/^\/swarm(?:\s|$)/i.test(body) ? body : `/swarm ${body}`);
    args.push("-i", slashCommand);
    const command = ["agy", ...args.map(localQuoteArg)].join(" ");
    return { command, slashCommand, args };
  }

  // --------------------------------------------------------------------------
  // 原生安全 DOM / SVG 构造工具
  // --------------------------------------------------------------------------

  function pickFallbackModel(currentModel, models) {
    const list = Array.isArray(models) && models.length ? models : FALLBACK_MODELS;
    const cur = String(currentModel || "").toLowerCase();
    const isGemini = cur.includes("gemini");
    const isClaude = cur.includes("claude");
    if (isGemini) {
      const cross = list.find((m) => String(m.id || "").toLowerCase().includes("claude"));
      if (cross) return cross.id;
    }
    if (isClaude) {
      const cross = list.find((m) => String(m.id || "").toLowerCase().includes("gemini"));
      if (cross) return cross.id;
    }
    const diff = list.find((m) => String(m.id || "").toLowerCase() !== cur);
    return diff ? diff.id : (list[0]?.id || "claude-sonnet-5-5-high");
  }

  const api = { FALLBACK_MODELS, EFFORT_OPTIONS, PERMISSION_OPTIONS, TEAM_HINTS, PRESETS, round1, compactLabel, formatDurationShort, shortTime, shortModelName, computeTopologyLayout, buildSteeringPrompt, describeCleanableReason, getCleanableCount, extractSwarmSummary, buildLocalLaunchPreview, pickFallbackModel };
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.TerminalSwarmModel = api;
})(typeof window !== "undefined" ? window : globalThis);
