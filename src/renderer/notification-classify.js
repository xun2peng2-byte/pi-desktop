"use strict";

// ---------------------------------------------------------------------------
// 通知分级：决定一条用户可见消息是「只弹 toast 的操作反馈」还是「值得进
// 通知中心、甚至值得发系统通知的事」。
//
//   transient —— 已复制/已保存/已切换…：只弹 toast，不进历史、不打扰。
//   alert     —— 错误与需要人工处理的警告：进历史，点开看详情。
//   task      —— 某个会话跑完一轮：进历史、点击一键跳到该会话。
//
// 纯函数，无 DOM 依赖，便于单测（见 test/notification-center.test.js）。
// ---------------------------------------------------------------------------

globalThis.PiNotifications = (function createNotificationsModule() {
  const LEVEL_LABEL = { info: "完成", success: "完成", warning: "警告", error: "错误" };
  const SYSTEM_MIN_MS = 1000;

  /** 操作反馈的完整文案（与调用点字面量保持一致）→ 一律不入历史。 */
  const TRANSIENT_MESSAGES = new Set([
    "已复制",
    "已复制到剪贴板",
    "已保存",
    "已删除",
    "已更新",
    "已切换",
    "已导出",
    "已重置为默认提示词",
  ]);

  /** 操作反馈的文案前缀 → 一律不入历史。 */
  const TRANSIENT_PREFIXES = [
    "已复制",
    "已保存",
    "已删除",
    "已切换",
    "已导出",
    "已导入",
    "已加入",
    "已引用",
    "已勾选",
    "已粘贴",
    "已提交",
    "已回滚",
    "已丢弃",
    "已重置",
    "已载入",
    "已拉取",
    "已推送",
    "已检出",
    "已创建",
    "已更新",
    "已合并",
    "已重命名",
    "已是最新",
    "正在",
  ];

  /** 时间戳 → "刚刚 / 12 分钟前 / 3 小时前 / 5 天前"。 */
  function relativeTime(t, now = Date.now()) {
    const ms = Number.isFinite(t) ? now - t : 0;
    if (!Number.isFinite(ms) || ms < 0) return "刚刚";
    const sec = Math.floor(ms / 1000);
    if (sec < 45) return "刚刚";
    const min = Math.floor(sec / 60);
    if (min < 1) return "刚刚";
    if (min < 60) return `${min} 分钟前`;
    const hour = Math.floor(min / 60);
    if (hour < 24) return `${hour} 小时前`;
    const day = Math.floor(hour / 24);
    if (day < 30) return `${day} 天前`;
    return `${Math.floor(day / 30)} 个月前`;
  }

  /** 运行时长 → "42 秒 / 3 分 20 秒 / 1 小时 4 分"。 */
  function formatDuration(ms) {
    const total = Math.max(0, Math.round((Number.isFinite(ms) ? ms : 0) / 1000));
    if (total < 60) return `${total} 秒`;
    const min = Math.floor(total / 60);
    const sec = total % 60;
    if (min < 60) return sec ? `${min} 分 ${sec} 秒` : `${min} 分`;
    const hour = Math.floor(min / 60);
    const rest = min % 60;
    return rest ? `${hour} 小时 ${rest} 分` : `${hour} 小时`;
  }

  /**
   * 业务事件 → 通知规则。
   * 返回 { kind, level }；kind === "transient" 表示只弹 toast。
   */
  function classify({ kind, level, message } = {}) {
    const severity = level === "error" || level === "warning" ? level : level === "success" ? "success" : "info";
    // 任务条目永远进通知中心，但级别要跟着真实结果走：失败就是失败，不能一律标成完成。
    if (kind === "task") return { kind: "task", level: severity === "error" || severity === "warning" ? severity : "success" };
    const text = String(message == null ? "" : message).trim();
    if (severity === "info" || severity === "success") return { kind: "transient", level: severity };
    if (TRANSIENT_MESSAGES.has(text)) return { kind: "transient", level: severity };
    for (const prefix of TRANSIENT_PREFIXES) {
      if (text.startsWith(prefix)) return { kind: "transient", level: severity };
    }
    return { kind: "alert", level: severity };
  }

  /**
   * 任务完成卡片：标题 + 副标题 + 是否发系统通知。
   * ctx: { sessionTitle, aborted, error, durationMs, preview }
   */
  function taskCard(ctx = {}) {
    const title = typeof ctx.sessionTitle === "string" && ctx.sessionTitle.trim() ? ctx.sessionTitle.trim() : "会话";
    const failed = !!ctx.error;
    const aborted = !failed && !!ctx.aborted;
    const seconds = Number.isFinite(ctx.durationMs) ? ctx.durationMs / 1000 : 0;
    const header = failed ? `「${title}」运行失败` : aborted ? `「${title}」已中断` : `「${title}」已完成`;
    // error 只表达「这一轮失败了」；只有真的是文字原因时才拼进副标题（布尔 true 不渲染成 "true"）。
    const failureReason = typeof ctx.error === "string" ? ctx.error.trim() : "";
    const parts = [];
    if (!failed && !aborted && seconds >= SYSTEM_MIN_MS / 1000) parts.push(`耗时 ${formatDuration(ctx.durationMs)}`);
    if (failed && failureReason) parts.push(failureReason);
    const preview = typeof ctx.preview === "string" ? ctx.preview.replace(/\s+/g, " ").trim() : "";
    if (preview) parts.push(preview.length > 80 ? `${preview.slice(0, 80)}…` : preview);
    return {
      header,
      body: parts.join(" · "),
      level: failed ? "error" : aborted ? "warning" : "success",
      system: !failed && !aborted,
    };
  }

  /** badge 文案：1..99 显示数字，更多显示 99+。 */
  function badgeText(count) {
    const value = Number.isFinite(count) && count > 0 ? Math.floor(count) : 0;
    if (!value) return "";
    return value > 99 ? "99+" : String(value);
  }

  /** 条目类型标签：任务显示完成/失败/中断，警报显示警告/错误。 */
  function kindLabel({ kind, level } = {}) {
    if (kind === "task") return level === "error" ? "失败" : level === "warning" ? "中断" : "完成";
    return LEVEL_LABEL[level] || "通知";
  }

  /** 面板条目副标题：会话名 + 相对时间（没有会话名就只显示时间）。 */
  function itemSubtitle(item = {}, now = Date.now()) {
    const time = relativeTime(item.t, now);
    const title = typeof item.sessionTitle === "string" && item.sessionTitle ? item.sessionTitle : "";
    const isDefault = !title || title === "会话" || title === "未命名会话";
    return isDefault ? time : `${title} · ${time}`;
  }

  return {
    classify,
    taskCard,
    badgeText,
    kindLabel,
    itemSubtitle,
    relativeTime,
    formatDuration,
    TRANSIENT_PREFIXES,
    TRANSIENT_MESSAGES,
  };
})();
