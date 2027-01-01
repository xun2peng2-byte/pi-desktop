package cn.pidesktop.remote;

import org.json.JSONObject;

import java.util.List;

/** Decides when a local draft can be submitted without changing which turn it targets. */
final class ComposerActions {
    enum PrimaryAction { SEND_DISABLED, SEND_READY, STOP, STOPPING }

    record SlashCommand(String command, String description) {}

    private static final List<SlashCommand> SLASH_COMMANDS = List.of(
            new SlashCommand("/review", "审查当前代码变更与潜在风险"),
            new SlashCommand("/test", "运行项目测试并分析失败结果"),
            new SlashCommand("/plan", "先制定实施计划再执行修改"),
            new SlashCommand("/compact", "压缩当前上下文释放对话窗口"),
            new SlashCommand("/fast", "切换极速输出模式（Codex）")
    );

    private ComposerActions() {}

    static List<SlashCommand> slashCommands() { return SLASH_COMMANDS; }

    /** Text and attachments both count as content. Older hosts accept only text during a turn. */
    static boolean canSend(Conversation session, boolean hasText, boolean hasAttachments) {
        if (!session.ready || !session.approvals.isEmpty() || !(hasText || hasAttachments)) return false;
        return !hasAttachments || !session.running || session.steerAttachments;
    }

    /** Check the initial action again after transfer. Never silently turn a steer into a new prompt. */
    static boolean canFinishUpload(Conversation session, String action) {
        return session.fileUploads && session.running == "steer".equals(action) && canSend(session, false, true);
    }

    /** Computes the primary circular Send <-> Stop morph button state. */
    static PrimaryAction primaryAction(Conversation session, boolean usable, boolean unstarted,
                                       boolean busy, boolean aborting, boolean hasText,
                                       boolean hasAttachments, boolean toolBlocked) {
        if ((session.running || session.queue.hasActive()) && usable && session.ready) {
            return aborting ? PrimaryAction.STOPPING : PrimaryAction.STOP;
        }
        boolean sendable;
        if (session.start != null && !session.ready) {
            sendable = usable && unstarted && (hasText || hasAttachments);
        } else if (!usable || busy || toolBlocked) {
            sendable = false;
        } else {
            sendable = canSend(session, hasText, hasAttachments);
        }
        return sendable ? PrimaryAction.SEND_READY : PrimaryAction.SEND_DISABLED;
    }

    /** Whether a secondary mid-turn steer/queue send button should appear alongside Stop. */
    static boolean canSteer(Conversation session, boolean usable, boolean busy,
                            boolean hasText, boolean hasAttachments, boolean toolBlocked) {
        if (!(session.running || session.queue.hasActive())) return false;
        if (!usable || !session.ready || busy || toolBlocked) return false;
        return canSend(session, hasText, hasAttachments);
    }

    /** Extract protocol disposition ("handled", "deduplicated", "queued", etc.) from command_result. */
    static String dispositionOf(JSONObject commandResult) {
        if (commandResult == null) return "";
        JSONObject data = commandResult.optJSONObject("data");
        if (data != null) {
            String d = data.optString("disposition");
            if (!d.isEmpty()) return d;
        }
        return commandResult.optString("disposition");
    }

    /** True when the desktop handled or deduplicated the message immediately without adding a new turn row. */
    static boolean isImmediateDisposition(String disposition) {
        return "handled".equals(disposition) || "deduplicated".equals(disposition);
    }

    /** Short model name for the top bar center pill without redundant suffixes. */
    static String compactModelLabel(Conversation session) {
        if (session == null) return "选择模型";
        String label = session.modelLabel();
        if (label == null || label.trim().isEmpty()) return "选择模型";
        label = label.trim();
        if (label.length() > 26) {
            int paren = label.indexOf(" (");
            if (paren > 6) label = label.substring(0, paren).trim();
        }
        return label;
    }

    /** Concise primary mode chip label for the floating pill composer. */
    static String primaryModeLabel(Conversation session, boolean isAcp, boolean isCodex) {
        if (session == null) return "自动";
        boolean hasEffort = session.levels.length() > 1 && session.effort != null && !session.effort.isEmpty();
        String effort = hasEffort ? Chat.levelLabel(session.effort) : "";
        if (isAcp && session.swarmMode && session.swarmModeSupported) {
            if (session.running) return "蜂群协作中";
            return hasEffort ? "蜂群 · " + effort : "蜂群";
        }
        if (isCodex && session.fastMode && session.model.optBoolean("fastAvailable")) {
            return hasEffort ? "Fast · " + effort : "Fast";
        }
        if (session.planMode) {
            return hasEffort ? "计划 · " + effort : "计划";
        }
        if (hasEffort) {
            return "思考 · " + effort;
        }
        return "自动";
    }

    /** Whether the primary mode chip represents an explicitly active emerald mode (Swarm, Plan, Fast). */
    static boolean isPrimaryModeActive(Conversation session, boolean isAcp, boolean isCodex) {
        if (session == null) return false;
        return (isAcp && session.swarmMode && session.swarmModeSupported)
                || (isCodex && session.fastMode && session.model.optBoolean("fastAvailable"))
                || session.planMode;
    }

    /** Icon key matching {@link #primaryModeLabel}. */
    static String primaryModeIcon(Conversation session, boolean isAcp, boolean isCodex) {
        if (session == null) return "command";
        if (isAcp && session.swarmMode && session.swarmModeSupported) return "swarm";
        if (isCodex && session.fastMode && session.model.optBoolean("fastAvailable")) return "fast";
        if (session.planMode) return "plan";
        return "";
    }
}
