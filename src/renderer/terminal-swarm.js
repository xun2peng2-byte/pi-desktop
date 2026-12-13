"use strict";

// ============================================================================
// Antigravity 蜂群可视化工作台（TerminalSwarm）
// - 严格 CSP：零内联脚本、零 innerHTML、所有 DOM 与 SVG 均通过原生 API 安全构建
// - 复用终端工作区 --tw-* 变量体系，自适应 5 套终端主题与窄/宽抽屉断点
// - UMD 导出：浏览器挂 window.TerminalSwarm，Node 单测可直接 require
// ============================================================================

(function (root, factory) {
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  if (root) root.TerminalSwarm = api;
})(typeof window !== "undefined" ? window : globalThis, () => {
  const SVG_NS = "http://www.w3.org/2000/svg";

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
    if (kind === "unblock") {
      if (member) {
        return `请检查 @${member} 当前停滞或阻塞原因，必要时在消息板直接点名解阻、调整分工或调用 swarm{action:"model"} 切换模型使其继续推进。`;
      }
      return "请排查当前处于停滞、告警或长期等待状态的蜂群成员，协助解阻、重新分配任务或唤醒继续推进。";
    }
    if (kind === "finish") {
      return "请核对所有蜂群成员交付结果与验证状态，确认验收通过后清理已结束的 worker，并汇总完整修改清单与验证结论收尾。";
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
   * 按搜索词、成员、标签与频道过滤消息板条目
   */
  function filterBoardMessages(messages, filters = {}) {
    const list = Array.isArray(messages) ? messages : [];
    const rawQuery = typeof filters?.query === "string" ? filters.query.trim() : "";
    const query = rawQuery.toLowerCase();
    const rawMember = typeof filters?.member === "string" ? filters.member.trim() : "";
    const member = rawMember && rawMember !== "all" ? rawMember.replace(/^@+/, "").toLowerCase() : "";
    const rawTag = typeof filters?.tag === "string" ? filters.tag.trim() : "";
    const tag = rawTag && rawTag !== "all" ? rawTag.replace(/^\[|\]$/g, "").toLowerCase() : "";
    const rawChannel = typeof filters?.channel === "string" ? filters.channel.trim() : "";
    const channel = rawChannel && rawChannel !== "all" ? rawChannel.toLowerCase() : "";
    const includeControl = Boolean(filters?.includeControl);

    return list.filter((msg) => {
      if (!msg || typeof msg !== "object") return false;
      if (!includeControl && msg.control) return false;

      if (channel) {
        const msgChannel = String(msg.channel || "main").toLowerCase();
        if (msgChannel !== channel) return false;
      }

      if (member) {
        const sender = String(msg.agent || "").toLowerCase();
        const mentions = Array.isArray(msg.mentions) ? msg.mentions.map((m) => String(m).toLowerCase()) : [];
        if (sender !== member && !mentions.includes(member)) return false;
      }

      if (tag) {
        const tags = Array.isArray(msg.tags) ? msg.tags.map((t) => String(t).toLowerCase()) : [];
        const textHasTag = String(msg.text || "").toLowerCase().includes(`[${tag}]`);
        if (!tags.includes(tag) && !textHasTag) return false;
      }

      if (query) {
        const seqMatch = /^#(\d+)$/.exec(query);
        if (seqMatch) {
          const targetSeq = Number(seqMatch[1]);
          if (Number(msg.seq) === targetSeq) return true;
        }
        const haystack = [
          `#${msg.seq ?? ""}`,
          String(msg.agent || ""),
          String(msg.text || ""),
          Array.isArray(msg.mentions) ? msg.mentions.map((m) => `@${m}`).join(" ") : "",
          Array.isArray(msg.tags) ? msg.tags.map((t) => `[${t}]`).join(" ") : "",
        ].join(" ").toLowerCase();
        if (!haystack.includes(query)) return false;
      }

      return true;
    });
  }

  /**
   * 将 antigravity usage（groups[].buckets[] 或扁平结构）规范化为顶部配额条摘要
   */
  function formatQuotaSummary(usage) {
    if (!usage || typeof usage !== "object") return null;

    const extractRemainingPercent = (obj) => {
      if (!obj || typeof obj !== "object") return null;
      if (typeof obj.remainingPercent === "number" && Number.isFinite(obj.remainingPercent)) {
        return obj.remainingPercent;
      }
      if (typeof obj.remaining_percent === "number" && Number.isFinite(obj.remaining_percent)) {
        return obj.remaining_percent;
      }
      if (typeof obj.remainingFraction === "number" && Number.isFinite(obj.remainingFraction)) {
        return obj.remainingFraction * 100;
      }
      if (typeof obj.remaining_fraction === "number" && Number.isFinite(obj.remaining_fraction)) {
        return obj.remaining_fraction * 100;
      }
      if (typeof obj.usedPercent === "number" && Number.isFinite(obj.usedPercent)) {
        return 100 - obj.usedPercent;
      }
      if (typeof obj.used_percent === "number" && Number.isFinite(obj.used_percent)) {
        return 100 - obj.used_percent;
      }
      if (typeof obj.percent === "number" && Number.isFinite(obj.percent)) {
        return obj.percent;
      }
      return null;
    };

    const candidates = [];
    const groupNotes = [];
    let anyLimitReached = Boolean(usage.limitReached);

    if (Array.isArray(usage.groups) && usage.groups.length) {
      for (const group of usage.groups) {
        if (!group || typeof group !== "object") continue;
        if (group.limitReached) anyLimitReached = true;
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        let groupMin = null;
        for (const bucket of buckets) {
          if (bucket?.limitReached) anyLimitReached = true;
          const pct = extractRemainingPercent(bucket);
          if (pct == null) continue;
          const clamped = Math.max(0, Math.min(100, pct));
          candidates.push(clamped);
          if (groupMin == null || clamped < groupMin) groupMin = clamped;
        }
        if (groupMin == null) {
          const directGroupPct = extractRemainingPercent(group);
          if (directGroupPct != null) {
            groupMin = Math.max(0, Math.min(100, directGroupPct));
            candidates.push(groupMin);
          }
        }
        if (groupMin != null && group.name) {
          groupNotes.push(`${group.name}: ${Math.round(groupMin)}%`);
        }
      }
    }

    if (!candidates.length) {
      const flatPct = extractRemainingPercent(usage);
      if (flatPct == null) return null;
      candidates.push(Math.max(0, Math.min(100, flatPct)));
    }

    const percent = Math.round(Math.min(...candidates));
    let tone = "ok";
    if (anyLimitReached || percent <= 15) tone = "danger";
    else if (percent <= 35) tone = "warn";

    const detail = groupNotes.length
      ? groupNotes.join(" · ")
      : (typeof usage.description === "string" && usage.description.trim()
        ? usage.description.trim()
        : `剩余配额 ${percent}%`);

    return {
      label: `配额 ${percent}%`,
      percent,
      tone,
      detail,
    };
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
      };
    }

    const snapshot = payload.snapshot && typeof payload.snapshot === "object"
      ? payload.snapshot
      : (Array.isArray(payload.members) ? payload : null);
    const list = Array.isArray(payload.list) ? payload.list : [];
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
      const hasActive = Boolean(snapshot.active || workingCount > 0 || waitingCount > 0);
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
      };
    }

    const workingCount = Number(listEntry.workingCount) || 0;
    const waitingCount = Number(listEntry.waitingCount) || 0;
    return {
      hasActive: Boolean(listEntry.active || workingCount > 0 || waitingCount > 0),
      title: String(listEntry.title || ""),
      workingCount,
      waitingCount,
      totalMembers: Number(listEntry.memberCount) || 0,
      alertCount: Number(listEntry.alertCount) || 0,
      messageCount: Number(listEntry.messageCount) || 0,
      boundSwarmId,
      bindingSource,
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

  function el(doc, tag, attrs = null, children = null) {
    const node = doc.createElement(tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        if (val == null || val === false) continue;
        if (key === "className") node.className = String(val);
        else if (key === "textContent") node.textContent = String(val);
        else if (key === "dataset" && typeof val === "object") {
          for (const [dk, dv] of Object.entries(val)) {
            if (dv != null) node.dataset[dk] = String(dv);
          }
        } else if (key === "value") node.value = String(val);
        else if (key === "disabled") node.disabled = Boolean(val);
        else if (key === "type" || key === "placeholder" || key === "title" || key === "rows") {
          node[key] = val;
        } else {
          node.setAttribute(key, String(val));
        }
      }
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child == null || child === false) continue;
        if (typeof child === "string") node.appendChild(doc.createTextNode(child));
        else node.appendChild(child);
      }
    } else if (typeof children === "string") {
      node.textContent = children;
    } else if (children) {
      node.appendChild(children);
    }
    return node;
  }

  function svgEl(doc, tag, attrs = null, children = null) {
    const node = doc.createElementNS(SVG_NS, tag);
    if (attrs) {
      for (const [key, val] of Object.entries(attrs)) {
        if (val == null) continue;
        if (key === "textContent") node.textContent = String(val);
        else node.setAttribute(key, String(val));
      }
    }
    if (Array.isArray(children)) {
      for (const child of children) {
        if (child) node.appendChild(child);
      }
    }
    return node;
  }

  function createIconSvg(doc, kind) {
    const svg = svgEl(doc, "svg", { viewBox: "0 0 16 16", "aria-hidden": "true" });
    if (kind === "parallel") {
      svg.appendChild(svgEl(doc, "circle", { cx: "4", cy: "4", r: "2" }));
      svg.appendChild(svgEl(doc, "circle", { cx: "12", cy: "4", r: "2" }));
      svg.appendChild(svgEl(doc, "circle", { cx: "8", cy: "12", r: "2" }));
      svg.appendChild(svgEl(doc, "path", { d: "M5.5 5.3L7 10.2M10.5 5.3L9 10.2" }));
    } else if (kind === "audit") {
      svg.appendChild(svgEl(doc, "path", { d: "M8 2.2l5 2v3.7c0 3-2.1 5.1-5 6-2.9-.9-5-3-5-6V4.2l5-2z" }));
      svg.appendChild(svgEl(doc, "path", { d: "M6 8.2l1.4 1.4 2.8-3" }));
    } else if (kind === "bug") {
      svg.appendChild(svgEl(doc, "circle", { cx: "8", cy: "8.8", r: "3.2" }));
      svg.appendChild(svgEl(doc, "path", { d: "M8 5.6V3.2M5 7L3 5.8M11 7l2-1.2M4.8 10H2.6M11.2 10h2.2M5.6 12.2L4 13.8M10.4 12.2l1.6 1.6" }));
    } else if (kind === "refactor") {
      svg.appendChild(svgEl(doc, "path", { d: "M12.5 7.5A4.5 4.5 0 004 5.5M3.5 8.5A4.5 4.5 0 0012 10.5" }));
      svg.appendChild(svgEl(doc, "path", { d: "M12.5 3.8v3.7H8.8M3.5 12.2V8.5h3.7" }));
    } else if (kind === "check") {
      svg.appendChild(svgEl(doc, "path", { d: "M3.5 8.2l3 3 6-6.2" }));
    } else if (kind === "search") {
      svg.appendChild(svgEl(doc, "circle", { cx: "7", cy: "7", r: "4.2" }));
      svg.appendChild(svgEl(doc, "path", { d: "M10.2 10.2L13.5 13.5" }));
    } else if (kind === "caret") {
      svg.appendChild(svgEl(doc, "path", { d: "M4 6l4 4 4-4" }));
    } else if (kind === "image") {
      svg.appendChild(svgEl(doc, "rect", { x: "2.2", y: "3", width: "11.6", height: "10", rx: "1.6" }));
      svg.appendChild(svgEl(doc, "circle", { cx: "5.7", cy: "6.4", r: "1.1" }));
      svg.appendChild(svgEl(doc, "path", { d: "M3.2 11.4l3-2.9 2.2 2 2-2.2 2.4 3.1" }));
    }
    return svg;
  }

  function clearNode(node) {
    if (!node) return;
    while (node.firstChild) node.removeChild(node.firstChild);
  }

  function sortMembersForRoster(members) {
    const rank = (m) => {
      if (m?.state === "working") return 0;
      if (m?.alert) return 1;
      if (m?.state === "waiting") return 2;
      if (m?.state === "stopped") return 3;
      return 4; // killed
    };
    return [...(Array.isArray(members) ? members : [])].sort((a, b) => {
      const diff = rank(a) - rank(b);
      if (diff !== 0) return diff;
      const coordDiff = (a?.role === "coordinator" ? 0 : 1) - (b?.role === "coordinator" ? 0 : 1);
      if (coordDiff !== 0) return coordDiff;
      return String(a?.name || "").localeCompare(String(b?.name || ""));
    });
  }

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

  function appendFormattedMessageBody(doc, container, rawText, { onRefClick, onMentionClick } = {}) {
    const text = String(rawText || "");
    const tokenRe = /(`[^`\n]+`|@[A-Za-z0-9_-]+|(?<![A-Za-z0-9_@#])#\d+\b)/g;
    let cursor = 0;
    let match;
    while ((match = tokenRe.exec(text)) !== null) {
      if (match.index > cursor) {
        container.appendChild(doc.createTextNode(text.slice(cursor, match.index)));
      }
      const token = match[0];
      if (token.startsWith("`") && token.endsWith("`")) {
        container.appendChild(el(doc, "code", { className: "sw-inline-code", textContent: token.slice(1, -1) }));
      } else if (token.startsWith("@")) {
        const mentionName = token.slice(1);
        const span = el(doc, "span", { className: "sw-inline-mention", textContent: token });
        if (typeof onMentionClick === "function") {
          span.addEventListener("click", (ev) => {
            ev.stopPropagation();
            onMentionClick(mentionName);
          });
        }
        container.appendChild(span);
      } else if (token.startsWith("#")) {
        const seqNum = Number(token.slice(1));
        const btn = el(doc, "button", {
          type: "button",
          className: "sw-inline-ref",
          textContent: token,
          title: `跳转到 ${token}`,
        });
        if (typeof onRefClick === "function" && Number.isFinite(seqNum)) {
          btn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            onRefClick(seqNum);
          });
        }
        container.appendChild(btn);
      } else {
        container.appendChild(doc.createTextNode(token));
      }
      cursor = match.index + token.length;
    }
    if (cursor < text.length) {
      container.appendChild(doc.createTextNode(text.slice(cursor)));
    }
  }

  // --------------------------------------------------------------------------
  // 控制器工厂：createController(hooks)
  // --------------------------------------------------------------------------

  function createController(hooks = {}) {
    const doc = hooks.document || (typeof document !== "undefined" ? document : null);
    if (!doc) {
      throw new Error("TerminalSwarm.createController requires a DOM document");
    }

    const getApi = () => {
      if (typeof hooks.getApi === "function") return hooks.getApi();
      if (hooks.api) return hooks.api;
      return typeof window !== "undefined" ? window.piDesktop : null;
    };
    const notifyToast = (msg, kind = "info") => {
      if (typeof hooks.toast === "function") hooks.toast(msg, kind);
    };
    const onSummaryChange = typeof hooks.onSummaryChange === "function" ? hooks.onSummaryChange : () => {};

    const state = {
      mountedEl: null,
      visible: false,
      disposed: false,
      activeTab: "launcher", // 'overview' | 'board' | 'launcher'
      userPickedTab: false,
      context: { terminalId: "", cwd: "", isAgyRunning: false },
      manualSwarmId: "",
      watchPayload: {
        list: [],
        boundSwarmId: null,
        bindingSource: "none",
        snapshot: null,
      },
      summary: extractSwarmSummary(null),
      env: {
        loaded: false,
        agyAvailable: true,
        agyPath: null,
        version: null,
        connected: false,
        models: FALLBACK_MODELS.map((m) => ({ ...m })),
        defaultModel: FALLBACK_MODELS[0].id,
        effortLevels: ["low", "medium", "high", "xhigh", "max"],
        permissionModes: ["default", "auto", "accept-edits", "plan", "skip-permissions"],
        usage: null,
      },
      selectedMember: "",
      boardFilter: {
        query: "",
        member: "all",
        tag: "all",
        channel: "all",
      },
      autoFollow: true,
      expandedSeqs: new Set(),
      highlightedSeq: 0,
      lastSeenSeqBySwarm: new Map(),
      lastHeadSeq: 0,
      launcher: {
        presetId: PRESETS[0].id,
        prompt: PRESETS[0].promptTemplate,
        model: FALLBACK_MODELS[0].id,
        effort: "high",
        permissionMode: "auto",
        hints: new Set(PRESETS[0].defaultHints),
        commandPreview: "",
        slashCommand: "",
        previewSeq: 0,
      },
      modelSwitcherOpen: false,
      modelSwitchMember: "",
      modelSwitchModel: "",
      transcript: {
        open: false,
        memberName: "",
        conversationId: "",
        loading: false,
        error: "",
        entries: [],
        totalLines: 0,
        truncated: false,
      },
      unsubscribeUpdate: null,
      resizeObserver: null,
      previewTimer: null,
      highlightTimer: null,
    };

    // ------------------------------------------------------------------------
    // 构建持久化根 DOM 骨架（避免刷新时打断输入焦点）
    // ------------------------------------------------------------------------

    const rootEl = el(doc, "div", { className: "sw-root" });

    // 1. Header
    const swarmSelectEl = el(doc, "select", { className: "sw-select", "aria-label": "切换蜂群会话" });
    const selectWrapEl = el(doc, "div", { className: "sw-select-wrap" }, [
      swarmSelectEl,
      el(doc, "span", { className: "sw-select-caret" }, [createIconSvg(doc, "caret")]),
    ]);
    const statusDotEl = el(doc, "span", { className: "sw-status-pill-dot" });
    const statusTextEl = el(doc, "span", { textContent: "待命" });
    const statusPillEl = el(doc, "span", { className: "sw-status-pill" }, [statusDotEl, statusTextEl]);

    const quotaFillEl = el(doc, "div", { className: "sw-quota-fill" });
    const quotaPctEl = el(doc, "span", { className: "sw-quota-pct", textContent: "--" });
    const quotaBtnEl = el(doc, "button", {
      type: "button",
      className: "sw-quota-btn",
      title: "点击刷新 Antigravity 配额状态",
    }, [
      el(doc, "span", { className: "sw-quota-label", textContent: "配额" }),
      el(doc, "span", { className: "sw-quota-track" }, [quotaFillEl]),
      quotaPctEl,
    ]);

    const newBtnEl = el(doc, "button", { type: "button", className: "sw-btn-xs", textContent: "+ 新建" });
    const tuiBtnEl = el(doc, "button", {
      type: "button",
      className: "sw-btn-xs is-accent",
      textContent: "TUI 看板 (Alt+S)",
      title: "向当前终端发送 Alt+S 打开原生 TUI Swarm Board",
    });

    const headerEl = el(doc, "div", { className: "sw-header" }, [
      el(doc, "div", { className: "sw-header-row" }, [selectWrapEl, statusPillEl]),
      el(doc, "div", { className: "sw-header-meta" }, [
        quotaBtnEl,
        el(doc, "div", { className: "sw-header-actions" }, [newBtnEl, tuiBtnEl]),
      ]),
    ]);

    // 2. Subtabs
    const tabOverviewBtn = el(doc, "button", {
      type: "button",
      className: "sw-subtab",
      dataset: { tab: "overview" },
      textContent: "总览拓扑",
    });
    const boardCountBadge = el(doc, "span", { className: "sw-subtab-count", textContent: "0" });
    const tabBoardBtn = el(doc, "button", {
      type: "button",
      className: "sw-subtab",
      dataset: { tab: "board" },
    }, ["消息板", boardCountBadge]);
    const tabLauncherBtn = el(doc, "button", {
      type: "button",
      className: "sw-subtab",
      dataset: { tab: "launcher" },
      textContent: "启动器",
    });
    const bindingTagEl = el(doc, "span", { className: "sw-binding-tag", textContent: "未绑定" });

    const subtabsEl = el(doc, "div", { className: "sw-subtabs" }, [
      tabOverviewBtn,
      tabBoardBtn,
      tabLauncherBtn,
      el(doc, "span", { className: "sw-subtab-spacer" }),
      bindingTagEl,
    ]);

    // 3. Body panels
    // 3a. Overview Panel
    const overviewAlertsEl = el(doc, "div", { className: "sw-alert-stack hidden" });
    const overviewPlanEl = el(doc, "div");
    const overviewTopoEl = el(doc, "div");
    const overviewRosterEl = el(doc, "div");
    const overviewEmptyEl = el(doc, "div", { className: "sw-empty hidden" });
    const overviewPanelEl = el(doc, "div", { className: "sw-panel sw-panel-overview" }, [
      overviewAlertsEl,
      overviewEmptyEl,
      overviewPlanEl,
      overviewTopoEl,
      overviewRosterEl,
    ]);

    // 3b. Board Panel
    const boardAlertsEl = el(doc, "div", { className: "sw-alert-stack hidden" });
    const boardSearchInput = el(doc, "input", {
      type: "search",
      className: "sw-search-input",
      placeholder: "搜索消息内容、成员名或 #seq...",
      "aria-label": "搜索蜂群消息板",
    });
    const boardFollowBtn = el(doc, "button", {
      type: "button",
      className: "sw-follow-btn is-active",
      textContent: "自动跟随",
      title: "有新消息时自动滚动到最新位置",
    });
    const boardFilterBarEl = el(doc, "div", { className: "sw-filter-bar" });
    const boardFeedEl = el(doc, "div", { className: "sw-feed" });
    const boardPanelEl = el(doc, "div", { className: "sw-panel sw-panel-board hidden" }, [
      boardAlertsEl,
      el(doc, "div", { className: "sw-board-controls" }, [
        el(doc, "div", { className: "sw-search-row" }, [
          el(doc, "div", { className: "sw-search-box" }, [
            el(doc, "span", { className: "sw-search-icon" }, [createIconSvg(doc, "search")]),
            boardSearchInput,
          ]),
          boardFollowBtn,
        ]),
        boardFilterBarEl,
      ]),
      boardFeedEl,
    ]);

    // 3c. Launcher Panel
    const launcherEnvWarnEl = el(doc, "div", { className: "sw-env-warn hidden" });
    const launcherPresetsEl = el(doc, "div", { className: "sw-preset-grid" });
    const launcherCwdEl = el(doc, "span", { className: "sw-field-cwd", textContent: "" });
    const launcherPromptEl = el(doc, "textarea", {
      className: "sw-textarea",
      rows: 3,
      placeholder: "输入蜂群任务目标（Cmd/Ctrl+Enter 直接新标签启动）...",
      value: state.launcher.prompt,
    });
    const launcherModelSelect = el(doc, "select", { className: "sw-config-select", "aria-label": "选择模型" });
    const launcherEffortSelect = el(doc, "select", { className: "sw-config-select", "aria-label": "选择推理深度" });
    const launcherPermSelect = el(doc, "select", { className: "sw-config-select", "aria-label": "选择权限模式" });
    const launcherHintsEl = el(doc, "div", { className: "sw-hints-wrap" });
    const launcherCopyBtn = el(doc, "button", { type: "button", className: "sw-copy-link", textContent: "复制命令" });
    const launcherPreviewEl = el(doc, "div", { className: "sw-cmd-preview", textContent: "" });

    for (const opt of EFFORT_OPTIONS) {
      launcherEffortSelect.appendChild(el(doc, "option", { value: opt.id, textContent: opt.label }));
    }
    launcherEffortSelect.value = state.launcher.effort;

    for (const opt of PERMISSION_OPTIONS) {
      launcherPermSelect.appendChild(el(doc, "option", { value: opt.id, textContent: opt.label }));
    }
    launcherPermSelect.value = state.launcher.permissionMode;

    const launcherPanelEl = el(doc, "div", { className: "sw-panel sw-panel-launcher hidden" }, [
      launcherEnvWarnEl,
      el(doc, "div", { className: "sw-field" }, [
        el(doc, "div", { className: "sw-field-head" }, [
          el(doc, "span", { className: "sw-field-label", textContent: "选择场景预设" }),
          el(doc, "span", { className: "sw-section-hint", textContent: "自动编排角色与工作区" }),
        ]),
        launcherPresetsEl,
      ]),
      el(doc, "div", { className: "sw-field" }, [
        el(doc, "div", { className: "sw-field-head" }, [
          el(doc, "span", { className: "sw-field-label", textContent: "蜂群任务目标" }),
          launcherCwdEl,
        ]),
        launcherPromptEl,
      ]),
      el(doc, "div", { className: "sw-config-grid" }, [
        el(doc, "div", { className: "sw-config-cell" }, [
          el(doc, "span", { className: "sw-config-kicker", textContent: "模型 MODEL" }),
          launcherModelSelect,
        ]),
        el(doc, "div", { className: "sw-config-cell" }, [
          el(doc, "span", { className: "sw-config-kicker", textContent: "深度 EFFORT" }),
          launcherEffortSelect,
        ]),
        el(doc, "div", { className: "sw-config-cell" }, [
          el(doc, "span", { className: "sw-config-kicker", textContent: "权限 MODE" }),
          launcherPermSelect,
        ]),
      ]),
      el(doc, "div", { className: "sw-field" }, [
        el(doc, "span", { className: "sw-field-label", textContent: "团队编排提示 (Team Hints)" }),
        launcherHintsEl,
      ]),
      el(doc, "div", { className: "sw-field" }, [
        el(doc, "div", { className: "sw-field-head" }, [
          el(doc, "span", { className: "sw-field-label", textContent: "命令预览" }),
          launcherCopyBtn,
        ]),
        launcherPreviewEl,
      ]),
    ]);

    const bodyEl = el(doc, "div", { className: "sw-body" }, [
      overviewPanelEl,
      boardPanelEl,
      launcherPanelEl,
    ]);

    // 4a. Sticky Steering Footer (for Overview & Board)
    const steerStatusBtn = el(doc, "button", { type: "button", className: "sw-steer-chip", textContent: "查状态", dataset: { steer: "status" } });
    const steerModelBtn = el(doc, "button", { type: "button", className: "sw-steer-chip", textContent: "切模型", dataset: { steer: "switch-model" } });
    const steerUnblockBtn = el(doc, "button", { type: "button", className: "sw-steer-chip", textContent: "催促解阻", dataset: { steer: "unblock" } });
    const steerFinishBtn = el(doc, "button", { type: "button", className: "sw-steer-chip", textContent: "汇总收尾", dataset: { steer: "finish" } });

    const switchMemberSelect = el(doc, "select", { "aria-label": "选择目标成员" });
    const switchModelSelect = el(doc, "select", { "aria-label": "选择切换后的模型" });
    const switchApplyBtn = el(doc, "button", { type: "button", className: "sw-btn-xs is-accent", textContent: "发送切换" });
    const switchCancelBtn = el(doc, "button", { type: "button", className: "sw-btn-xs", textContent: "取消" });
    const modelSwitcherEl = el(doc, "div", { className: "sw-model-switcher hidden" }, [
      switchMemberSelect,
      switchModelSelect,
      switchApplyBtn,
      switchCancelBtn,
    ]);

    const steerInputEl = el(doc, "input", {
      type: "text",
      className: "sw-steer-input",
      placeholder: "向 coordinator 发送引导指令 (Enter 注入 PTY)...",
      "aria-label": "向 coordinator 发送引导指令",
    });
    const steerSendBtn = el(doc, "button", { type: "button", className: "sw-btn-primary", textContent: "发送" });

    const steeringFooterEl = el(doc, "div", { className: "sw-footer sw-footer-steering" }, [
      el(doc, "div", { className: "sw-steering-chips" }, [
        steerStatusBtn,
        steerModelBtn,
        steerUnblockBtn,
        steerFinishBtn,
      ]),
      modelSwitcherEl,
      el(doc, "div", { className: "sw-steer-form" }, [steerInputEl, steerSendBtn]),
    ]);

    // 4b. Sticky Launcher Footer
    const launchNewTabBtn = el(doc, "button", {
      type: "button",
      className: "sw-btn-primary",
      textContent: "新标签页启动蜂群",
    });
    const launchActivePaneBtn = el(doc, "button", {
      type: "button",
      className: "sw-btn-secondary",
      textContent: "注入当前终端",
    });
    const launcherFooterEl = el(doc, "div", { className: "sw-footer sw-footer-launcher hidden" }, [
      el(doc, "div", { className: "sw-launcher-ctas" }, [launchNewTabBtn, launchActivePaneBtn]),
    ]);

    // 5. Inline Worker Transcript Overlay
    const transcriptBackBtn = el(doc, "button", { type: "button", className: "sw-btn-xs", textContent: "返回" });
    const transcriptTitleEl = el(doc, "div", { className: "sw-transcript-title", textContent: "" });
    const transcriptMetaEl = el(doc, "div", { className: "sw-transcript-meta", textContent: "" });
    const transcriptRefreshBtn = el(doc, "button", { type: "button", className: "sw-btn-xs", textContent: "刷新" });
    const transcriptOpenTabBtn = el(doc, "button", { type: "button", className: "sw-btn-xs is-accent", textContent: "新标签" });
    const transcriptBodyEl = el(doc, "div", { className: "sw-transcript-body" });
    const transcriptOverlayEl = el(doc, "div", { className: "sw-transcript-overlay hidden" }, [
      el(doc, "div", { className: "sw-transcript-head" }, [
        transcriptBackBtn,
        el(doc, "div", { className: "sw-transcript-title-wrap" }, [transcriptTitleEl, transcriptMetaEl]),
        transcriptRefreshBtn,
        transcriptOpenTabBtn,
      ]),
      transcriptBodyEl,
    ]);

    rootEl.appendChild(headerEl);
    rootEl.appendChild(subtabsEl);
    rootEl.appendChild(bodyEl);
    rootEl.appendChild(steeringFooterEl);
    rootEl.appendChild(launcherFooterEl);
    rootEl.appendChild(transcriptOverlayEl);

    // ------------------------------------------------------------------------
    // 内部动作与交互逻辑
    // ------------------------------------------------------------------------

    function currentSnapshot() {
      return state.watchPayload?.snapshot || null;
    }

    function sendPromptToPty(promptText, { toastLabel = "" } = {}) {
      const text = String(promptText || "").trim();
      if (!text) return false;
      if (typeof hooks.sendToActivePane !== "function") {
        notifyToast("当前未连接终端窗格，无法发送指令", "warn");
        return false;
      }
      const res = hooks.sendToActivePane(text, { submit: true, source: "terminal-swarm" });
      if (res === false) {
        notifyToast("当前没有可写入的活跃终端窗格", "warn");
        return false;
      }
      if (toastLabel) notifyToast(toastLabel, "success");
      return true;
    }

    function getSelectedPresetHintsText() {
      const texts = [];
      for (const hint of TEAM_HINTS) {
        if (state.launcher.hints.has(hint.id)) texts.push(hint.promptText);
      }
      return texts;
    }

    function updateLauncherCommandPreview(syncBackend = true) {
      const opts = {
        prompt: state.launcher.prompt,
        model: state.launcher.model,
        effort: state.launcher.effort === "default" ? "" : state.launcher.effort,
        permissionMode: state.launcher.permissionMode,
        presetHints: getSelectedPresetHintsText(),
      };
      const local = buildLocalLaunchPreview(opts);
      state.launcher.commandPreview = local.command;
      state.launcher.slashCommand = local.slashCommand;
      launcherPreviewEl.textContent = local.command;

      if (!syncBackend) return;
      const api = getApi();
      if (!api || typeof api.terminalSwarmBuildLaunchCommand !== "function") return;
      const reqSeq = ++state.launcher.previewSeq;
      Promise.resolve(api.terminalSwarmBuildLaunchCommand(opts))
        .then((res) => {
          if (state.disposed || reqSeq !== state.launcher.previewSeq) return;
          if (res && res.ok && res.command) {
            state.launcher.commandPreview = res.command;
            state.launcher.slashCommand = res.slashCommand || local.slashCommand;
            launcherPreviewEl.textContent = res.command;
          }
        })
        .catch(() => {
          // 离线或校验未就绪时保留本地预览
        });
    }

    async function resolveLaunchCommand() {
      const opts = {
        prompt: state.launcher.prompt,
        model: state.launcher.model,
        effort: state.launcher.effort === "default" ? "" : state.launcher.effort,
        permissionMode: state.launcher.permissionMode,
        presetHints: getSelectedPresetHintsText(),
      };
      const local = buildLocalLaunchPreview(opts);
      const api = getApi();
      if (api && typeof api.terminalSwarmBuildLaunchCommand === "function") {
        try {
          const res = await api.terminalSwarmBuildLaunchCommand(opts);
          if (res && res.ok && res.command) {
            state.launcher.commandPreview = res.command;
            state.launcher.slashCommand = res.slashCommand || local.slashCommand;
            return { command: res.command, slashCommand: state.launcher.slashCommand };
          }
        } catch {
          // 回退到本地命令构建
        }
      }
      return { command: local.command, slashCommand: local.slashCommand };
    }

    async function launchSwarm(targetMode) {
      if (!String(state.launcher.prompt || "").trim()) {
        notifyToast("请先输入蜂群任务目标", "warn");
        if (typeof launcherPromptEl.focus === "function") launcherPromptEl.focus();
        return;
      }
      const { command, slashCommand } = await resolveLaunchCommand();
      if (targetMode === "new-tab") {
        if (typeof hooks.launchInNewTab === "function") {
          await hooks.launchInNewTab(command, {
            cwd: state.context.cwd || "",
            slashCommand,
            title: "Antigravity 蜂群",
          });
          notifyToast("已在新标签页启动 Antigravity 蜂群", "success");
        } else {
          notifyToast("未配置新标签启动能力", "warn");
        }
      } else {
        if (typeof hooks.launchInActivePane === "function") {
          await hooks.launchInActivePane(command, slashCommand, {
            cwd: state.context.cwd || "",
            isAgyRunning: Boolean(state.context.isAgyRunning),
          });
          notifyToast(state.context.isAgyRunning ? "已向当前 Antigravity 会话注入 /swarm 指令" : "已在当前终端启动 Antigravity 蜂群", "success");
        } else if (typeof hooks.sendToActivePane === "function") {
          hooks.sendToActivePane(state.context.isAgyRunning ? slashCommand : command, { submit: true });
          notifyToast("已向当前终端发送蜂群启动命令", "success");
        }
      }
    }

    async function openMemberInNewTab(member) {
      const convId = member?.conversationId;
      if (!convId) {
        notifyToast("该成员缺少会话 ID", "warn");
        return;
      }
      const api = getApi();
      let command = `agy -r ${convId}`;
      if (api && typeof api.terminalSwarmBuildResumeCommand === "function") {
        try {
          const res = await api.terminalSwarmBuildResumeCommand({ conversationId: convId });
          if (res && res.ok && res.command) command = res.command;
        } catch {
          // 使用默认安全恢复命令
        }
      }
      if (typeof hooks.launchInNewTab === "function") {
        await hooks.launchInNewTab(command, {
          cwd: state.context.cwd || "",
          title: `Swarm · ${member.name || convId.slice(0, 8)}`,
          conversationId: convId,
        });
        notifyToast(`已在新标签打开 ${member.name} 会话`, "success");
      } else {
        notifyToast("未配置新标签打开能力", "warn");
      }
    }

    async function loadTranscript(memberName, conversationId) {
      state.transcript.open = true;
      state.transcript.memberName = memberName || "";
      state.transcript.conversationId = conversationId || "";
      state.transcript.loading = true;
      state.transcript.error = "";
      renderTranscriptOverlay();

      const api = getApi();
      if (!api || typeof api.terminalSwarmGetTranscript !== "function") {
        state.transcript.loading = false;
        state.transcript.error = "当前环境未暴露日志读取接口";
        renderTranscriptOverlay();
        return;
      }

      try {
        const res = await api.terminalSwarmGetTranscript({ conversationId, limit: 80 });
        if (state.disposed || state.transcript.conversationId !== conversationId) return;
        state.transcript.loading = false;
        if (!res || res.ok === false) {
          state.transcript.error = res?.error || "读取成员日志失败";
          state.transcript.entries = [];
        } else {
          state.transcript.entries = Array.isArray(res.entries) ? res.entries : [];
          state.transcript.totalLines = Number(res.totalLines) || state.transcript.entries.length;
          state.transcript.truncated = Boolean(res.truncated);
        }
      } catch (err) {
        if (state.disposed) return;
        state.transcript.loading = false;
        state.transcript.error = err?.message || "读取成员日志异常";
        state.transcript.entries = [];
      }
      renderTranscriptOverlay();
    }

    function closeTranscript() {
      state.transcript.open = false;
      renderTranscriptOverlay();
    }

    function triggerAlertRecovery(alert) {
      const snap = currentSnapshot();
      const memberObj = snap?.members?.find((m) => m.name === alert.member) || null;
      const fallbackModel = pickFallbackModel(memberObj?.model || "", state.env.models);
      const prompt = alert.kind === "stuck"
        ? buildSteeringPrompt("unblock", { member: alert.member })
        : buildSteeringPrompt("switch-model", { member: alert.member, model: fallbackModel });
      sendPromptToPty(prompt, {
        toastLabel: alert.kind === "stuck"
          ? `已发送解阻指令给 coordinator（@${alert.member}）`
          : `已请求切换 ${alert.member} 至 ${fallbackModel} 并恢复`,
      });
    }

    function jumpToSeq(seqNum) {
      if (!Number.isFinite(seqNum) || seqNum <= 0) return;
      if (state.activeTab !== "board") {
        setActiveTab("board", true);
      }
      // 如果当前过滤条件隐藏了目标消息，重置过滤以便精准定位
      const snap = currentSnapshot();
      const visible = filterBoardMessages(snap?.messages || [], state.boardFilter);
      if (!visible.some((m) => Number(m.seq) === seqNum)) {
        state.boardFilter.query = "";
        state.boardFilter.member = "all";
        state.boardFilter.tag = "all";
        state.boardFilter.channel = "all";
        boardSearchInput.value = "";
        renderBoard();
      }
      state.highlightedSeq = seqNum;
      renderBoard();
      if (typeof boardFeedEl.querySelector === "function") {
        const card = boardFeedEl.querySelector(`[data-seq="${seqNum}"]`);
        if (card && typeof card.scrollIntoView === "function") {
          card.scrollIntoView({ behavior: "smooth", block: "center" });
        }
      }
      if (state.highlightTimer) clearTimeout(state.highlightTimer);
      state.highlightTimer = setTimeout(() => {
        state.highlightedSeq = 0;
        renderBoard();
      }, 2200);
    }

    function setActiveTab(tab, userInitiated = false) {
      const next = tab === "overview" || tab === "board" || tab === "launcher" ? tab : "overview";
      if (userInitiated) state.userPickedTab = true;
      state.activeTab = next;

      // 进入消息板后记录当前已读基准，便于下次展示未读分割线
      const snap = currentSnapshot();
      if (next === "board" && snap && snap.id && !state.lastSeenSeqBySwarm.has(snap.id)) {
        state.lastSeenSeqBySwarm.set(snap.id, Number(snap.headSeq) || 0);
      }
      syncTabVisibility();
    }

    function syncTabVisibility() {
      const tab = state.activeTab;
      tabOverviewBtn.classList.toggle("is-active", tab === "overview");
      tabBoardBtn.classList.toggle("is-active", tab === "board");
      tabLauncherBtn.classList.toggle("is-active", tab === "launcher");

      overviewPanelEl.classList.toggle("hidden", tab !== "overview");
      boardPanelEl.classList.toggle("hidden", tab !== "board");
      launcherPanelEl.classList.toggle("hidden", tab !== "launcher");

      steeringFooterEl.classList.toggle("hidden", tab === "launcher");
      launcherFooterEl.classList.toggle("hidden", tab !== "launcher");
    }

    // ------------------------------------------------------------------------
    // 渲染函数群（按区块增量重绘）
    // ------------------------------------------------------------------------

    function renderHeader() {
      const list = Array.isArray(state.watchPayload?.list) ? state.watchPayload.list : [];
      const snap = currentSnapshot();
      const boundId = state.watchPayload?.boundSwarmId || snap?.id || "";
      const bindingSource = state.watchPayload?.bindingSource || "none";

      clearNode(swarmSelectEl);
      if (!list.length && !snap) {
        swarmSelectEl.appendChild(el(doc, "option", { value: "", textContent: "Antigravity 蜂群（暂无会话）" }));
        swarmSelectEl.disabled = true;
      } else {
        swarmSelectEl.disabled = false;
        const items = list.length
          ? list
          : [{ id: snap.id, title: snap.title, active: snap.active, workingCount: state.summary.workingCount, memberCount: state.summary.totalMembers }];
        for (const item of items) {
          const suffix = item.active ? ` · ${item.workingCount || 0}/${item.memberCount || 0}` : " · 已结束";
          const prefix = item.id === boundId && bindingSource === "pid" ? "● " : "";
          const opt = el(doc, "option", {
            value: item.id,
            textContent: `${prefix}${item.title || item.id.slice(0, 8)}${suffix}`,
          });
          swarmSelectEl.appendChild(opt);
        }
        swarmSelectEl.value = boundId || items[0].id;
      }

      // 状态 pill
      statusPillEl.className = "sw-status-pill";
      if (!snap) {
        statusTextEl.textContent = "待命";
      } else if (state.summary.alertCount > 0) {
        statusPillEl.classList.add("is-alert");
        statusTextEl.textContent = `告警 ${state.summary.alertCount}`;
      } else if (state.summary.workingCount > 0) {
        statusPillEl.classList.add("is-running");
        statusTextEl.textContent = "运行中";
      } else if (state.summary.waitingCount > 0) {
        statusPillEl.classList.add("is-waiting");
        statusTextEl.textContent = "待命";
      } else {
        statusPillEl.classList.add("is-ended");
        statusTextEl.textContent = "已结束";
      }

      // 绑定来源标记
      const sourceLabels = {
        pid: "PTY 进程已绑定",
        cwd: "目录匹配",
        manual: "手动切换",
        recent: "最近会话",
        none: "未绑定",
      };
      bindingTagEl.textContent = sourceLabels[bindingSource] || "未绑定";

      // 配额条
      const quota = formatQuotaSummary(state.env.usage);
      quotaBtnEl.className = "sw-quota-btn";
      if (quota) {
        quotaBtnEl.classList.add(`is-${quota.tone}`);
        quotaFillEl.style.width = `${quota.percent}%`;
        quotaPctEl.textContent = `${quota.percent}%`;
        quotaBtnEl.title = `${quota.detail}（点击刷新配额）`;
      } else {
        quotaFillEl.style.width = "0%";
        quotaPctEl.textContent = state.env.agyAvailable ? "--" : "未安装";
        quotaBtnEl.title = "点击获取 Antigravity 配额状态";
      }

      // 消息数徽标
      boardCountBadge.textContent = String(state.summary.messageCount || 0);
    }

    function renderAlertBanners(targetEl) {
      const snap = currentSnapshot();
      const alerts = Array.isArray(snap?.alerts) ? snap.alerts : [];
      clearNode(targetEl);
      if (!alerts.length) {
        targetEl.classList.add("hidden");
        return;
      }
      targetEl.classList.remove("hidden");
      const nowMs = Date.now();
      for (const alert of alerts) {
        const isError = alert.kind === "error";
        const memberObj = snap?.members?.find((m) => m.name === alert.member) || null;
        const fallbackModel = pickFallbackModel(memberObj?.model || "", state.env.models);
        const age = alert.since ? formatDurationShort(nowMs - Number(alert.since)) : "";

        const titleText = alert.kind === "quota"
          ? `⚠ ${alert.member} 触发配额限流`
          : alert.kind === "stuck"
            ? `⚠ ${alert.member} 长时间无进展`
            : `⚠ ${alert.member} 执行异常`;

        const subParts = [];
        if (age) subParts.push(`已持续 ${age}`);
        if (alert.kind === "stuck") {
          subParts.push(alert.message || "超过 10 分钟未更新");
        } else {
          subParts.push(`可一键切换至 ${fallbackModel} 恢复执行`);
        }

        const ctaBtn = el(doc, "button", {
          type: "button",
          className: "sw-alert-cta",
          textContent: alert.kind === "stuck" ? "催促解阻" : "切模型并恢复",
        });
        ctaBtn.addEventListener("click", () => triggerAlertRecovery(alert));

        const banner = el(doc, "div", {
          className: `sw-alert-banner${isError ? " is-error" : ""}`,
        }, [
          el(doc, "div", { className: "sw-alert-copy" }, [
            el(doc, "div", { className: "sw-alert-title", textContent: titleText }),
            el(doc, "div", { className: "sw-alert-sub", textContent: subParts.join(" · "), title: alert.message || "" }),
          ]),
          ctaBtn,
        ]);
        targetEl.appendChild(banner);
      }
    }

    function renderTopologySvg(snap) {
      const containerWidth = rootEl.clientWidth && rootEl.clientWidth > 200 ? Math.min(460, rootEl.clientWidth - 44) : 382;
      const isWide = rootEl.classList.contains("is-wide");
      const memberCount = Array.isArray(snap?.members) ? snap.members.length : 0;
      const isDense = memberCount > 7;
      const vbW = Math.max(320, Math.round(containerWidth));
      const vbH = isWide ? (isDense ? 236 : 210) : (isDense ? 216 : 178);
      const layout = computeTopologyLayout(snap, vbW, vbH);

      const svg = svgEl(doc, "svg", {
        class: `sw-topo-svg${isDense ? " is-dense" : ""}`,
        viewBox: `0 0 ${vbW} ${vbH}`,
        role: "img",
        "aria-label": "蜂群成员交互拓扑图",
      });

      const defs = svgEl(doc, "defs");
      const markerConfigs = [
        { id: "sw-arrow-dispatch", color: "var(--tw-accent)" },
        { id: "sw-arrow-collab", color: "var(--tw-green)" },
        { id: "sw-arrow-monitor", color: "var(--tw-text-faint)" },
      ];
      for (const cfg of markerConfigs) {
        const marker = svgEl(doc, "marker", {
          id: cfg.id,
          viewBox: "0 0 10 10",
          refX: "8",
          refY: "5",
          markerWidth: "5.5",
          markerHeight: "5.5",
          orient: "auto-start-reverse",
        });
        marker.appendChild(svgEl(doc, "path", { d: "M 0 1.5 L 8.5 5 L 0 8.5 z", fill: cfg.color }));
        defs.appendChild(marker);
      }
      svg.appendChild(defs);

      const selected = state.selectedMember;
      const edgesGroup = svgEl(doc, "g", { class: "sw-topo-edges" });
      for (const edge of layout.edges) {
        const isDim = Boolean(selected && edge.from !== selected && edge.to !== selected);
        const path = svgEl(doc, "path", {
          class: `sw-edge-path is-${edge.kind}${isDim ? " is-dim" : ""}`,
          d: edge.pathD,
          "marker-end": `url(#sw-arrow-${edge.kind})`,
        });
        edgesGroup.appendChild(path);
      }

      // 优先展示最新 #seq 胶囊，并自动跳过与节点或已放置胶囊重叠的标注，避免多边堆叠
      const pillCandidates = layout.edges
        .filter((edge) => edge.lastSeq > 0)
        .filter((edge) => !selected || edge.from === selected || edge.to === selected)
        .sort((a, b) => (b.lastSeq - a.lastSeq) || (b.count - a.count));
      const placedPills = [];
      const maxPills = isDense ? 5 : 6;
      const pillsGroup = svgEl(doc, "g", { class: "sw-topo-pills" });

      for (const edge of pillCandidates) {
        if (placedPills.length >= maxPills) break;
        const pillW = edge.lastSeq >= 100 ? 30 : 24;
        const halfW = pillW / 2;
        const halfH = 7;

        const hitsNode = layout.nodes.some((n) => {
          const nearestX = Math.max(edge.labelX - halfW, Math.min(n.x, edge.labelX + halfW));
          const nearestY = Math.max(edge.labelY - halfH, Math.min(n.y, edge.labelY + halfH));
          return Math.hypot(n.x - nearestX, n.y - nearestY) < n.r + 3;
        });
        if (hitsNode) continue;

        const hitsPill = placedPills.some(
          (p) => Math.abs(edge.labelX - p.x) < (halfW + p.halfW + 4)
            && Math.abs(edge.labelY - p.y) < (halfH + p.halfH + 3)
        );
        if (hitsPill) continue;

        placedPills.push({ x: edge.labelX, y: edge.labelY, halfW, halfH });
        const pillG = svgEl(doc, "g", { class: "sw-edge-pill" });
        pillG.appendChild(svgEl(doc, "rect", {
          class: `sw-edge-pill-bg is-${edge.kind}`,
          x: String(round1(edge.labelX - halfW)),
          y: String(round1(edge.labelY - halfH)),
          width: String(pillW),
          height: "14",
          rx: "7",
        }));
        pillG.appendChild(svgEl(doc, "text", {
          class: "sw-edge-pill-text",
          x: String(edge.labelX),
          y: String(edge.labelY),
          textContent: `#${edge.lastSeq}`,
        }));
        pillG.addEventListener("click", (ev) => {
          ev.stopPropagation();
          jumpToSeq(edge.lastSeq);
        });
        pillsGroup.appendChild(pillG);
      }
      svg.appendChild(edgesGroup);
      svg.appendChild(pillsGroup);

      const nodesGroup = svgEl(doc, "g", { class: "sw-topo-nodes" });
      for (const node of layout.nodes) {
        const classes = ["sw-node"];
        if (node.isCoordinator) classes.push("is-coord");
        else if (node.hasAlert) classes.push(node.alertKind === "error" ? "is-error" : "is-alert");
        else if (node.state === "working") classes.push("is-working");
        else if (node.state === "killed") classes.push("is-killed");
        if (selected === node.name) classes.push("is-selected");
        else if (selected && !node.isCoordinator) classes.push("is-dim");

        const g = svgEl(doc, "g", { class: classes.join(" "), "data-member": node.name });
        g.appendChild(svgEl(doc, "title", {
          textContent: `${node.name} (${node.state})${node.activity ? ` · ${node.activity}` : ""}`,
        }));

        if (node.state === "working" || node.hasAlert) {
          g.appendChild(svgEl(doc, "circle", {
            class: `sw-node-glow ${node.hasAlert ? "is-alert" : "is-working"}`,
            cx: String(node.x),
            cy: String(node.y),
            r: String(round1(node.r + 3.5)),
          }));
        }

        g.appendChild(svgEl(doc, "circle", {
          class: "sw-node-circle",
          cx: String(node.x),
          cy: String(node.y),
          r: String(node.r),
        }));

        const displayName = node.isCoordinator ? "coord" : compactLabel(node.name, 9);
        const subText = node.isCoordinator
          ? "lead"
          : (node.hasAlert
            ? (node.alertKind || "alert")
            : (node.state === "working" ? "working" : node.state));

        g.appendChild(svgEl(doc, "text", {
          class: "sw-node-name",
          x: String(node.x),
          y: String(round1(node.y - 4)),
          textContent: displayName,
        }));
        g.appendChild(svgEl(doc, "text", {
          class: "sw-node-sub",
          x: String(node.x),
          y: String(round1(node.y + 6.5)),
          textContent: compactLabel(subText, 9),
        }));

        g.addEventListener("click", (ev) => {
          ev.stopPropagation();
          if (state.selectedMember === node.name) {
            // 二次点击同一节点直接切到消息板查看其全部消息
            state.boardFilter.member = node.name;
            setActiveTab("board", true);
            renderBoard();
          } else {
            state.selectedMember = node.name;
            renderOverview();
          }
        });
        nodesGroup.appendChild(g);
      }
      svg.appendChild(nodesGroup);

      svg.addEventListener("click", () => {
        if (state.selectedMember) {
          state.selectedMember = "";
          renderOverview();
        }
      });

      return svg;
    }

    function renderOverview() {
      const snap = currentSnapshot();
      renderAlertBanners(overviewAlertsEl);
      clearNode(overviewPlanEl);
      clearNode(overviewTopoEl);
      clearNode(overviewRosterEl);

      if (!snap) {
        overviewEmptyEl.classList.remove("hidden");
        clearNode(overviewEmptyEl);
        const openLauncherBtn = el(doc, "button", {
          type: "button",
          className: "sw-btn-primary",
          textContent: "前往启动器新建蜂群",
        });
        openLauncherBtn.addEventListener("click", () => openLauncher());
        overviewEmptyEl.appendChild(el(doc, "div", { className: "sw-empty-title", textContent: "尚未检测到活跃 Antigravity 蜂群" }));
        overviewEmptyEl.appendChild(el(doc, "div", {
          className: "sw-empty-sub",
          textContent: "点击下方按钮在终端启动新的 /swarm 会话，或等待当前工作区内的蜂群上线。",
        }));
        overviewEmptyEl.appendChild(openLauncherBtn);
        return;
      }

      overviewEmptyEl.classList.add("hidden");

      // 1. Plan & Goal Card
      const plan = snap.plan;
      const goalTitle = plan?.goal?.title || snap.title || "蜂群协同任务";
      const goalLine = plan?.goal?.line || "";
      const threads = Array.isArray(plan?.threads) ? plan.threads : [];
      const nonCoordMembers = (snap.members || []).filter((m) => m.role !== "coordinator");
      const activeWorkers = nonCoordMembers.filter((m) => m.state === "working" || m.state === "waiting").length;
      const doneCount = (snap.messages || []).filter((m) => Array.isArray(m.tags) && m.tags.includes("done")).length;
      const totalBasis = Math.max(1, threads.length || nonCoordMembers.length || 1);
      const progressPct = Math.min(
        100,
        snap.active
          ? Math.max(18, Math.round(((doneCount + state.summary.workingCount * 0.45) / totalBasis) * 100))
          : 100
      );

      const planChildren = [
        el(doc, "div", { className: "sw-plan-head" }, [
          el(doc, "span", { className: "sw-plan-kicker", textContent: plan ? "蜂群目标 · PLAN.JSON" : "蜂群任务总览" }),
          el(doc, "span", {
            className: "sw-plan-pill",
            textContent: `${activeWorkers}/${nonCoordMembers.length || state.summary.totalMembers} 线程推进中`,
          }),
        ]),
        el(doc, "div", { className: "sw-plan-title", textContent: goalTitle }),
      ];
      if (goalLine && goalLine !== goalTitle) {
        planChildren.push(el(doc, "div", { className: "sw-plan-line", textContent: goalLine }));
      }
      const progressFill = el(doc, "div", { className: "sw-progress-fill" });
      progressFill.style.width = `${progressPct}%`;
      planChildren.push(el(doc, "div", { className: "sw-progress-track" }, [progressFill]));

      if (threads.length) {
        const threadWrap = el(doc, "div", { className: "sw-thread-list" });
        for (const t of threads.slice(0, 6)) {
          threadWrap.appendChild(el(doc, "span", { className: "sw-thread-pill", title: t.goal || t.title }, [
            el(doc, "span", { className: `sw-thread-dot${snap.active ? " is-active" : ""}` }),
            doc.createTextNode(t.title || t.id),
          ]));
        }
        planChildren.push(threadWrap);
      }
      overviewPlanEl.appendChild(el(doc, "div", { className: "sw-plan-card" }, planChildren));

      // 2. Interactive SVG Hive Topology
      const topoHead = el(doc, "div", { className: "sw-section-head" }, [
        el(doc, "span", { className: "sw-section-title", textContent: "实时蜂群拓扑 · @MENTION 流" }),
        el(doc, "div", { className: "sw-topo-legend" }, [
          el(doc, "span", { className: "sw-legend-item" }, [el(doc, "span", { className: "sw-legend-dot is-working" }), "工作中"]),
          el(doc, "span", { className: "sw-legend-item" }, [el(doc, "span", { className: "sw-legend-dot is-waiting" }), "待命"]),
          el(doc, "span", { className: "sw-legend-item" }, [el(doc, "span", { className: "sw-legend-dot is-flow" }), "交互流"]),
        ]),
      ]);
      const topoStage = el(doc, "div", { className: "sw-topo-stage" }, [renderTopologySvg(snap)]);
      overviewTopoEl.appendChild(el(doc, "div", { className: "sw-topo-card" }, [topoHead, topoStage]));

      // 3. Live Member Roster Cards
      const sortedMembers = sortMembersForRoster(snap.members || []);
      const rosterHeadHint = state.selectedMember
        ? `已高亮 ${state.selectedMember}（再点打开消息板）`
        : "点击节点或卡片可筛选";
      const rosterSection = el(doc, "div", { className: "sw-roster" }, [
        el(doc, "div", { className: "sw-section-head" }, [
          el(doc, "span", { className: "sw-section-title", textContent: `活跃成员名册 (${sortedMembers.length})` }),
          el(doc, "span", { className: "sw-section-hint", textContent: rosterHeadHint }),
        ]),
      ]);

      for (const m of sortedMembers) {
        const cardClasses = ["sw-member-card"];
        if (m.state === "killed") cardClasses.push("is-killed");
        else if (m.alert) cardClasses.push(m.alert.kind === "error" ? "is-error" : "is-alert");
        else if (m.state === "working") cardClasses.push("is-working");
        if (state.selectedMember === m.name) cardClasses.push("is-selected");

        const topRowChildren = [
          el(doc, "span", { className: "sw-member-dot" }),
          el(doc, "span", { className: "sw-member-name", textContent: m.name, title: m.name }),
        ];
        if (m.model) {
          topRowChildren.push(el(doc, "span", {
            className: "sw-pill is-model",
            textContent: shortModelName(m.model),
            title: m.model,
          }));
        } else if (m.role) {
          topRowChildren.push(el(doc, "span", { className: "sw-pill is-role", textContent: m.role }));
        }
        if (m.workspaceMode && m.role !== "coordinator") {
          topRowChildren.push(el(doc, "span", { className: "sw-pill is-ws", textContent: m.workspaceMode }));
        }

        const logBtn = el(doc, "button", { type: "button", className: "sw-mini-btn", textContent: "日志" });
        logBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          loadTranscript(m.name, m.conversationId);
        });
        const newTabBtn = el(doc, "button", { type: "button", className: "sw-mini-btn", textContent: "新标签" });
        newTabBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          openMemberInNewTab(m);
        });

        topRowChildren.push(el(doc, "div", { className: "sw-member-acts" }, [logBtn, newTabBtn]));

        const activityText = m.alert
          ? m.alert.message
          : (m.activity || (m.state === "waiting"
            ? `Waiting for @mention${m.lastReadSeq ? ` (last read #${m.lastReadSeq})` : ""}`
            : (m.state === "killed" ? "已结束并清理" : "就绪")));

        const statsText = `step ${m.stepCount || 0} · ${m.postCount || 0} posts`;
        const card = el(doc, "div", { className: cardClasses.join(" "), dataset: { member: m.name } }, [
          el(doc, "div", { className: "sw-member-top" }, topRowChildren),
          el(doc, "div", { className: "sw-member-bottom" }, [
            el(doc, "span", { className: "sw-member-activity", textContent: activityText, title: activityText }),
            el(doc, "span", { className: "sw-member-stats", textContent: statsText }),
          ]),
        ]);

        card.addEventListener("click", () => {
          state.selectedMember = m.name;
          state.boardFilter.member = m.name;
          setActiveTab("board", true);
          renderBoard();
        });
        rosterSection.appendChild(card);
      }

      overviewRosterEl.appendChild(rosterSection);
    }

    function renderBoard() {
      const snap = currentSnapshot();
      renderAlertBanners(boardAlertsEl);
      clearNode(boardFilterBarEl);
      clearNode(boardFeedEl);

      boardFollowBtn.classList.toggle("is-active", state.autoFollow);

      if (!snap) {
        boardFeedEl.appendChild(el(doc, "div", { className: "sw-empty" }, [
          el(doc, "div", { className: "sw-empty-title", textContent: "暂无消息板数据" }),
          el(doc, "div", { className: "sw-empty-sub", textContent: "启动蜂群或切换至已有蜂群后，此处将实时展示 board.jsonl 消息流。" }),
        ]));
        return;
      }

      // 筛选 pills：全部 + 成员 + [done] + [stall] + 多频道选择
      const addFilterPill = (label, active, extraClass, onClick) => {
        const pill = el(doc, "button", {
          type: "button",
          className: `sw-filter-pill${extraClass ? ` ${extraClass}` : ""}${active ? " is-active" : ""}`,
          textContent: label,
        });
        pill.addEventListener("click", onClick);
        boardFilterBarEl.appendChild(pill);
      };

      const isAllActive = state.boardFilter.member === "all" && state.boardFilter.tag === "all";
      addFilterPill("全部", isAllActive, "", () => {
        state.boardFilter.member = "all";
        state.boardFilter.tag = "all";
        renderBoard();
      });

      for (const m of snap.members || []) {
        const isActive = state.boardFilter.member === m.name;
        const label = m.role === "coordinator" ? `@${m.name}` : m.name;
        addFilterPill(label, isActive, "", () => {
          state.boardFilter.member = isActive ? "all" : m.name;
          renderBoard();
        });
      }

      addFilterPill("[done]", state.boardFilter.tag === "done", "is-tag-done", () => {
        state.boardFilter.tag = state.boardFilter.tag === "done" ? "all" : "done";
        renderBoard();
      });
      addFilterPill("[stall]", state.boardFilter.tag === "stall", "is-tag-stall", () => {
        state.boardFilter.tag = state.boardFilter.tag === "stall" ? "all" : "stall";
        renderBoard();
      });

      const channels = Array.isArray(snap.channels) ? snap.channels : [];
      if (channels.length > 1) {
        const chSel = el(doc, "select", { className: "sw-channel-select", "aria-label": "筛选频道" });
        chSel.appendChild(el(doc, "option", { value: "all", textContent: "全部频道" }));
        for (const ch of channels) {
          chSel.appendChild(el(doc, "option", { value: ch.name, textContent: `#${ch.name}` }));
        }
        chSel.value = state.boardFilter.channel;
        chSel.addEventListener("change", () => {
          state.boardFilter.channel = chSel.value || "all";
          renderBoard();
        });
        boardFilterBarEl.appendChild(chSel);
      }

      // 消息列表（最新在顶部，贴合浅色原型图布局）
      const filtered = filterBoardMessages(snap.messages || [], state.boardFilter).slice().reverse();
      if (!filtered.length) {
        boardFeedEl.appendChild(el(doc, "div", { className: "sw-empty" }, [
          el(doc, "div", { className: "sw-empty-title", textContent: "没有匹配的消息" }),
          el(doc, "div", { className: "sw-empty-sub", textContent: "尝试清空搜索词或切换筛选条件。" }),
        ]));
        return;
      }

      const memberStateMap = new Map((snap.members || []).map((m) => [m.name, m]));
      const seenSeq = state.lastSeenSeqBySwarm.get(snap.id) || 0;
      let unreadDividerPlaced = false;

      for (const msg of filtered) {
        if (
          !unreadDividerPlaced
          && seenSeq > 0
          && seenSeq < (Number(snap.headSeq) || 0)
          && Number(msg.seq) <= seenSeq
        ) {
          unreadDividerPlaced = true;
          boardFeedEl.appendChild(el(doc, "div", { className: "sw-unread-divider", textContent: "以下为此前已读消息" }));
        }

        const tags = Array.isArray(msg.tags) ? msg.tags : [];
        const hasStall = tags.includes("stall") || tags.includes("quota");
        const isHighlighted = state.highlightedSeq > 0 && Number(msg.seq) === state.highlightedSeq;

        const cardClasses = ["sw-msg-card"];
        if (hasStall) cardClasses.push("is-stall");
        if (isHighlighted) cardClasses.push("is-highlighted");

        const seqBtn = el(doc, "button", {
          type: "button",
          className: "sw-seq-btn",
          textContent: `#${msg.seq}`,
          title: `聚焦消息 #${msg.seq}`,
        });
        seqBtn.addEventListener("click", () => jumpToSeq(Number(msg.seq)));

        const senderInfo = memberStateMap.get(msg.agent);
        const dotClass = senderInfo?.alert
          ? "is-alert"
          : (senderInfo?.state === "working" ? "is-working" : "is-waiting");
        const senderBtn = el(doc, "button", { type: "button", className: "sw-msg-sender" }, [
          el(doc, "span", { className: `sw-msg-sender-dot ${dotClass}` }),
          doc.createTextNode(msg.agent || "system"),
        ]);
        senderBtn.addEventListener("click", () => {
          state.boardFilter.member = msg.agent || "all";
          renderBoard();
        });

        const headChildren = [seqBtn, senderBtn];
        const rawMentions = Array.isArray(msg.mentions) ? msg.mentions : [];
        const hasAllMention = Boolean(msg.mentionAll)
          || rawMentions.some((t) => String(t || "").toLowerCase() === "all");
        if (hasAllMention) {
          headChildren.push(el(doc, "span", { className: "sw-mention-chip", textContent: "@all" }));
        }
        const directMentions = rawMentions.filter((t) => t && String(t).toLowerCase() !== "all");
        for (const target of directMentions.slice(0, 4)) {
          const chip = el(doc, "button", { type: "button", className: "sw-mention-chip", textContent: `@${target}` });
          chip.addEventListener("click", () => {
            state.boardFilter.member = target;
            renderBoard();
          });
          headChildren.push(chip);
        }
        for (const tag of tags) {
          headChildren.push(el(doc, "span", {
            className: `sw-tag-badge is-${String(tag).toLowerCase()}`,
            textContent: `[${tag}]`,
          }));
        }
        headChildren.push(el(doc, "span", { className: "sw-msg-time", textContent: shortTime(msg.time) }));

        const rawBody = String(msg.text || "");
        const isLong = rawBody.length > 260 || rawBody.split("\n").length > 5;
        const isExpanded = state.expandedSeqs.has(Number(msg.seq));
        const bodyNode = el(doc, "div", { className: `sw-msg-body${isLong && !isExpanded ? " is-collapsed" : ""}` });
        appendFormattedMessageBody(doc, bodyNode, rawBody, {
          onRefClick: (refSeq) => jumpToSeq(refSeq),
          onMentionClick: (name) => {
            state.boardFilter.member = name;
            renderBoard();
          },
        });

        const cardChildren = [
          el(doc, "div", { className: "sw-msg-head" }, headChildren),
          bodyNode,
        ];

        if (isLong) {
          const toggleBtn = el(doc, "button", {
            type: "button",
            className: "sw-expand-btn",
            textContent: isExpanded ? "收起内容" : "展开全文",
          });
          toggleBtn.addEventListener("click", () => {
            const seqKey = Number(msg.seq);
            if (state.expandedSeqs.has(seqKey)) state.expandedSeqs.delete(seqKey);
            else state.expandedSeqs.add(seqKey);
            renderBoard();
          });
          cardChildren.push(toggleBtn);
        }

        const shots = Array.isArray(msg.screenshots) ? msg.screenshots : [];
        if (shots.length) {
          const shotWrap = el(doc, "div", { className: "sw-shot-list" });
          for (const shot of shots) {
            const shotCard = el(doc, "button", {
              type: "button",
              className: "sw-shot-card",
              title: `打开截图 ${shot.path}`,
            }, [
              el(doc, "span", { className: "sw-shot-icon" }, [createIconSvg(doc, "image")]),
              el(doc, "div", { className: "sw-shot-meta" }, [
                el(doc, "div", { className: "sw-shot-caption", textContent: shot.caption || "截图附件" }),
                el(doc, "div", { className: "sw-shot-path", textContent: shot.path }),
              ]),
            ]);
            shotCard.addEventListener("click", () => {
              if (typeof hooks.openFile === "function") hooks.openFile(shot.path);
              else notifyToast(`截图路径：${shot.path}`, "info");
            });
            shotWrap.appendChild(shotCard);
          }
          cardChildren.push(shotWrap);
        }

        boardFeedEl.appendChild(el(doc, "div", {
          className: cardClasses.join(" "),
          dataset: { seq: String(msg.seq) },
        }, cardChildren));
      }
    }

    function renderLauncherStaticControls() {
      // 1. Env warning
      if (state.env.loaded && !state.env.agyAvailable) {
        launcherEnvWarnEl.textContent = "未检测到本机 Antigravity CLI (agy)，请先安装并登录后再启动蜂群。";
        launcherEnvWarnEl.classList.remove("hidden");
      } else {
        launcherEnvWarnEl.classList.add("hidden");
      }

      // 2. CWD label
      launcherCwdEl.textContent = state.context.cwd ? `cwd: ${state.context.cwd}` : "";

      // 3. Preset 2x2 grid
      clearNode(launcherPresetsEl);
      for (const preset of PRESETS) {
        const selected = state.launcher.presetId === preset.id;
        const card = el(doc, "button", {
          type: "button",
          className: `sw-preset-card${selected ? " is-selected" : ""}`,
          dataset: { preset: preset.id },
        }, [
          el(doc, "div", { className: "sw-preset-top" }, [
            el(doc, "span", { className: "sw-preset-icon" }, [createIconSvg(doc, preset.icon)]),
            el(doc, "span", { className: "sw-preset-check" }, [createIconSvg(doc, "check")]),
          ]),
          el(doc, "div", { className: "sw-preset-title", textContent: preset.title }),
          el(doc, "div", { className: "sw-preset-sub", textContent: preset.subtitle }),
        ]);
        card.addEventListener("click", () => {
          const prevPreset = PRESETS.find((p) => p.id === state.launcher.presetId);
          state.launcher.presetId = preset.id;
          // 仅在输入框为空或仍为上一个预设模板时替换为新模板，不覆盖用户自定义内容
          const curPrompt = String(state.launcher.prompt || "").trim();
          if (!curPrompt || (prevPreset && curPrompt === prevPreset.promptTemplate.trim())) {
            state.launcher.prompt = preset.promptTemplate;
            launcherPromptEl.value = preset.promptTemplate;
          }
          state.launcher.hints = new Set(preset.defaultHints);
          renderLauncherStaticControls();
          updateLauncherCommandPreview(true);
        });
        launcherPresetsEl.appendChild(card);
      }

      // 4. Models select
      const models = Array.isArray(state.env.models) && state.env.models.length ? state.env.models : FALLBACK_MODELS;
      clearNode(launcherModelSelect);
      for (const m of models) {
        launcherModelSelect.appendChild(el(doc, "option", { value: m.id, textContent: m.name || m.id }));
      }
      if (!models.some((m) => m.id === state.launcher.model)) {
        state.launcher.model = state.env.defaultModel || models[0].id;
      }
      launcherModelSelect.value = state.launcher.model;

      // 5. Team hints chips
      clearNode(launcherHintsEl);
      for (const hint of TEAM_HINTS) {
        const active = state.launcher.hints.has(hint.id);
        const chip = el(doc, "button", {
          type: "button",
          className: `sw-hint-chip${active ? " is-active" : ""}`,
          dataset: { hint: hint.id },
          textContent: `${active ? "✓ " : ""}${hint.label}`,
        });
        chip.addEventListener("click", () => {
          if (state.launcher.hints.has(hint.id)) state.launcher.hints.delete(hint.id);
          else state.launcher.hints.add(hint.id);
          renderLauncherStaticControls();
          updateLauncherCommandPreview(true);
        });
        launcherHintsEl.appendChild(chip);
      }

      updateLauncherCommandPreview(false);
    }

    function renderModelSwitcher() {
      steerModelBtn.classList.toggle("is-active", state.modelSwitcherOpen);
      modelSwitcherEl.classList.toggle("hidden", !state.modelSwitcherOpen);
      if (!state.modelSwitcherOpen) return;

      const snap = currentSnapshot();
      const members = (snap?.members || []).filter((m) => m.state !== "killed");
      clearNode(switchMemberSelect);
      if (!members.length) {
        switchMemberSelect.appendChild(el(doc, "option", { value: "coordinator", textContent: "coordinator" }));
      } else {
        for (const m of members) {
          switchMemberSelect.appendChild(el(doc, "option", {
            value: m.name,
            textContent: m.alert ? `⚠ ${m.name}` : m.name,
          }));
        }
      }
      if (!state.modelSwitchMember || !members.some((m) => m.name === state.modelSwitchMember)) {
        const alertMember = members.find((m) => m.alert);
        state.modelSwitchMember = alertMember ? alertMember.name : (members[0]?.name || "coordinator");
      }
      switchMemberSelect.value = state.modelSwitchMember;

      const models = Array.isArray(state.env.models) && state.env.models.length ? state.env.models : FALLBACK_MODELS;
      clearNode(switchModelSelect);
      for (const m of models) {
        switchModelSelect.appendChild(el(doc, "option", { value: m.id, textContent: m.name || m.id }));
      }
      if (!state.modelSwitchModel || !models.some((m) => m.id === state.modelSwitchModel)) {
        const targetObj = members.find((m) => m.name === state.modelSwitchMember);
        state.modelSwitchModel = pickFallbackModel(targetObj?.model || "", models);
      }
      switchModelSelect.value = state.modelSwitchModel;
    }

    function renderTranscriptOverlay() {
      transcriptOverlayEl.classList.toggle("hidden", !state.transcript.open);
      if (!state.transcript.open) return;

      transcriptTitleEl.textContent = `成员日志 · ${state.transcript.memberName || "worker"}`;
      transcriptMetaEl.textContent = state.transcript.loading
        ? "加载中..."
        : `${state.transcript.entries.length} 条步骤${state.transcript.truncated ? "（显示尾部）" : ""}`;

      clearNode(transcriptBodyEl);
      if (state.transcript.loading) {
        transcriptBodyEl.appendChild(el(doc, "div", { className: "sw-empty", textContent: "正在读取 transcript.jsonl..." }));
        return;
      }
      if (state.transcript.error) {
        transcriptBodyEl.appendChild(el(doc, "div", { className: "sw-empty" }, [
          el(doc, "div", { className: "sw-empty-title", textContent: state.transcript.error }),
        ]));
        return;
      }
      if (!state.transcript.entries.length) {
        transcriptBodyEl.appendChild(el(doc, "div", { className: "sw-empty" }, [
          el(doc, "div", { className: "sw-empty-title", textContent: "暂无可读日志步骤" }),
        ]));
        return;
      }

      const entries = state.transcript.entries.slice().reverse();
      for (const entry of entries) {
        const isErr = Boolean(entry.error) || entry.status === "ERROR" || entry.type === "ERROR_MESSAGE";
        const children = [
          el(doc, "div", { className: "sw-step-head" }, [
            el(doc, "span", {
              className: "sw-step-type",
              textContent: `#${entry.stepIndex ?? "-"} · ${entry.type || "STEP"}`,
            }),
            el(doc, "span", { textContent: shortTime(entry.createdAt || "") || entry.status || "" }),
          ]),
        ];

        if (Array.isArray(entry.toolCalls) && entry.toolCalls.length) {
          const toolsEl = el(doc, "div", { className: "sw-step-tools" });
          for (const tc of entry.toolCalls) {
            toolsEl.appendChild(el(doc, "span", {
              className: "sw-tool-pill",
              textContent: tc.summary || tc.name || "tool",
              title: `${tc.name}: ${tc.summary}`,
            }));
          }
          children.push(toolsEl);
        }
        if (entry.thinking) {
          children.push(el(doc, "div", { className: "sw-step-thinking", textContent: entry.thinking }));
        }
        if (entry.content) {
          children.push(el(doc, "div", { className: "sw-step-content", textContent: entry.content }));
        }
        if (entry.error) {
          children.push(el(doc, "div", { className: "sw-step-error", textContent: entry.error }));
        }

        transcriptBodyEl.appendChild(el(doc, "div", {
          className: `sw-step-card${isErr ? " is-error" : ""}`,
        }, children));
      }
    }

    function applyWatchPayload(payload) {
      if (!payload || typeof payload !== "object") return;
      const prevBoundId = state.watchPayload?.boundSwarmId || null;
      const prevHeadSeq = state.lastHeadSeq;

      state.watchPayload = {
        list: Array.isArray(payload.list) ? payload.list : [],
        boundSwarmId: payload.boundSwarmId || payload.snapshot?.id || null,
        bindingSource: payload.bindingSource || "none",
        snapshot: payload.snapshot || null,
      };
      state.summary = extractSwarmSummary(state.watchPayload);

      const snap = state.watchPayload.snapshot;
      const nextHeadSeq = Number(snap?.headSeq) || 0;
      state.lastHeadSeq = nextHeadSeq;

      if (snap && snap.id && prevBoundId !== snap.id) {
        state.selectedMember = "";
        state.boardFilter.member = "all";
        state.boardFilter.tag = "all";
        state.boardFilter.channel = "all";
        if (!state.lastSeenSeqBySwarm.has(snap.id)) {
          state.lastSeenSeqBySwarm.set(snap.id, nextHeadSeq);
        }
      }

      // 自动切换子标签：初始无活跃蜂群落启动器；检测到活跃蜂群时自动进入总览拓扑
      if (!state.userPickedTab) {
        if (snap && (state.summary.hasActive || state.summary.totalMembers > 0)) {
          state.activeTab = "overview";
        } else {
          state.activeTab = "launcher";
        }
      }

      syncTabVisibility();
      renderHeader();
      renderOverview();
      renderBoard();
      renderModelSwitcher();

      if (state.activeTab === "board" && state.autoFollow && nextHeadSeq > prevHeadSeq) {
        boardPanelEl.scrollTop = 0;
      }

      onSummaryChange({ ...state.summary });
    }

    async function fetchEnvironment(refresh = false) {
      const api = getApi();
      if (!api || typeof api.terminalSwarmGetEnvironment !== "function") return;
      try {
        const res = await api.terminalSwarmGetEnvironment({ refresh });
        if (state.disposed || !res || res.ok === false) return;
        state.env.loaded = true;
        state.env.agyAvailable = res.agyAvailable !== false;
        state.env.agyPath = res.agyPath || null;
        state.env.version = res.version || null;
        state.env.connected = Boolean(res.connected);
        if (Array.isArray(res.models) && res.models.length) {
          state.env.models = res.models;
        }
        if (res.defaultModel) state.env.defaultModel = res.defaultModel;
        if (res.usage !== undefined) state.env.usage = res.usage;
        renderHeader();
        renderLauncherStaticControls();
        renderModelSwitcher();
      } catch {
        // 静默容错，保留默认模型清单
      }
    }

    async function startWatch() {
      const api = getApi();
      if (!api || typeof api.terminalSwarmWatch !== "function") return;
      if (!state.unsubscribeUpdate && typeof api.onTerminalSwarmUpdate === "function") {
        state.unsubscribeUpdate = api.onTerminalSwarmUpdate((payload) => {
          if (!state.disposed) applyWatchPayload(payload);
        });
      }
      try {
        const res = await api.terminalSwarmWatch({
          terminalId: state.context.terminalId || "",
          cwd: state.context.cwd || "",
          swarmId: state.manualSwarmId || "",
        });
        if (!state.disposed && res && res.ok !== false) {
          applyWatchPayload(res);
        }
      } catch {
        // 保持当前视图不变
      }
    }

    function updateResponsiveClasses(width) {
      if (!Number.isFinite(width) || width <= 0) return;
      const wasWide = rootEl.classList.contains("is-wide");
      rootEl.classList.toggle("is-narrow", width < 360);
      rootEl.classList.toggle("is-wide", width >= 480);
      if (wasWide !== rootEl.classList.contains("is-wide") && currentSnapshot()) {
        renderOverview();
      }
    }

    // ------------------------------------------------------------------------
    // 事件绑定
    // ------------------------------------------------------------------------

    swarmSelectEl.addEventListener("change", () => {
      state.manualSwarmId = swarmSelectEl.value || "";
      startWatch();
    });

    quotaBtnEl.addEventListener("click", () => {
      fetchEnvironment(true).then(() => {
        notifyToast("已刷新 Antigravity 配额状态", "info");
      });
    });

    newBtnEl.addEventListener("click", () => openLauncher());
    tuiBtnEl.addEventListener("click", () => sendTuiBoardShortcut());

    tabOverviewBtn.addEventListener("click", () => setActiveTab("overview", true));
    tabBoardBtn.addEventListener("click", () => setActiveTab("board", true));
    tabLauncherBtn.addEventListener("click", () => {
      setActiveTab("launcher", true);
      updateLauncherCommandPreview(true);
    });

    boardSearchInput.addEventListener("input", () => {
      state.boardFilter.query = boardSearchInput.value || "";
      renderBoard();
    });

    boardFollowBtn.addEventListener("click", () => {
      state.autoFollow = !state.autoFollow;
      boardFollowBtn.classList.toggle("is-active", state.autoFollow);
      if (state.autoFollow) boardPanelEl.scrollTop = 0;
    });

    launcherPromptEl.addEventListener("input", () => {
      state.launcher.prompt = launcherPromptEl.value || "";
      updateLauncherCommandPreview(false);
      if (state.previewTimer) clearTimeout(state.previewTimer);
      state.previewTimer = setTimeout(() => updateLauncherCommandPreview(true), 180);
    });
    launcherPromptEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && (ev.metaKey || ev.ctrlKey)) {
        ev.preventDefault();
        launchSwarm("new-tab");
      }
    });

    launcherModelSelect.addEventListener("change", () => {
      state.launcher.model = launcherModelSelect.value || "";
      updateLauncherCommandPreview(true);
    });
    launcherEffortSelect.addEventListener("change", () => {
      state.launcher.effort = launcherEffortSelect.value || "default";
      updateLauncherCommandPreview(true);
    });
    launcherPermSelect.addEventListener("change", () => {
      state.launcher.permissionMode = launcherPermSelect.value || "default";
      updateLauncherCommandPreview(true);
    });

    launcherCopyBtn.addEventListener("click", () => {
      const cmd = state.launcher.commandPreview || launcherPreviewEl.textContent || "";
      if (!cmd) return;
      const api = getApi();
      if (api && typeof api.writeClipboardText === "function") {
        Promise.resolve(api.writeClipboardText(cmd)).then(() => {
          notifyToast("已复制蜂群启动命令", "success");
        }).catch(() => {
          notifyToast("复制命令失败", "warn");
        });
      } else if (typeof navigator !== "undefined" && navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
        navigator.clipboard.writeText(cmd).then(() => {
          notifyToast("已复制蜂群启动命令", "success");
        }).catch(() => {
          notifyToast("复制命令失败", "warn");
        });
      } else {
        notifyToast("命令已就绪", "info");
      }
    });

    launchNewTabBtn.addEventListener("click", () => launchSwarm("new-tab"));
    launchActivePaneBtn.addEventListener("click", () => launchSwarm("active-pane"));

    steerStatusBtn.addEventListener("click", () => {
      sendPromptToPty(buildSteeringPrompt("status"), { toastLabel: "已向 coordinator 发送状态查询" });
    });
    steerModelBtn.addEventListener("click", () => {
      state.modelSwitcherOpen = !state.modelSwitcherOpen;
      renderModelSwitcher();
    });
    steerUnblockBtn.addEventListener("click", () => {
      const snap = currentSnapshot();
      const firstAlert = snap?.alerts?.[0]?.member || "";
      sendPromptToPty(buildSteeringPrompt("unblock", { member: firstAlert }), { toastLabel: "已发送催促解阻指令" });
    });
    steerFinishBtn.addEventListener("click", () => {
      sendPromptToPty(buildSteeringPrompt("finish"), { toastLabel: "已发送汇总收尾指令" });
    });

    switchMemberSelect.addEventListener("change", () => {
      state.modelSwitchMember = switchMemberSelect.value || "";
    });
    switchModelSelect.addEventListener("change", () => {
      state.modelSwitchModel = switchModelSelect.value || "";
    });
    switchApplyBtn.addEventListener("click", () => {
      const member = switchMemberSelect.value || state.modelSwitchMember || "coordinator";
      const model = switchModelSelect.value || state.modelSwitchModel || "";
      const prompt = buildSteeringPrompt("switch-model", { member, model });
      if (sendPromptToPty(prompt, { toastLabel: `已请求切换 ${member} 模型至 ${model}` })) {
        state.modelSwitcherOpen = false;
        renderModelSwitcher();
      }
    });
    switchCancelBtn.addEventListener("click", () => {
      state.modelSwitcherOpen = false;
      renderModelSwitcher();
    });

    const submitSteeringInput = () => {
      const raw = String(steerInputEl.value || "").trim();
      if (!raw) return;
      const prompt = state.selectedMember && !raw.startsWith("@")
        ? buildSteeringPrompt("mention", { member: state.selectedMember, text: raw })
        : raw;
      if (sendPromptToPty(prompt, { toastLabel: "已注入引导指令到终端 PTY" })) {
        steerInputEl.value = "";
      }
    };
    steerSendBtn.addEventListener("click", submitSteeringInput);
    steerInputEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Enter" && !ev.shiftKey) {
        ev.preventDefault();
        submitSteeringInput();
      }
    });

    transcriptBackBtn.addEventListener("click", closeTranscript);
    transcriptRefreshBtn.addEventListener("click", () => {
      if (state.transcript.conversationId) {
        loadTranscript(state.transcript.memberName, state.transcript.conversationId);
      }
    });
    transcriptOpenTabBtn.addEventListener("click", () => {
      if (state.transcript.conversationId) {
        openMemberInNewTab({
          name: state.transcript.memberName,
          conversationId: state.transcript.conversationId,
        });
      }
    });
    rootEl.addEventListener("keydown", (ev) => {
      if (ev.key === "Escape" && state.transcript.open) {
        ev.preventDefault();
        closeTranscript();
      }
    });

    // ------------------------------------------------------------------------
    // 公开控制器 API
    // ------------------------------------------------------------------------

    function mount(containerEl) {
      if (!containerEl || state.disposed) return;
      if (state.mountedEl && state.mountedEl !== containerEl && rootEl.parentNode === state.mountedEl) {
        state.mountedEl.removeChild(rootEl);
      }
      state.mountedEl = containerEl;
      if (rootEl.parentNode !== containerEl) {
        containerEl.appendChild(rootEl);
      }

      if (typeof ResizeObserver === "function" && !state.resizeObserver) {
        state.resizeObserver = new ResizeObserver((entries) => {
          const entry = entries && entries[0];
          const width = entry?.contentRect?.width || rootEl.clientWidth;
          updateResponsiveClasses(width);
        });
        state.resizeObserver.observe(rootEl);
      }
      if (rootEl.clientWidth) updateResponsiveClasses(rootEl.clientWidth);

      renderLauncherStaticControls();
      syncTabVisibility();
      renderHeader();
      renderOverview();
      renderBoard();
      fetchEnvironment(false);
      startWatch();
    }

    function unmount() {
      if (state.resizeObserver) {
        state.resizeObserver.disconnect();
        state.resizeObserver = null;
      }
      if (rootEl.parentNode) {
        rootEl.parentNode.removeChild(rootEl);
      }
      state.mountedEl = null;
    }

    function setVisible(visible) {
      state.visible = Boolean(visible);
      if (state.visible && !state.disposed) {
        if (rootEl.clientWidth) updateResponsiveClasses(rootEl.clientWidth);
        if (!state.env.loaded) fetchEnvironment(false);
        startWatch();
      }
    }

    function setContext(nextCtx = {}) {
      const prevTerminalId = state.context.terminalId;
      const prevCwd = state.context.cwd;
      state.context = {
        terminalId: typeof nextCtx.terminalId === "string" ? nextCtx.terminalId : "",
        cwd: typeof nextCtx.cwd === "string" ? nextCtx.cwd : "",
        isAgyRunning: Boolean(nextCtx.isAgyRunning),
      };
      launcherCwdEl.textContent = state.context.cwd ? `cwd: ${state.context.cwd}` : "";

      if (prevTerminalId !== state.context.terminalId || prevCwd !== state.context.cwd) {
        // 切换终端窗格时清空手动锁定，恢复自动 PID/CWD 联动
        state.manualSwarmId = "";
        if (!state.disposed) startWatch();
      }
    }

    function openLauncher(prefill = null) {
      if (prefill && typeof prefill === "object") {
        if (typeof prefill.presetId === "string" && PRESETS.some((p) => p.id === prefill.presetId)) {
          const preset = PRESETS.find((p) => p.id === prefill.presetId);
          state.launcher.presetId = preset.id;
          state.launcher.hints = new Set(preset.defaultHints);
        }
        if (typeof prefill.prompt === "string") {
          state.launcher.prompt = prefill.prompt;
          launcherPromptEl.value = prefill.prompt;
        }
        if (typeof prefill.model === "string" && prefill.model) {
          state.launcher.model = prefill.model;
        }
        if (typeof prefill.effort === "string" && prefill.effort) {
          state.launcher.effort = prefill.effort;
          launcherEffortSelect.value = prefill.effort;
        }
        if (typeof prefill.permissionMode === "string" && prefill.permissionMode) {
          state.launcher.permissionMode = prefill.permissionMode;
          launcherPermSelect.value = prefill.permissionMode;
        }
      }
      renderLauncherStaticControls();
      setActiveTab("launcher", true);
      updateLauncherCommandPreview(true);
      if (typeof hooks.openDrawerTab === "function") hooks.openDrawerTab("swarm");
    }

    function openOverview() {
      setActiveTab("overview", true);
      renderOverview();
      if (typeof hooks.openDrawerTab === "function") hooks.openDrawerTab("swarm");
    }

    function openBoard() {
      setActiveTab("board", true);
      renderBoard();
      if (typeof hooks.openDrawerTab === "function") hooks.openDrawerTab("swarm");
    }

    function sendTuiBoardShortcut() {
      if (typeof hooks.sendToActivePane !== "function") {
        notifyToast("当前没有可写入的活动终端", "warn");
        return false;
      }
      const res = hooks.sendToActivePane("\x1bs", { raw: true, submit: false, source: "terminal-swarm-tui" });
      if (res === false) {
        notifyToast("当前没有可写入的活跃终端窗格", "warn");
        return false;
      }
      if (state.context.isAgyRunning === false) {
        notifyToast("已向终端发送 Alt+S（若尚未运行 agy，请先启动蜂群）", "info");
      } else {
        notifyToast("已触发 Antigravity TUI Swarm Board (Alt+S)", "success");
      }
      return true;
    }

    async function refresh() {
      if (state.disposed) return state.summary;
      await Promise.all([fetchEnvironment(true), startWatch()]);
      return getSummary();
    }

    function getSummary() {
      return { ...state.summary };
    }

    function dispose() {
      if (state.disposed) return;
      state.disposed = true;
      if (state.previewTimer) clearTimeout(state.previewTimer);
      if (state.highlightTimer) clearTimeout(state.highlightTimer);
      if (typeof state.unsubscribeUpdate === "function") {
        try {
          state.unsubscribeUpdate();
        } catch {
          // 忽略退订异常
        }
        state.unsubscribeUpdate = null;
      }
      const api = getApi();
      if (api && typeof api.terminalSwarmUnwatch === "function") {
        Promise.resolve(api.terminalSwarmUnwatch()).catch(() => {
          // 忽略清理异常
        });
      }
      unmount();
    }

    // 初始化静态表单视图
    renderLauncherStaticControls();

    return {
      mount,
      unmount,
      setVisible,
      setContext,
      openLauncher,
      openOverview,
      openBoard,
      sendTuiBoardShortcut,
      refresh,
      getSummary,
      dispose,
    };
  }

  return {
    PRESETS,
    TEAM_HINTS,
    computeTopologyLayout,
    buildSteeringPrompt,
    filterBoardMessages,
    formatQuotaSummary,
    extractSwarmSummary,
    createController,
  };
});
