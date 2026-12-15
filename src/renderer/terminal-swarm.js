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
   * 为成员卡片内联模型选择浮层排序模型列表（配额告警时置顶跨厂商推荐恢复模型）
   */
  function sortModelsForPicker(models, currentModel = "", isQuotaAlert = false) {
    const list = Array.isArray(models) && models.length ? models : FALLBACK_MODELS;
    const cur = String(currentModel || "").trim().toLowerCase();
    const recommendedId = isQuotaAlert ? String(pickFallbackModel(currentModel, list) || "").toLowerCase() : "";
    const curProvider = cur.includes("gemini") ? "gemini" : (cur.includes("claude") ? "claude" : "");

    const items = list.map((m, idx) => {
      const id = String(m?.id || "");
      const idLower = id.toLowerCase();
      const isCurrent = Boolean(cur && idLower === cur);
      const recommended = Boolean(isQuotaAlert && recommendedId && idLower === recommendedId && !isCurrent);
      const provider = idLower.includes("gemini") ? "gemini" : (idLower.includes("claude") ? "claude" : "");
      const isCrossProvider = Boolean(curProvider && provider && provider !== curProvider);
      let badge = "";
      let badgeKind = "muted";
      if (recommended) {
        badge = "推荐恢复";
        badgeKind = "recommended";
      } else if (isCurrent) {
        badge = isQuotaAlert ? "当前 · 已限流" : "当前";
        badgeKind = "current";
      } else if (isQuotaAlert && isCrossProvider) {
        badge = "跨厂商备选";
        badgeKind = "alt";
      }
      return {
        id,
        name: String(m?.name || id),
        isCurrent,
        recommended,
        isCrossProvider,
        badge,
        badgeKind,
        _idx: idx,
      };
    });

    items.sort((a, b) => {
      if (a.recommended !== b.recommended) return a.recommended ? -1 : 1;
      if (isQuotaAlert) {
        if (a.isCrossProvider !== b.isCrossProvider) return a.isCrossProvider ? -1 : 1;
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? 1 : -1;
      }
      return a._idx - b._idx;
    });

    return items.map((item) => ({
      id: item.id,
      name: item.name,
      isCurrent: item.isCurrent,
      recommended: item.recommended,
      isCrossProvider: item.isCrossProvider,
      badge: item.badge,
      badgeKind: item.badgeKind,
    }));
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
        cleanableCount: 0,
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
      switcherOpen: false,
      cleanupBusy: false,
      pendingCleanupSwarmId: "",
      pendingCleanupTimer: null,
      stopConfirmOpen: false,
      memberModelPopover: "",
      memberMenuOpen: "",
      pendingKillMember: "",
      pendingKillTimer: null,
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
      docClickListener: null,
      previewTimer: null,
      highlightTimer: null,
    };

    // ------------------------------------------------------------------------
    // 构建持久化根 DOM 骨架（避免刷新时打断输入焦点）
    // ------------------------------------------------------------------------

    const rootEl = el(doc, "div", { className: "sw-root" });

    // 1. Header (Row 1: Custom Switcher + Status Pill; Row 2: Quota + Quick Management Bar)
    const switcherDotEl = el(doc, "span", { className: "sw-switcher-dot" });
    const switcherTitleEl = el(doc, "span", { className: "sw-switcher-title", textContent: "Antigravity 蜂群（暂无会话）" });
    const switcherCountEl = el(doc, "span", { className: "sw-switcher-count", textContent: "" });
    const switcherBtnEl = el(doc, "button", {
      type: "button",
      className: "sw-switcher-btn",
      "aria-haspopup": "listbox",
      "aria-expanded": "false",
      "aria-label": "切换蜂群会话",
    }, [
      switcherDotEl,
      switcherTitleEl,
      switcherCountEl,
      el(doc, "span", { className: "sw-select-caret" }, [createIconSvg(doc, "caret")]),
    ]);
    const switcherPopoverEl = el(doc, "div", {
      className: "sw-switcher-popover hidden",
      role: "listbox",
      "aria-label": "蜂群会话快捷管理",
    });
    const switcherWrapEl = el(doc, "div", { className: "sw-switcher-wrap" }, [
      switcherBtnEl,
      switcherPopoverEl,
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

    const cleanupStaleBtnEl = el(doc, "button", {
      type: "button",
      className: "sw-btn-xs is-warn hidden",
      dataset: { quickAction: "cleanup-stale" },
      textContent: "清理残留 (0)",
      title: "一键清理已完工蜂群",
    });
    const stopSwarmBtnEl = el(doc, "button", {
      type: "button",
      className: "sw-btn-xs is-danger-soft hidden",
      dataset: { quickAction: "stop-swarm" },
      textContent: "停止",
      title: "停止或结束当前蜂群",
    });
    const refreshBtnEl = el(doc, "button", {
      type: "button",
      className: "sw-btn-xs is-icon",
      dataset: { quickAction: "refresh" },
      textContent: "↻",
      title: "刷新蜂群状态",
      "aria-label": "刷新蜂群状态",
    });
    const newBtnEl = el(doc, "button", { type: "button", className: "sw-btn-xs", textContent: "+ 新建" });
    const tuiBtnEl = el(doc, "button", {
      type: "button",
      className: "sw-btn-xs is-accent",
      textContent: "TUI",
      title: "向当前终端发送 Alt+S 打开原生 TUI Swarm Board",
    });

    const headerEl = el(doc, "div", { className: "sw-header" }, [
      el(doc, "div", { className: "sw-header-row" }, [switcherWrapEl, statusPillEl]),
      el(doc, "div", { className: "sw-header-meta" }, [
        quotaBtnEl,
        el(doc, "div", { className: "sw-header-actions" }, [
          cleanupStaleBtnEl,
          stopSwarmBtnEl,
          refreshBtnEl,
          newBtnEl,
          tuiBtnEl,
        ]),
      ]),
    ]);

    // 1b. Non-modal Inline Stop Confirm Bar (right below header)
    const stopConfirmEl = el(doc, "div", { className: "sw-stop-confirm hidden" });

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

    // 4a. Sticky Steering Footer (for Overview & Board — calm 2-3 lightweight pills)
    const steerStatusBtn = el(doc, "button", { type: "button", className: "sw-steer-chip", textContent: "查状态", dataset: { steer: "status" } });
    const steerCleanupIdleBtn = el(doc, "button", { type: "button", className: "sw-steer-chip", textContent: "清理空闲", dataset: { steer: "cleanup-idle" } });
    const steerUnblockBtn = el(doc, "button", { type: "button", className: "sw-steer-chip is-warn hidden", textContent: "一键催办", dataset: { steer: "unblock" } });

    const steerInputEl = el(doc, "input", {
      type: "text",
      className: "sw-steer-input",
      placeholder: "输入指令发送给蜂群 (Enter 发送)...",
      "aria-label": "向蜂群发送引导指令",
    });
    const steerSendBtn = el(doc, "button", { type: "button", className: "sw-btn-primary", textContent: "发送" });

    const steeringFooterEl = el(doc, "div", { className: "sw-footer sw-footer-steering" }, [
      el(doc, "div", { className: "sw-steering-chips" }, [
        steerStatusBtn,
        steerCleanupIdleBtn,
        steerUnblockBtn,
      ]),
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
    rootEl.appendChild(stopConfirmEl);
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

    function clearPendingCleanup() {
      if (state.pendingCleanupTimer) {
        clearTimeout(state.pendingCleanupTimer);
        state.pendingCleanupTimer = null;
      }
      state.pendingCleanupSwarmId = "";
    }

    function armPendingCleanup(swarmId) {
      clearPendingCleanup();
      state.pendingCleanupSwarmId = String(swarmId || "");
      state.pendingCleanupTimer = setTimeout(() => {
        state.pendingCleanupTimer = null;
        state.pendingCleanupSwarmId = "";
        if (!state.disposed && state.switcherOpen) renderSwitcherPopover();
      }, 5000);
      renderSwitcherPopover();
    }

    function clearPendingKill() {
      if (state.pendingKillTimer) {
        clearTimeout(state.pendingKillTimer);
        state.pendingKillTimer = null;
      }
      state.pendingKillMember = "";
    }

    function armPendingKill(memberName) {
      clearPendingKill();
      state.memberMenuOpen = "";
      state.memberModelPopover = "";
      state.pendingKillMember = String(memberName || "");
      state.pendingKillTimer = setTimeout(() => {
        state.pendingKillTimer = null;
        state.pendingKillMember = "";
        if (!state.disposed) renderOverview();
      }, 5000);
      renderOverview();
    }

    function isNodeInside(container, target) {
      if (!container || !target) return false;
      if (typeof container.contains === "function") {
        try {
          return container.contains(target);
        } catch {
          // 回退到父节点链遍历
        }
      }
      let cur = target;
      while (cur) {
        if (cur === container) return true;
        cur = cur.parentNode || null;
      }
      return false;
    }

    function setSwitcherOpen(open) {
      const next = Boolean(open);
      if (state.switcherOpen === next) return;
      state.switcherOpen = next;
      if (!next) clearPendingCleanup();
      switcherBtnEl.setAttribute("aria-expanded", next ? "true" : "false");
      switcherBtnEl.classList.toggle("is-open", next);
      switcherPopoverEl.classList.toggle("hidden", !next);
      if (next) renderSwitcherPopover();
    }

    function prefillMention(memberName) {
      const clean = String(memberName || "").trim().replace(/^@+/, "");
      if (!clean) return;
      state.selectedMember = clean;
      state.memberMenuOpen = "";
      if (state.activeTab === "launcher") setActiveTab("overview", true);
      steerInputEl.value = `@${clean} `;
      if (typeof steerInputEl.focus === "function") steerInputEl.focus();
      renderSteeringBar();
      renderOverview();
    }

    async function focusOrOpenMemberTerminal(member) {
      if (!member) return false;
      const snap = currentSnapshot();
      const targetTerminalId = member.terminalId || (member.role === "coordinator" ? snap?.boundTerminalId : "") || "";
      if (targetTerminalId && typeof hooks.focusTerminal === "function") {
        const focused = hooks.focusTerminal(targetTerminalId);
        if (focused !== false) {
          notifyToast(`已定位到 ${member.name} 所在终端`, "info");
          return true;
        }
      }
      await openMemberInNewTab(member);
      return true;
    }

    async function jumpToSwarmTerminal(item) {
      if (!item) return false;
      setSwitcherOpen(false);
      if (item.boundTerminalId && typeof hooks.focusTerminal === "function") {
        const focused = hooks.focusTerminal(item.boundTerminalId);
        if (focused !== false) {
          notifyToast("已定位至蜂群终端", "info");
          return true;
        }
      }
      await openMemberInNewTab({
        name: item.title || String(item.id || "").slice(0, 8),
        conversationId: item.id,
      });
      return true;
    }

    function setCleanupBusy(busy) {
      state.cleanupBusy = Boolean(busy);
      cleanupStaleBtnEl.disabled = state.cleanupBusy;
      if (typeof rootEl.querySelectorAll === "function") {
        for (const btn of rootEl.querySelectorAll(".sw-stale-cta")) {
          btn.disabled = state.cleanupBusy;
        }
      }
      if (state.switcherOpen) renderSwitcherPopover();
    }

    async function cleanupSwarm(swarmId, { mode = "archive", removeLocks = true } = {}) {
      if (state.cleanupBusy) return false;
      const targetId = String(swarmId || "").trim();
      if (!targetId) return false;
      const api = getApi();
      if (!api || typeof api.terminalSwarmCleanupSwarm !== "function") {
        notifyToast("当前环境暂不支持清理接口", "warn");
        return false;
      }
      setCleanupBusy(true);
      try {
        const res = await api.terminalSwarmCleanupSwarm({
          swarmId: targetId,
          mode,
          removeLocks,
        });
        if (state.disposed) return false;
        clearPendingCleanup();
        if (!res || res.ok === false) {
          notifyToast(res?.error || "清理蜂群失败", "warn");
          return false;
        }
        if (res.skippedLive) {
          notifyToast("该蜂群仍在运行中，已跳过清理", "warn");
          return false;
        }
        if (state.manualSwarmId === targetId) {
          state.manualSwarmId = "";
        }
        state.stopConfirmOpen = false;
        renderStopConfirmBar();
        setSwitcherOpen(false);
        notifyToast("已清理该蜂群", "success");
        await startWatch();
        return true;
      } catch (err) {
        if (!state.disposed) notifyToast(err?.message || "清理蜂群失败", "warn");
        return false;
      } finally {
        setCleanupBusy(false);
      }
    }

    async function cleanupAllStale({ dryRun = false, mode = "archive", excludeSwarmIds = [] } = {}) {
      if (state.cleanupBusy) return false;
      const api = getApi();
      if (!api || typeof api.terminalSwarmCleanupStale !== "function") {
        notifyToast("当前环境暂不支持一键清理", "warn");
        return false;
      }
      setCleanupBusy(true);
      try {
        const payload = { dryRun, mode };
        if (Array.isArray(excludeSwarmIds) && excludeSwarmIds.length) {
          payload.excludeSwarmIds = excludeSwarmIds;
        }
        const res = await api.terminalSwarmCleanupStale(payload);
        if (state.disposed) return false;
        clearPendingCleanup();
        setSwitcherOpen(false);
        if (!res || res.ok === false) {
          notifyToast(res?.error || "清理残留蜂群失败", "warn");
          return false;
        }
        const cleaned = Array.isArray(res.cleaned) ? res.cleaned : [];
        const skipped = Array.isArray(res.skipped) ? res.skipped : [];
        if (cleaned.some((c) => c && c.id === state.manualSwarmId)) {
          state.manualSwarmId = "";
        }
        if (cleaned.length > 0) {
          const skipSuffix = skipped.length ? `（跳过 ${skipped.length} 个运行中蜂群）` : "";
          notifyToast(`已清理 ${cleaned.length} 个已完工蜂群${skipSuffix}`, "success");
          await startWatch();
        } else if (skipped.length > 0) {
          notifyToast(`跳过 ${skipped.length} 个运行中蜂群，无需清理`, "info");
        } else {
          notifyToast("当前没有可清理的已完工蜂群", "info");
        }
        return true;
      } catch (err) {
        if (!state.disposed) notifyToast(err?.message || "清理残留蜂群失败", "warn");
        return false;
      } finally {
        setCleanupBusy(false);
      }
    }

    async function dispatchMemberAction(member, action, { model = "", text = "" } = {}) {
      const memberName = typeof member === "string" ? member : String(member?.name || "");
      if (!memberName) return false;
      const snap = currentSnapshot();
      const swarmId = snap?.id || state.watchPayload?.boundSwarmId || "";
      const terminalId = snap?.boundTerminalId || state.context.terminalId || "";
      const fallbackAction = action === "nudge" ? "unblock" : action;
      const fallbackPrompt = buildSteeringPrompt(fallbackAction, { member: memberName, model, text });

      const toastByAction = {
        "switch-model": model ? `已请求切换 @${memberName} 至 ${shortModelName(model)}` : `已发送切换 @${memberName} 模型指令`,
        kill: `已发送移除 @${memberName} 指令`,
        nudge: `已发送催办 @${memberName} 指令`,
        mention: `已发送 @${memberName} 点名指令`,
      };
      const toastLabel = toastByAction[action] || "已发送指令";

      const api = getApi();
      if (api && typeof api.terminalSwarmMemberAction === "function" && swarmId) {
        try {
          const req = { swarmId, memberName, action };
          if (model) req.model = model;
          if (text) req.text = text;
          if (terminalId) req.terminalId = terminalId;
          const res = await api.terminalSwarmMemberAction(req);
          if (state.disposed) return false;
          if (!res || res.ok === false) {
            notifyToast(res?.error || "执行成员操作失败", "warn");
            return false;
          }
          if (res.dispatched) {
            notifyToast(toastLabel, "success");
            return true;
          }
          return sendPromptToPty(res.prompt || fallbackPrompt, { toastLabel });
        } catch {
          // IPC 异常时优雅回退到当前活跃终端
        }
      }
      return sendPromptToPty(fallbackPrompt, { toastLabel });
    }

    async function stopCurrentSwarm(mode = "graceful") {
      const snap = currentSnapshot();
      const swarmId = snap?.id || state.watchPayload?.boundSwarmId || "";
      const terminalId = snap?.boundTerminalId || state.context.terminalId || "";
      state.stopConfirmOpen = false;
      renderStopConfirmBar();

      const api = getApi();
      if (mode === "cleanup") {
        if (api && typeof api.terminalSwarmStopSwarm === "function" && swarmId) {
          if (state.cleanupBusy) return false;
          setCleanupBusy(true);
          try {
            const res = await api.terminalSwarmStopSwarm({ swarmId, mode: "cleanup", terminalId });
            if (state.disposed) return false;
            if (!res || res.ok === false) {
              notifyToast(res?.error || "清理当前蜂群失败", "warn");
              return false;
            }
            if (res.cleanup?.skippedLive) {
              notifyToast("蜂群仍在运行，请先点「结束蜂群」", "warn");
              return false;
            }
            if (state.manualSwarmId === swarmId) state.manualSwarmId = "";
            notifyToast("已清理该蜂群", "success");
            await startWatch();
            return true;
          } catch (err) {
            if (!state.disposed) notifyToast(err?.message || "清理当前蜂群失败", "warn");
            return false;
          } finally {
            setCleanupBusy(false);
          }
        }
        return cleanupSwarm(swarmId);
      }

      const fallbackPrompt = buildSteeringPrompt("finish");
      if (api && typeof api.terminalSwarmStopSwarm === "function" && swarmId) {
        try {
          const res = await api.terminalSwarmStopSwarm({ swarmId, mode: "graceful", terminalId });
          if (state.disposed) return false;
          if (!res || res.ok === false) {
            notifyToast(res?.error || "结束蜂群失败", "warn");
            return false;
          }
          if (res.dispatched) {
            notifyToast("已通知蜂群汇总收尾", "success");
            return true;
          }
          return sendPromptToPty(res.prompt || fallbackPrompt, { toastLabel: "已通知蜂群汇总收尾" });
        } catch {
          // 回退到活跃终端发送
        }
      }
      return sendPromptToPty(fallbackPrompt, { toastLabel: "已通知蜂群汇总收尾" });
    }

    function triggerAlertRecovery(alert) {
      const snap = currentSnapshot();
      const memberObj = snap?.members?.find((m) => m.name === alert.member) || { name: alert.member };
      if (alert.kind === "stuck") {
        dispatchMemberAction(memberObj, "nudge");
        return;
      }
      const fallbackModel = pickFallbackModel(memberObj?.model || "", state.env.models);
      dispatchMemberAction(memberObj, "switch-model", { model: fallbackModel });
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

    function getSwarmItems() {
      const list = Array.isArray(state.watchPayload?.list) ? state.watchPayload.list : [];
      const snap = currentSnapshot();
      if (list.length) return list;
      if (!snap) return [];
      return [{
        id: snap.id,
        title: snap.title,
        active: Boolean(snap.active),
        lifecycle: snap.lifecycle || (state.summary.hasActive ? "active" : "finished"),
        cleanable: Boolean(snap.cleanable),
        cleanableReason: snap.cleanableReason || "",
        boundTerminalId: snap.boundTerminalId || null,
        workingCount: state.summary.workingCount,
        memberCount: state.summary.totalMembers,
      }];
    }

    function renderSwitcherPopover() {
      clearNode(switcherPopoverEl);
      if (!state.switcherOpen) return;

      const items = getSwarmItems();
      const snap = currentSnapshot();
      const boundId = state.watchPayload?.boundSwarmId || snap?.id || "";
      const cleanableCount = state.summary.cleanableCount || 0;

      const listEl = el(doc, "div", { className: "sw-switcher-list" });
      if (!items.length) {
        listEl.appendChild(el(doc, "div", { className: "sw-switcher-empty", textContent: "暂无蜂群会话" }));
      } else {
        for (const item of items) {
          const isCurrent = Boolean(boundId && item.id === boundId);
          const isActive = Boolean(item.active && item.lifecycle !== "finished" && item.lifecycle !== "stale");
          const isCleanable = Boolean(item.cleanable);
          const isConfirming = state.pendingCleanupSwarmId === item.id;

          const dotClass = isActive
            ? "is-running"
            : (isCleanable ? "is-warn" : "is-ended");
          const tagText = isActive
            ? `运行中 ${item.workingCount || 0}/${item.memberCount || 0}`
            : (isCleanable ? "已完工" : "已结束");
          const tagClass = isActive ? "is-running" : (isCleanable ? "is-warn" : "is-ended");

          const actChildren = [];
          if (isActive) {
            const jumpBtn = el(doc, "button", {
              type: "button",
              className: "sw-mini-btn is-accent",
              textContent: "跳终端",
              dataset: { swAction: "jump-terminal" },
            });
            jumpBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              jumpToSwarmTerminal(item);
            });
            actChildren.push(jumpBtn);
          } else if (isCleanable) {
            if (isConfirming) {
              const confirmBtn = el(doc, "button", {
                type: "button",
                className: "sw-mini-btn is-danger-solid",
                textContent: "确认清理?",
                disabled: state.cleanupBusy,
                dataset: { swAction: "cleanup-confirm" },
              });
              confirmBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                cleanupSwarm(item.id, { mode: "archive", removeLocks: true });
              });
              const cancelBtn = el(doc, "button", {
                type: "button",
                className: "sw-mini-btn",
                textContent: "取消",
                dataset: { swAction: "cleanup-cancel" },
              });
              cancelBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                clearPendingCleanup();
                renderSwitcherPopover();
              });
              actChildren.push(confirmBtn, cancelBtn);
            } else {
              const cleanBtn = el(doc, "button", {
                type: "button",
                className: "sw-mini-btn is-warn",
                textContent: "清理",
                dataset: { swAction: "cleanup" },
              });
              cleanBtn.addEventListener("click", (ev) => {
                ev.stopPropagation();
                armPendingCleanup(item.id);
              });
              actChildren.push(cleanBtn);
            }
          }

          const row = el(doc, "div", {
            className: `sw-switcher-item${isCurrent ? " is-current" : ""}${isCleanable ? " is-cleanable" : ""}`,
            role: "option",
            "aria-selected": isCurrent ? "true" : "false",
            dataset: { swarmId: item.id },
          }, [
            el(doc, "span", { className: `sw-switcher-dot ${dotClass}` }),
            el(doc, "div", { className: "sw-switcher-item-main" }, [
              el(doc, "div", {
                className: "sw-switcher-item-title",
                textContent: item.title || String(item.id || "").slice(0, 8),
                title: item.title || item.id,
              }),
              el(doc, "span", { className: `sw-switcher-tag ${tagClass}`, textContent: tagText }),
            ]),
            actChildren.length ? el(doc, "div", { className: "sw-switcher-item-acts" }, actChildren) : null,
          ]);

          row.addEventListener("click", () => {
            state.manualSwarmId = item.id || "";
            setSwitcherOpen(false);
            startWatch();
          });
          listEl.appendChild(row);
        }
      }
      switcherPopoverEl.appendChild(listEl);

      // Popover Footer: only show 清理全部残留 (N) when cleanableCount > 0, plus + 新建蜂群
      const footerChildren = [];
      if (cleanableCount > 0) {
        const cleanAllBtn = el(doc, "button", {
          type: "button",
          className: "sw-btn-xs is-warn",
          textContent: `清理全部残留 (${cleanableCount})`,
          disabled: state.cleanupBusy,
          dataset: { swAction: "cleanup-all" },
        });
        cleanAllBtn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          cleanupAllStale();
        });
        footerChildren.push(cleanAllBtn);
      }
      const newSwarmBtn = el(doc, "button", {
        type: "button",
        className: "sw-btn-xs",
        textContent: "+ 新建蜂群",
        dataset: { swAction: "new-swarm" },
      });
      newSwarmBtn.addEventListener("click", (ev) => {
        ev.stopPropagation();
        setSwitcherOpen(false);
        openLauncher();
      });
      footerChildren.push(newSwarmBtn);
      switcherPopoverEl.appendChild(el(doc, "div", { className: "sw-switcher-footer" }, footerChildren));
    }

    function renderStopConfirmBar() {
      const snap = currentSnapshot();
      const shouldShow = Boolean(state.stopConfirmOpen && snap);
      stopSwarmBtnEl.classList.toggle("is-active", shouldShow);
      stopConfirmEl.classList.toggle("hidden", !shouldShow);
      clearNode(stopConfirmEl);
      if (!shouldShow) return;

      const isStale = Boolean(snap.cleanable || !state.summary.hasActive);
      const labelText = isStale ? "清理该蜂群？" : "停止当前蜂群？";

      const actionBtns = [];
      if (isStale) {
        const cleanBtn = el(doc, "button", {
          type: "button",
          className: "sw-btn-xs is-danger-solid",
          textContent: "清理",
          dataset: { stopMode: "cleanup" },
        });
        cleanBtn.addEventListener("click", () => stopCurrentSwarm("cleanup"));
        actionBtns.push(cleanBtn);
      } else {
        const gracefulBtn = el(doc, "button", {
          type: "button",
          className: "sw-btn-xs is-danger-solid",
          textContent: "结束蜂群",
          dataset: { stopMode: "graceful" },
        });
        gracefulBtn.addEventListener("click", () => stopCurrentSwarm("graceful"));
        actionBtns.push(gracefulBtn);
      }

      const cancelBtn = el(doc, "button", {
        type: "button",
        className: "sw-btn-xs",
        textContent: "取消",
        dataset: { stopMode: "cancel" },
      });
      cancelBtn.addEventListener("click", () => {
        state.stopConfirmOpen = false;
        renderStopConfirmBar();
      });
      actionBtns.push(cancelBtn);

      stopConfirmEl.appendChild(el(doc, "span", { className: "sw-stop-confirm-text", textContent: labelText }));
      stopConfirmEl.appendChild(el(doc, "div", { className: "sw-stop-confirm-acts" }, actionBtns));
    }

    function renderSteeringBar() {
      const snap = currentSnapshot();
      const hasAlert = Boolean(
        state.summary.alertCount > 0
        || (Array.isArray(snap?.members) && snap.members.some((m) => m && (m.alert || m.state === "stuck")))
      );
      steerUnblockBtn.classList.toggle("hidden", !hasAlert);
      steerInputEl.placeholder = state.selectedMember
        ? `@${state.selectedMember} 输入指令 (Enter 发送)...`
        : "输入指令发送给蜂群 (Enter 发送)...";
    }

    function renderHeader() {
      const items = getSwarmItems();
      const snap = currentSnapshot();
      const boundId = state.watchPayload?.boundSwarmId || snap?.id || "";
      const bindingSource = state.watchPayload?.bindingSource || "none";
      const cleanableCount = state.summary.cleanableCount || 0;

      // Custom switcher button state
      const activeItem = items.find((it) => it.id === boundId) || items[0] || null;
      switcherDotEl.className = "sw-switcher-dot";
      if (!activeItem && !snap) {
        switcherTitleEl.textContent = "Antigravity 蜂群（暂无会话）";
        switcherCountEl.textContent = "";
        switcherBtnEl.disabled = true;
        if (state.switcherOpen) setSwitcherOpen(false);
      } else {
        switcherBtnEl.disabled = false;
        const title = snap?.title || activeItem?.title || String(boundId || "").slice(0, 8) || "Antigravity 蜂群";
        const isCurrentActive = Boolean(state.summary.hasActive);
        const isCurrentCleanable = Boolean(snap?.cleanable || activeItem?.cleanable);
        switcherDotEl.classList.add(isCurrentActive ? "is-running" : (isCurrentCleanable ? "is-warn" : "is-ended"));
        switcherTitleEl.textContent = title;
        switcherTitleEl.title = title;
        switcherCountEl.textContent = isCurrentActive
          ? `${state.summary.workingCount}/${state.summary.totalMembers}`
          : (isCurrentCleanable ? "已完工" : "已结束");
      }

      if (state.switcherOpen) renderSwitcherPopover();

      // 状态 pill
      statusPillEl.className = "sw-status-pill";
      if (!snap) {
        statusTextEl.textContent = "待命";
      } else if (state.summary.alertCount > 0) {
        statusPillEl.classList.add("is-alert");
        statusTextEl.textContent = `告警 ${state.summary.alertCount}`;
      } else if (state.summary.hasActive && state.summary.workingCount > 0) {
        statusPillEl.classList.add("is-running");
        statusTextEl.textContent = "运行中";
      } else if (state.summary.hasActive && state.summary.waitingCount > 0) {
        statusPillEl.classList.add("is-waiting");
        statusTextEl.textContent = "待命";
      } else if (snap.cleanable) {
        statusPillEl.classList.add("is-alert");
        statusTextEl.textContent = "已完工";
      } else {
        statusPillEl.classList.add("is-ended");
        statusTextEl.textContent = "已结束";
      }

      // Header Row 2: 清理残留 (N) only when cleanableCount > 0; 停止 only when current swarm is active
      cleanupStaleBtnEl.classList.toggle("hidden", cleanableCount <= 0);
      if (cleanableCount > 0) {
        cleanupStaleBtnEl.textContent = `清理残留 (${cleanableCount})`;
      }
      const canStop = Boolean(snap && state.summary.hasActive);
      stopSwarmBtnEl.classList.toggle("hidden", !canStop);
      if (!canStop && state.stopConfirmOpen) {
        state.stopConfirmOpen = false;
      }
      renderStopConfirmBar();

      // 绑定来源标记
      const sourceLabels = {
        pid: "已绑定",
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
      renderSteeringBar();
    }

    function renderAlertBanners(targetEl) {
      const snap = currentSnapshot();
      const alerts = Array.isArray(snap?.alerts) ? snap.alerts : [];
      const cleanableCount = state.summary.cleanableCount || 0;
      const isViewingCleanable = Boolean(snap && snap.cleanable);
      const showStaleStrip = isViewingCleanable || cleanableCount > 0;

      clearNode(targetEl);
      if (!alerts.length && !showStaleStrip) {
        targetEl.classList.add("hidden");
        return;
      }
      targetEl.classList.remove("hidden");

      // 1. Slim 1-line stale / finished notice (no jargon, no tall card)
      if (showStaleStrip) {
        const text = isViewingCleanable
          ? describeCleanableReason(snap)
          : `有 ${cleanableCount} 个已完工蜂群可清理`;
        const cleanCta = el(doc, "button", {
          type: "button",
          className: "sw-stale-cta",
          textContent: "一键清理",
          disabled: state.cleanupBusy,
          dataset: { staleAction: isViewingCleanable ? "cleanup-current" : "cleanup-all" },
        });
        cleanCta.addEventListener("click", () => {
          if (isViewingCleanable) cleanupSwarm(snap.id, { mode: "archive", removeLocks: true });
          else cleanupAllStale();
        });
        targetEl.appendChild(el(doc, "div", {
          className: `sw-stale-banner${isViewingCleanable ? " is-current-cleanable" : " is-summary"}`,
        }, [
          el(doc, "span", { className: "sw-stale-dot" }),
          el(doc, "span", { className: "sw-stale-text", textContent: text }),
          cleanCta,
        ]));
      }

      // 2. Active member alerts (quota / stuck / error)
      const nowMs = Date.now();
      for (const alert of alerts) {
        const isError = alert.kind === "error";
        const memberObj = snap?.members?.find((m) => m.name === alert.member) || null;
        const fallbackModel = pickFallbackModel(memberObj?.model || "", state.env.models);
        const age = alert.since ? formatDurationShort(nowMs - Number(alert.since)) : "";

        const titleText = alert.kind === "quota"
          ? `${alert.member} 配额受限`
          : alert.kind === "stuck"
            ? `${alert.member} 长时间无进展`
            : `${alert.member} 执行异常`;

        const subParts = [];
        if (age) subParts.push(`已持续 ${age}`);
        if (alert.kind === "stuck") {
          subParts.push(alert.message || "超过 10 分钟未更新");
        } else {
          subParts.push(`可切换至 ${shortModelName(fallbackModel)} 恢复`);
        }

        const ctaBtn = el(doc, "button", {
          type: "button",
          className: "sw-alert-cta",
          textContent: alert.kind === "stuck" ? "催办" : "切模型恢复",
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
            renderSteeringBar();
            renderOverview();
            if (typeof overviewRosterEl.querySelector === "function") {
              const targetCard = overviewRosterEl.querySelector(`[data-member="${node.name}"]`);
              if (targetCard && typeof targetCard.scrollIntoView === "function") {
                targetCard.scrollIntoView({ behavior: "smooth", block: "nearest" });
              }
            }
          }
        });
        nodesGroup.appendChild(g);
      }
      svg.appendChild(nodesGroup);

      svg.addEventListener("click", () => {
        if (state.selectedMember) {
          state.selectedMember = "";
          renderSteeringBar();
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

      // 3. Calm Member Roster Cards (progressive disclosure: clickable model pill + max 2 primary btns + ··· menu)
      const sortedMembers = sortMembersForRoster(snap.members || []);
      const rosterHeadHint = state.selectedMember
        ? `已选中 ${state.selectedMember}（再点打开消息板）`
        : "点击模型可切换";
      const rosterSection = el(doc, "div", { className: "sw-roster" }, [
        el(doc, "div", { className: "sw-section-head" }, [
          el(doc, "span", { className: "sw-section-title", textContent: `成员 (${sortedMembers.length})` }),
          el(doc, "span", { className: "sw-section-hint", textContent: rosterHeadHint }),
        ]),
      ]);

      for (const m of sortedMembers) {
        const isKilled = m.state === "killed";
        const isCoordinator = m.role === "coordinator";
        const isAlerted = Boolean(m.alert || m.state === "stuck");
        const isConfirmingKill = state.pendingKillMember === m.name;
        const isModelOpen = state.memberModelPopover === m.name && !isKilled;
        const isMenuOpen = state.memberMenuOpen === m.name;

        const cardClasses = ["sw-member-card"];
        if (isKilled) cardClasses.push("is-killed");
        else if (m.alert) cardClasses.push(m.alert.kind === "error" ? "is-error" : "is-alert");
        else if (m.state === "working") cardClasses.push("is-working");
        if (state.selectedMember === m.name) cardClasses.push("is-selected");
        if (isModelOpen || isMenuOpen) cardClasses.push("has-popover-open");

        const topRowChildren = [
          el(doc, "span", { className: "sw-member-dot" }),
          el(doc, "span", { className: "sw-member-name", textContent: m.name, title: m.name }),
        ];

        // Clickable model pill (opens inline model picker popover; no separate "切模型" button)
        if (m.model) {
          const pillClasses = ["sw-pill", "is-model"];
          if (!isKilled) pillClasses.push("is-clickable");
          if (m.alert && (m.alert.kind === "quota" || m.alert.kind === "error")) pillClasses.push("is-alert-ring");
          if (isModelOpen) pillClasses.push("is-open");
          const modelBtn = el(doc, "button", {
            type: "button",
            className: pillClasses.join(" "),
            textContent: isKilled ? shortModelName(m.model) : `${shortModelName(m.model)} ▾`,
            title: isKilled ? m.model : `${m.model}（点击切换模型）`,
            disabled: isKilled,
            "aria-expanded": isModelOpen ? "true" : "false",
            dataset: { memberAction: "pick-model" },
          });
          modelBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.memberMenuOpen = "";
            state.memberModelPopover = state.memberModelPopover === m.name ? "" : m.name;
            renderOverview();
          });
          topRowChildren.push(modelBtn);
        } else if (m.role) {
          topRowChildren.push(el(doc, "span", { className: "sw-pill is-role", textContent: m.role }));
        }

        // Bare-minimum visible action cluster: inline 2-step kill confirm OR [催办(alert only), 日志, ···]
        const actChildren = [];
        if (isConfirmingKill) {
          const confirmKillBtn = el(doc, "button", {
            type: "button",
            className: "sw-mini-btn is-danger-solid",
            textContent: "确认移除",
            dataset: { memberAction: "kill-confirm" },
          });
          confirmKillBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            clearPendingKill();
            dispatchMemberAction(m, "kill");
            renderOverview();
          });
          const cancelKillBtn = el(doc, "button", {
            type: "button",
            className: "sw-mini-btn",
            textContent: "取消",
            dataset: { memberAction: "kill-cancel" },
          });
          cancelKillBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            clearPendingKill();
            renderOverview();
          });
          actChildren.push(confirmKillBtn, cancelKillBtn);
        } else {
          if (isAlerted && !isKilled) {
            const nudgeBtn = el(doc, "button", {
              type: "button",
              className: "sw-mini-btn is-warn",
              textContent: "催办",
              dataset: { memberAction: "nudge" },
            });
            nudgeBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              dispatchMemberAction(m, "nudge");
            });
            actChildren.push(nudgeBtn);
          }

          const logBtn = el(doc, "button", {
            type: "button",
            className: "sw-mini-btn",
            textContent: "日志",
            dataset: { memberAction: "transcript" },
          });
          logBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            loadTranscript(m.name, m.conversationId);
          });
          actChildren.push(logBtn);

          // Compact ··· progressive menu (@点名 / 打开终端 / 移除)
          const moreBtn = el(doc, "button", {
            type: "button",
            className: `sw-mini-btn is-more${isMenuOpen ? " is-active" : ""}`,
            textContent: "···",
            title: "更多操作",
            "aria-label": `${m.name} 更多操作`,
            "aria-haspopup": "menu",
            "aria-expanded": isMenuOpen ? "true" : "false",
            dataset: { memberAction: "more" },
          });
          moreBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.memberModelPopover = "";
            state.memberMenuOpen = state.memberMenuOpen === m.name ? "" : m.name;
            renderOverview();
          });

          const menuWrapChildren = [moreBtn];
          if (isMenuOpen) {
            const menuItems = [];
            if (!isKilled) {
              const mentionItem = el(doc, "button", {
                type: "button",
                className: "sw-member-menu-item",
                role: "menuitem",
                textContent: "@点名",
                dataset: { memberAction: "mention" },
              });
              mentionItem.addEventListener("click", (ev) => {
                ev.stopPropagation();
                prefillMention(m.name);
              });
              menuItems.push(mentionItem);
            }
            if (!isAlerted && !isKilled && !isCoordinator) {
              const menuNudgeItem = el(doc, "button", {
                type: "button",
                className: "sw-member-menu-item",
                role: "menuitem",
                textContent: "催办",
                dataset: { memberAction: "nudge" },
              });
              menuNudgeItem.addEventListener("click", (ev) => {
                ev.stopPropagation();
                state.memberMenuOpen = "";
                dispatchMemberAction(m, "nudge");
                renderOverview();
              });
              menuItems.push(menuNudgeItem);
            }
            const termItem = el(doc, "button", {
              type: "button",
              className: "sw-member-menu-item",
              role: "menuitem",
              textContent: "打开终端",
              dataset: { memberAction: "terminal" },
            });
            termItem.addEventListener("click", (ev) => {
              ev.stopPropagation();
              state.memberMenuOpen = "";
              focusOrOpenMemberTerminal(m);
              renderOverview();
            });
            menuItems.push(termItem);

            if (!isCoordinator && !isKilled) {
              const killItem = el(doc, "button", {
                type: "button",
                className: "sw-member-menu-item is-danger",
                role: "menuitem",
                textContent: "移除",
                dataset: { memberAction: "kill" },
              });
              killItem.addEventListener("click", (ev) => {
                ev.stopPropagation();
                armPendingKill(m.name);
              });
              menuItems.push(killItem);
            }

            const menuEl = el(doc, "div", { className: "sw-member-menu", role: "menu" }, menuItems);
            menuEl.addEventListener("click", (ev) => ev.stopPropagation());
            menuWrapChildren.push(menuEl);
          }

          actChildren.push(el(doc, "div", { className: "sw-member-more-wrap" }, menuWrapChildren));
        }

        topRowChildren.push(el(doc, "div", { className: "sw-member-acts" }, actChildren));

        const activityText = m.alert
          ? m.alert.message
          : (m.activity || (m.state === "waiting"
            ? `等待消息${m.lastReadSeq ? ` (#${m.lastReadSeq})` : ""}`
            : (isKilled ? "已移除" : "就绪")));

        const statsText = `step ${m.stepCount || 0} · ${m.postCount || 0} posts`;
        const cardChildren = [
          el(doc, "div", { className: "sw-member-top" }, topRowChildren),
          el(doc, "div", { className: "sw-member-bottom" }, [
            el(doc, "span", { className: "sw-member-activity", textContent: activityText, title: activityText }),
            el(doc, "span", { className: "sw-member-stats", textContent: statsText }),
          ]),
        ];

        // Inline Model Picker Popover (anchored cleanly inside card below content)
        if (isModelOpen) {
          const isQuotaAlert = Boolean(m.alert && (m.alert.kind === "quota" || m.alert.kind === "error"));
          const pickerModels = sortModelsForPicker(state.env.models, m.model || "", isQuotaAlert);
          const closeModelBtn = el(doc, "button", {
            type: "button",
            className: "sw-model-popover-close",
            textContent: "关闭",
          });
          closeModelBtn.addEventListener("click", (ev) => {
            ev.stopPropagation();
            state.memberModelPopover = "";
            renderOverview();
          });

          const popoverChildren = [
            el(doc, "div", { className: "sw-model-popover-head" }, [
              el(doc, "span", {
                className: "sw-model-popover-title",
                textContent: isQuotaAlert ? `切换 ${m.name} 模型并恢复` : `切换 ${m.name} 模型`,
              }),
              closeModelBtn,
            ]),
          ];

          for (const opt of pickerModels) {
            const optClasses = ["sw-model-opt"];
            if (opt.recommended) optClasses.push("is-recommended");
            if (opt.isCurrent) optClasses.push("is-current");
            const optChildren = [
              el(doc, "span", { className: "sw-model-opt-name", textContent: opt.name }),
            ];
            if (opt.badge) {
              optChildren.push(el(doc, "span", {
                className: `sw-model-badge is-${opt.badgeKind}`,
                textContent: opt.badge,
              }));
            }
            const optBtn = el(doc, "button", {
              type: "button",
              className: optClasses.join(" "),
              disabled: opt.isCurrent,
              dataset: { modelId: opt.id },
            }, optChildren);
            optBtn.addEventListener("click", (ev) => {
              ev.stopPropagation();
              state.memberModelPopover = "";
              dispatchMemberAction(m, "switch-model", { model: opt.id });
              renderOverview();
            });
            popoverChildren.push(optBtn);
          }

          const popoverEl = el(doc, "div", { className: "sw-model-popover" }, popoverChildren);
          popoverEl.addEventListener("click", (ev) => ev.stopPropagation());
          cardChildren.push(popoverEl);
        }

        const card = el(doc, "div", { className: cardClasses.join(" "), dataset: { member: m.name } }, cardChildren);

        card.addEventListener("click", () => {
          state.selectedMember = m.name;
          state.boardFilter.member = m.name;
          renderSteeringBar();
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
        cleanableCount: getCleanableCount(payload),
      };
      state.summary = extractSwarmSummary(state.watchPayload);

      const snap = state.watchPayload.snapshot;
      const nextHeadSeq = Number(snap?.headSeq) || 0;
      state.lastHeadSeq = nextHeadSeq;

      if (snap && snap.id && prevBoundId !== snap.id) {
        state.selectedMember = "";
        state.memberModelPopover = "";
        state.memberMenuOpen = "";
        state.stopConfirmOpen = false;
        clearPendingKill();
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
        if (state.memberModelPopover) renderOverview();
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
      const isWide = width >= 480;
      rootEl.classList.toggle("is-narrow", width < 360);
      rootEl.classList.toggle("is-wide", isWide);
      tuiBtnEl.textContent = isWide ? "TUI 看板 (Alt+S)" : "TUI";
      if (wasWide !== isWide && currentSnapshot()) {
        renderOverview();
      }
    }

    // ------------------------------------------------------------------------
    // 事件绑定
    // ------------------------------------------------------------------------

    switcherBtnEl.addEventListener("click", (ev) => {
      ev.stopPropagation();
      if (switcherBtnEl.disabled) return;
      setSwitcherOpen(!state.switcherOpen);
    });

    cleanupStaleBtnEl.addEventListener("click", () => {
      cleanupAllStale();
    });

    stopSwarmBtnEl.addEventListener("click", () => {
      state.stopConfirmOpen = !state.stopConfirmOpen;
      renderStopConfirmBar();
    });

    refreshBtnEl.addEventListener("click", () => {
      refresh().then(() => {
        notifyToast("已刷新蜂群状态", "info");
      });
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
      sendPromptToPty(buildSteeringPrompt("status"), { toastLabel: "已发送状态查询" });
    });
    steerCleanupIdleBtn.addEventListener("click", () => {
      sendPromptToPty(buildSteeringPrompt("cleanup-idle"), { toastLabel: "已发送清理空闲成员指令" });
    });
    steerUnblockBtn.addEventListener("click", () => {
      const snap = currentSnapshot();
      const firstAlert = snap?.alerts?.[0]?.member || "";
      if (firstAlert) {
        dispatchMemberAction({ name: firstAlert }, "nudge");
      } else {
        sendPromptToPty(buildSteeringPrompt("unblock"), { toastLabel: "已发送催办指令" });
      }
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
      if (ev.key !== "Escape") return;
      if (state.transcript.open) {
        ev.preventDefault();
        closeTranscript();
      } else if (state.switcherOpen) {
        ev.preventDefault();
        setSwitcherOpen(false);
      } else if (state.memberMenuOpen) {
        ev.preventDefault();
        state.memberMenuOpen = "";
        renderOverview();
      } else if (state.memberModelPopover) {
        ev.preventDefault();
        state.memberModelPopover = "";
        renderOverview();
      } else if (state.stopConfirmOpen) {
        ev.preventDefault();
        state.stopConfirmOpen = false;
        renderStopConfirmBar();
      }
    });

    function hasAncestorClass(target, className) {
      let cur = target || null;
      while (cur) {
        if (cur.classList && typeof cur.classList.contains === "function" && cur.classList.contains(className)) {
          return true;
        }
        cur = cur.parentNode || null;
      }
      return false;
    }

    const handleDocClick = (ev) => {
      if (state.disposed) return;
      const target = ev?.target || null;
      if (state.switcherOpen && !isNodeInside(switcherWrapEl, target)) {
        setSwitcherOpen(false);
      }
      if (state.memberMenuOpen && !hasAncestorClass(target, "sw-member-more-wrap")) {
        state.memberMenuOpen = "";
        renderOverview();
      }
    };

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

      if (!state.docClickListener && typeof doc.addEventListener === "function") {
        state.docClickListener = handleDocClick;
        doc.addEventListener("click", handleDocClick);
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
      if (state.docClickListener && typeof doc.removeEventListener === "function") {
        doc.removeEventListener("click", state.docClickListener);
        state.docClickListener = null;
      }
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
      clearPendingCleanup();
      clearPendingKill();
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
    describeCleanableReason,
    getCleanableCount,
    sortModelsForPicker,
    pickFallbackModel,
    filterBoardMessages,
    formatQuotaSummary,
    extractSwarmSummary,
    createController,
  };
});
