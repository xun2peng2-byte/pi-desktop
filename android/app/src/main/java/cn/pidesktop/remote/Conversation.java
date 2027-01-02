package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Iterator;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.TreeMap;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** In-memory, per-session view of the public transcript. Expanded command text is kept outside this model. */
final class Conversation {
    private static final int MAX_SWARM_STEPS = 24;
    private static final int MAX_PLAN_STEPS = 64;
    private static final Pattern MCP_DBL_RE = Pattern.compile("^mcp__([^_].*?)__(.+)$");
    private static final Pattern MCP_DOT_RE = Pattern.compile("^mcp[_-]([^.]+)\\.(.+)$");
    private static final Pattern SECRET_TARGET_RE = Pattern.compile("secret|token|password|api[-_]?key|pair=", Pattern.CASE_INSENSITIVE);
    private static final String[] PREFERRED_TOOL_ARG_KEYS = {
            "path", "Path", "TargetFile", "AbsolutePath", "DirectoryPath",
            "command", "CommandLine", "pattern", "Pattern",
            "file_path", "filePath", "directory", "query", "Query",
            "url", "Url", "SearchPath", "source", "connection"
    };

    record Picture(String path, String data, String mediaType) {}

    record SwarmStep(String toolCallId, String label, boolean running, boolean failed) {
        SwarmStep(String label, boolean running, boolean failed) {
            this("", label, running, failed);
        }
    }

    /** Currently executing tool tracked by toolCallId so concurrent tools never clobber each other. */
    record ActiveTool(String toolCallId, String toolName, String title, String kind, String target,
                      String label, boolean hasCommand) {}

    /** Live ACP task plan entry from acp_plan_update or liveTurn.plan. */
    record PlanStep(String content, String status, String priority) {
        boolean completed() { return "completed".equals(status); }
        boolean inProgress() { return "in_progress".equals(status); }
    }

    record Step(String ref, String label, int revision, boolean running, boolean failed, boolean stopped,
                String summary, String target, long elapsedMs) {
        Step(String ref, String label, int revision, boolean running, boolean failed, boolean stopped) {
            this(ref, label, revision, running, failed, stopped, "", "", -1);
        }

        static Step from(JSONObject value) {
            String summary = value.optString("summary", value.optString("title"));
            String target = value.optString("target");
            long elapsed = value.has("elapsed") ? value.optLong("elapsed", -1) : -1;
            return new Step(value.optString("ref"), value.optString("label", "终端命令"), value.optInt("revision"),
                    value.optBoolean("running"), value.optBoolean("failed"), value.optBoolean("stopped"),
                    summary, target, elapsed);
        }

        boolean operation() { return label.startsWith("窗口") || label.startsWith("浏览器"); }

        String inlineHint() {
            String detail = !summary.isEmpty() ? summary : target;
            if (detail.isEmpty()) return "";
            String clean = detail.replaceAll("\\s+", " ").trim();
            return clean.length() > 36 ? clean.substring(0, 35) + "…" : clean;
        }
    }

    record Commands(List<Step> steps) {
        int count() { return steps.size(); }
        int failed() { return (int) steps.stream().filter(Step::failed).count(); }
        LinkedHashMap<String, Integer> kinds() {
            LinkedHashMap<String, Integer> result = new LinkedHashMap<>();
            for (Step step : steps) result.merge(step.label, 1, Integer::sum);
            return result;
        }
        String label() {
            boolean operations = steps.stream().anyMatch(Step::operation);
            for (int i = steps.size() - 1; i >= 0; i--) {
                Step s = steps.get(i);
                if (!s.running()) continue;
                String hint = s.inlineHint();
                if (!hint.isEmpty()) return (operations ? "正在执行 · " : "正在运行 · ") + hint;
                return operations ? "正在执行操作" : "正在运行命令";
            }
            int n = count(), failures = failed();
            boolean stopped = steps.stream().anyMatch(Step::stopped);
            String label;
            if (!operations) label = n == 1 ? "已运行命令" : "已运行 " + n + " 条命令";
            else if (n == 1) label = steps.get(0).label;
            else label = (failures > 0 || stopped ? "共 " : "已完成 ") + n + " 项操作";
            if (failures > 0) label += " · " + (n == 1 ? "" : failures + (operations ? " 项" : " 条")) + "失败";
            if (stopped) label += " · 已停止";
            return label;
        }
    }

    static final class Row {
        final boolean user, error, thinkingActive;
        final String text, thinking, clientMsgId, entryId, rawText;
        final List<Picture> pictures;
        final List<String> attachments;
        final Commands commands;
        final long time, thinkingMs;

        Row(boolean user, boolean error, String text, List<Picture> pictures, long time) {
            this(user, error, text, pictures, time, null, "", "", "", Collections.emptyList());
        }

        Row(boolean user, boolean error, String text, List<Picture> pictures, long time, Commands commands) {
            this(user, error, text, pictures, time, commands, "", "", "", Collections.emptyList());
        }

        Row(boolean user, boolean error, String text, List<Picture> pictures, long time, Commands commands,
            String clientMsgId) {
            this(user, error, text, pictures, time, commands, clientMsgId, "", "", Collections.emptyList());
        }

        Row(boolean user, boolean error, String text, List<Picture> pictures, long time, Commands commands,
            String clientMsgId, String entryId, String rawText, List<String> extraAttachments) {
            this.user = user;
            this.error = error;
            List<String> parsedAttachments = user ? uploadedFiles(text) : Collections.emptyList();
            if (!parsedAttachments.isEmpty()) text = text.substring(0, text.lastIndexOf(FILE_LIST)).trim();
            if (user && parsedAttachments.isEmpty() && extraAttachments != null && !extraAttachments.isEmpty()) {
                this.attachments = List.copyOf(extraAttachments);
            } else {
                this.attachments = parsedAttachments;
            }
            this.text = user && (("[附件]".equals(text) && !attachments.isEmpty())
                    || ("[图片]".equals(text) && !pictures.isEmpty())) ? "" : text;
            this.pictures = pictures;
            this.commands = commands;
            this.time = time;
            this.thinking = "";
            this.thinkingActive = false;
            this.thinkingMs = 0;
            this.clientMsgId = clientMsgId == null ? "" : clientMsgId;
            this.entryId = entryId == null ? "" : entryId;
            this.rawText = rawText != null && !rawText.isEmpty() ? rawText : this.text;
        }

        /** A local message. Its attachments have names but no desktop paths yet. */
        Row(String text, List<Picture> pictures, List<String> attachments) {
            this(text, pictures, attachments, "");
        }

        Row(String text, List<Picture> pictures, List<String> attachments, String clientMsgId) {
            user = true;
            error = false;
            this.text = text == null ? "" : text;
            this.pictures = pictures;
            this.attachments = attachments;
            commands = null;
            time = 0;
            thinking = "";
            thinkingActive = false;
            thinkingMs = 0;
            this.clientMsgId = clientMsgId == null ? "" : clientMsgId;
            this.entryId = "";
            this.rawText = this.text;
        }

        boolean hasThinking() { return !thinking.isEmpty() || thinkingActive; }

        boolean sameContent(Row o) {
            if (this == o) return true;
            if (o == null) return false;
            return user == o.user && error == o.error && time == o.time
                    && text.equals(o.text)
                    && clientMsgId.equals(o.clientMsgId)
                    && entryId.equals(o.entryId)
                    && rawText.equals(o.rawText)
                    && pictures.equals(o.pictures)
                    && attachments.equals(o.attachments)
                    && java.util.Objects.equals(commands, o.commands);
        }

        String stableKey() {
            if (commands != null && !commands.steps().isEmpty()) {
                String ref = commands.steps().get(0).ref();
                if (!ref.isEmpty()) return "cmd:" + ref;
            }
            if (!clientMsgId.isEmpty()) return "cid:" + clientMsgId;
            if (time > 0) return (user ? "u:" : "a:") + time;
            return "";
        }
    }

    // Only collapse the exact, host-generated attachment footer. These are
    // display names, never paths to pass back to the remote file reader.
    private static final String FILE_LIST = "\n\n我附加了以下文件（可用工具直接读取）：\n";
    static List<String> uploadedFiles(String text) {
        if (text == null) return Collections.emptyList();
        int start = text.lastIndexOf(FILE_LIST);
        if (start < 0) return Collections.emptyList();
        String[] lines = text.substring(start + FILE_LIST.length()).split("\n");
        if (lines.length > Attachment.MAX_COUNT) return Collections.emptyList();
        List<String> names = new ArrayList<>();
        for (String line : lines) {
            String path = line.replace('\\', '/');
            if (!path.matches("- \"[^\"]*/remote-attachments/[0-9a-f-]{36}/[1-8]-[^/\"]+\""))
                return Collections.emptyList();
            names.add(path.substring(path.lastIndexOf('/') + 3, path.length() - 1));
        }
        return names;
    }

    private static final String PENDING = "pending:";
    String file;
    final ArrayList<Row> rows = new ArrayList<>();
    final ArrayList<SwarmStep> swarmSteps = new ArrayList<>();
    final LinkedHashMap<String, ActiveTool> activeTools = new LinkedHashMap<>();
    private final ArrayList<PlanStep> planStepsList = new ArrayList<>();
    MessageQueue queue = new MessageQueue();
    final LinkedHashMap<String, JSONObject> approvals = new LinkedHashMap<>();
    final TreeMap<Integer, StringBuilder> partial = new TreeMap<>();
    private final TreeMap<Integer, ThinkingFilter.StreamFilter> partialFilters = new TreeMap<>();
    JSONArray models = new JSONArray(), levels = new JSONArray();
    JSONObject model = new JSONObject(), providers = new JSONObject(), kernels = new JSONObject();
    String cwd, title, backend, effort = "", issue = "", activity = "", selectionError = "";
    String turnPhase = "", phaseLabel = "";
    boolean running, ready, hasMore, previewOnly, lastAborted, forkSupported = true, recoveredMissing;
    String recoveredFromFile = "";
    StartPage start;
    boolean fileUploads, steerAttachments, fastMode, swarmMode, swarmModeSupported, planMode, planSupported, composerTools, fullAccess, fullAccessSupported;
    String permission = "";
    JSONArray acpModes = new JSONArray();
    JSONObject cursor;
    int historyVersion;
    final LinkedHashSet<Integer> dirtyCommandRows = new LinkedHashSet<>();
    private Row streaming;
    private boolean started, pendingText;
    private int anonToolSeq;

    /** Immutable snapshot of live ACP plan steps (from acp_plan_update or liveTurn.plan). */
    List<PlanStep> planSteps() { return List.copyOf(planStepsList); }

    /** Immutable snapshot of currently active tools keyed by toolCallId. */
    List<ActiveTool> activeTools() { return List.copyOf(activeTools.values()); }

    Conversation(JSONObject summary) {
        file = summary.optString("file");
        cwd = summary.optString("cwd");
        title = summary.optString("title");
        backend = summary.optString("backend");
        running = summary.optBoolean("running");
    }

    /** The draft keeps its local key until an action commits the prepared session. */
    static Conversation pending(String cwd) {
        Conversation page = new Conversation(Wire.obj("file", newPendingKey(), "cwd", cwd));
        page.start = new StartPage(page.file);
        return page;
    }

    static String newPendingKey() { return PENDING + java.util.UUID.randomUUID(); }

    String draftKey() { return start == null ? file : start.draftKey; }

    boolean isPending() { return isPending(file); }
    static boolean isPending(String file) { return file.startsWith(PENDING); }
    boolean isEmptyDraft() { return start != null || (rows.isEmpty() && !hasMore); }

    static boolean isMissingSession(JSONObject payload) {
        if (payload == null) return false;
        if (payload.optBoolean("sessionMissing")) return true;
        return payload.optString("error").contains("不在桌面会话列表中");
    }

    void created(JSONObject summary) {
        file = summary.optString("file");
        cwd = summary.optString("cwd", cwd);
        backend = summary.optString("backend", backend);
        issue = "";
    }

    static JSONArray array(JSONObject o, String key) {
        JSONArray a = o == null ? null : o.optJSONArray(key);
        return a != null ? a : new JSONArray();
    }

    String modelLabel() {
        String id = model.optString("id");
        if (!id.isEmpty() && !"unknown".equals(id)) {
            String display = model.optString("displayName");
            if (display.isEmpty()) display = model.optString("name");
            return display.isEmpty() ? id : display;
        }
        return ready && models.length() == 0 ? "暂无可用模型" : "选择模型";
    }

    static String kernel(String backend) {
        return switch (backend) {
            case "codex", "codex-app-server" -> "Codex";
            case "antigravity-acp" -> "Antigravity";
            case "google" -> "Google";
            case "" -> "";
            default -> "Pi";
        };
    }

    /** Whether the tool name belongs to native Swarm coordination tools. */
    static boolean isSwarmTool(String toolName) {
        if (toolName == null || toolName.isEmpty()) return false;
        return switch (toolName.toLowerCase(Locale.ROOT).trim()) {
            case "swarm", "post_message", "read_board", "swarm_wait" -> true;
            default -> false;
        };
    }

    /** Parsed MCP namespace (mcp__server__tool or mcp_server.tool). */
    record McpTool(String server, String tool) {}

    static McpTool parseMcpToolName(String name) {
        if (name == null || name.isEmpty()) return null;
        Matcher dbl = MCP_DBL_RE.matcher(name);
        if (dbl.matches()) {
            return new McpTool(dbl.group(1).replaceAll("[-_]+", " ").trim(), dbl.group(2));
        }
        Matcher dotted = MCP_DOT_RE.matcher(name);
        if (dotted.matches()) {
            return new McpTool(dotted.group(1).trim(), dotted.group(2));
        }
        return null;
    }

    private static String argText(Object value) {
        if (value instanceof String s) return s.trim();
        if (value instanceof JSONArray arr) {
            for (int i = 0; i < arr.length(); i++) {
                String item = arr.optString(i).trim();
                if (!item.isEmpty()) return item;
            }
        }
        return "";
    }

    private static String joinNonEmpty(String sep, String... parts) {
        StringBuilder sb = new StringBuilder();
        for (String p : parts) {
            if (p == null || p.isEmpty()) continue;
            if (sb.length() > 0) sb.append(sep);
            sb.append(p);
        }
        return sb.toString();
    }

    /** Extract a safe, concise tool target from raw args (matching desktop tool-icons.js, incl. PascalCase keys). */
    static String toolTargetFromArgs(JSONObject args, String toolName) {
        if (args == null) return "";
        String name = toolName == null ? "" : toolName.toLowerCase(Locale.ROOT).trim();
        String raw = "";
        switch (name) {
            case "swarm" -> {
                String targetName = argText(args.opt("name"));
                if (targetName.isEmpty()) targetName = argText(args.opt("title"));
                raw = joinNonEmpty(" ", argText(args.opt("action")), targetName);
            }
            case "post_message" -> raw = argText(args.opt("text"));
            case "read_board" -> {
                if (args.optBoolean("status")) raw = "status";
                else if (args.has("since") && !args.isNull("since")) raw = "since #" + args.optString("since");
                else {
                    JSONArray seqs = args.optJSONArray("seqs");
                    if (seqs != null && seqs.length() > 0) {
                        StringBuilder sb = new StringBuilder("#");
                        for (int i = 0; i < seqs.length(); i++) {
                            if (i > 0) sb.append(",");
                            sb.append(seqs.optString(i));
                        }
                        raw = sb.toString();
                    }
                }
            }
            case "database" -> raw = joinNonEmpty(" · ",
                    argText(args.opt("source")), argText(args.opt("action")), argText(args.opt("table")));
            case "ssh_exec" -> raw = joinNonEmpty(" · ",
                    argText(args.opt("connection")), argText(args.opt("command")));
            case "ssh_transfer" -> {
                String p = argText(args.opt("remotePath"));
                if (p.isEmpty()) p = argText(args.opt("localPath"));
                raw = joinNonEmpty(" · ", argText(args.opt("connection")), argText(args.opt("direction")), p);
            }
            case "exit_plan_mode" -> { return ""; }
            case "enter_plan_mode" -> raw = argText(args.opt("reason"));
            default -> {
                for (String key : PREFERRED_TOOL_ARG_KEYS) {
                    String candidate = argText(args.opt(key));
                    if (!candidate.isEmpty()) { raw = candidate; break; }
                }
            }
        }
        if (raw.isEmpty()) return "";
        String cleaned = raw.replaceAll("[\\u0000-\\u001f\\u007f]+", " ").replaceAll("\\s+", " ").trim();
        if (cleaned.isEmpty() || SECRET_TARGET_RE.matcher(cleaned).find()) return "";
        return cleaned.length() > 90 ? cleaned.substring(0, 89) + "…" : cleaned;
    }

    private static String baseToolAction(String rawName) {
        if (rawName == null || rawName.isEmpty()) return "";
        String name = rawName.toLowerCase(Locale.ROOT).trim();
        return switch (name) {
            case "swarm" -> "蜂群调度";
            case "post_message" -> "蜂群发帖";
            case "read_board" -> "读取蜂群板";
            case "swarm_wait" -> "等待蜂群回复";
            case "run_workflow" -> "正在运行工作流";
            case "view_file", "read_file", "view_file_outline", "view_code_item", "read",
                    "read_text_file", "read_multiple_files", "read_many_files",
                    "read_image", "view_image", "get_file_info" -> "正在查阅文件";
            case "grep_search", "find_by_name", "list_dir", "list_directory", "list_files",
                    "directory_tree", "search", "search_files", "search_code", "file_search",
                    "glob", "grep", "find", "ls" -> "正在搜索代码";
            case "write_to_file", "replace_file_content", "multi_replace_file_content",
                    "apply_patch", "edit", "edit_file", "write", "write_file" -> "正在修改文件";
            case "run_command", "command_status", "send_command_input", "bash", "shell",
                    "exec", "exec_command", "pwsh", "powershell", "terminal" -> "正在执行命令";
            case "manage_task" -> "正在管理后台任务";
            case "schedule" -> "正在设置定时任务";
            case "code", "run_code" -> "正在执行代码";
            case "search_web", "read_url_content", "read_url", "web_search", "web_fetch",
                    "fetch", "fetch_url" -> "正在检索资料";
            case "generate_image" -> "正在生成图片";
            case "describe_image" -> "正在识别图片";
            case "window_debug", "browser" -> "正在操作浏览器";
            case "database" -> "正在查询数据库";
            case "ssh_exec", "ssh_list", "ssh_transfer", "remote_pc" -> "正在执行远程操作";
            case "memory" -> "正在访问记忆";
            case "todo", "todo_batch", "checklist" -> "正在更新任务";
            case "artifact", "draw_diagram" -> "正在生成内容";
            case "exit_plan_mode" -> "正在提交方案";
            case "enter_plan_mode" -> "正在进入计划模式";
            case "subagent", "pi_worker_list_models", "pi_worker_run", "pi_worker_start",
                    "pi_worker_wait", "pi_worker_status", "pi_worker_message", "pi_worker_abort" -> "正在调度协作任务";
            default -> "";
        };
    }

    /** Concise human-readable label for Antigravity ACP, Codex, Pi, and MCP tool calls. */
    static String toolLabel(String toolName, String title, String kind, String target) {
        String cleanTarget = target == null ? "" : target.replaceAll("\\s+", " ").trim();
        if (cleanTarget.length() > 28) cleanTarget = cleanTarget.substring(0, 27) + "…";
        if (title != null && !title.trim().isEmpty()) {
            String cleanTitle = title.trim();
            if (!cleanTarget.isEmpty() && !cleanTitle.contains(cleanTarget)) return cleanTitle + " · " + cleanTarget;
            return cleanTitle;
        }
        String raw = toolName == null ? "" : toolName.trim();
        String base = baseToolAction(raw);
        if (base.isEmpty() && !raw.isEmpty()) {
            McpTool mcp = parseMcpToolName(raw);
            if (mcp != null) {
                base = baseToolAction(mcp.tool());
                if (base.isEmpty()) {
                    String inner = mcp.tool().toLowerCase(Locale.ROOT);
                    if (inner.startsWith("browser_")) base = "正在操作浏览器";
                    else if (inner.startsWith("ssh_")) base = "正在执行远程操作";
                    else if (inner.startsWith("db_") || inner.contains("sql")) base = "正在查询数据库";
                    else base = mcp.server().isEmpty() ? "正在调用工具" : "正在调用 " + mcp.server();
                }
            } else {
                String lower = raw.toLowerCase(Locale.ROOT);
                if (lower.startsWith("browser_")) base = "正在操作浏览器";
                else if (lower.startsWith("ssh_")) base = "正在执行远程操作";
                else if (lower.startsWith("db_")) base = "正在查询数据库";
                else if (lower.startsWith("pi_worker_")) base = "正在调度协作任务";
                else if (lower.startsWith("mcp_")) base = "正在调用工具";
                else {
                    int dot = raw.lastIndexOf('.');
                    if (dot >= 0 && dot + 1 < raw.length()) base = baseToolAction(raw.substring(dot + 1));
                }
            }
        }
        if (base.isEmpty()) {
            base = switch (kind == null ? "" : kind.toLowerCase(Locale.ROOT)) {
                case "read" -> "正在查阅文件";
                case "search" -> "正在搜索代码";
                case "edit" -> "正在修改文件";
                case "execute" -> "正在执行命令";
                case "fetch" -> "正在检索资料";
                default -> "";
            };
        }
        if (base.isEmpty()) return cleanTarget;
        return cleanTarget.isEmpty() ? base : base + " · " + cleanTarget;
    }

    /** Same names as the desktop. Unknown modes keep the name reported by the kernel. */
    static String permissionLabel(String mode, String fallback) {
        return switch (mode) {
            case "read-only" -> "只读";
            case "workspace-write", "default" -> "默认权限";
            case "danger-full-access" -> "完全访问";
            case "inherit" -> "跟随默认";
            case "accept-edits" -> "自动编辑";
            case "auto" -> "自动安全";
            case "plan" -> "仅规划";
            default -> fallback;
        };
    }

    static String permissionHint(String mode) {
        return switch (mode) {
            case "read-only" -> "可查看文件，禁止写入和命令联网";
            case "workspace-write" -> "可修改工作区文件，额外权限需确认";
            case "danger-full-access" -> "本会话可联网、运行命令和修改项目外文件";
            case "inherit" -> "使用电脑上 Antigravity 的默认权限";
            case "accept-edits" -> "自动批准工作区文件编辑，命令按规则处理";
            case "auto" -> "自动批准安全操作，不可逆操作前确认";
            case "plan" -> "先规划方案，不直接改动文件";
            default -> "";
        };
    }

    /** Modes that need an explicit confirmation. */
    static boolean elevated(String mode) { return "danger-full-access".equals(mode) || "auto".equals(mode); }

    /** Whether the session currently runs without the usual confirmations. */
    boolean elevated() { return fullAccess || elevated(permission); }

    String permissionLabel() { return fullAccess ? "完全权限" : permissionLabel(permission, permission); }

    void snapshot(JSONObject payload) {
        JSONObject bundle = payload.optJSONObject("bundle");
        JSONObject state = bundle == null ? null : bundle.optJSONObject("state");
        issue = payload.optString("error");
        if (state == null) {
            if (issue.isEmpty()) issue = "无法加载会话，请重试";
            ready = false;
            return;
        }
        ready = true;
        recoveredMissing = false;
        previewOnly = payload.optBoolean("preview");
        JSONObject current = state.optJSONObject("model");
        model = current == null ? new JSONObject() : current;
        fileUploads = payload.optBoolean("fileUploads");
        steerAttachments = payload.optBoolean("steerAttachments");
        fastMode = state.optBoolean("fastMode");
        swarmMode = state.optBoolean("swarmMode");
        swarmModeSupported = payload.optBoolean("swarmModeSupported", state.optBoolean("swarmModeSupported"));
        planMode = state.optBoolean("planMode");
        planSupported = payload.optBoolean("planModeSupported", state.has("planMode"));
        fullAccess = state.optBoolean("fullAccess");
        fullAccessSupported = payload.optBoolean("fullAccessSupported");
        composerTools = payload.optBoolean("composerTools");
        forkSupported = payload.optBoolean("forkSupported", forkSupported);
        permission = state.optString("permissionMode", state.optString("acpMode"));
        acpModes = array(state, "acpModes");
        selectionError = state.optString("selectionError");
        JSONObject k = state.optJSONObject("kernels");
        if (k == null) k = bundle.optJSONObject("kernels");
        if (k != null) kernels = k;
        JSONObject names = bundle.optJSONObject("providerNames");
        providers = names == null ? new JSONObject() : names;
        backend = state.optString("backend", model.optString("provider", backend));
        effort = state.optString("thinkingLevel");
        cwd = bundle.optString("cwd", cwd);
        if (state.has("isStreaming")) running = state.optBoolean("isStreaming");
        if (!running) clearTurnPhase();
        models = array(bundle, "models");
        levels = array(bundle, "thinkingLevels");
        if (levels.length() == 0 && model.has("levels")) levels = array(model, "levels");
        JSONObject history = bundle.optJSONObject("history");
        cursor = history != null ? history.optJSONObject("cursor") : null;
        hasMore = history != null && history.optBoolean("hasMore") && cursor != null;
        clearPartial();
        activeTools.clear();
        swarmSteps.clear();
        planStepsList.clear();
        pendingText = false;
        streaming = null;
        started = false;
        ArrayList<Row> prevRows = historyVersion > 0 ? new ArrayList<>(rows) : null;
        boolean hadDirtyCommands = !dirtyCommandRows.isEmpty();
        ArrayList<Row> nextRows = historyRows(array(bundle, "messages"));
        rows.clear();
        rows.addAll(nextRows);
        dirtyCommandRows.clear();
        JSONObject liveTurn = bundle.optJSONObject("liveTurn");
        if (liveTurn != null) {
            if (!state.has("isStreaming")) running = true;
            hydrateLiveTurn(liveTurn);
        } else if (bundle.has("plan")) {
            applyPlan(bundle.optJSONArray("plan"));
        }
        if (prevRows != null && !hadDirtyCommands && rowsEqual(prevRows, rows)) {
            rows.clear();
            rows.addAll(prevRows);
            if (streaming != null && !rows.isEmpty()) streaming = rows.get(rows.size() - 1);
        } else {
            historyVersion++;
        }
        syncQueue();
        approvals.clear();
        JSONArray list = array(payload, "interactions");
        for (int i = 0; i < list.length(); i++) approval(list.optJSONObject(i));
    }

    private static boolean rowsEqual(List<Row> a, List<Row> b) {
        if (a.size() != b.size()) return false;
        for (int i = 0; i < a.size(); i++) {
            if (!a.get(i).sameContent(b.get(i))) return false;
        }
        return true;
    }

    /** Hydrate mid-stream partial assistant reply, active tools, phase, and plan from liveTurn. */
    private void hydrateLiveTurn(JSONObject liveTurn) {
        if (liveTurn == null) return;
        if (liveTurn.has("plan")) applyPlan(liveTurn.optJSONArray("plan"));
        else if (liveTurn.has("entries")) applyPlan(liveTurn.optJSONArray("entries"));

        JSONArray tools = liveTurn.optJSONArray("activeTools");
        if (tools != null) {
            for (int i = 0; i < tools.length(); i++) {
                JSONObject t = tools.optJSONObject(i);
                if (t == null) continue;
                boolean hasCommand = t.has("command") && t.optJSONObject("command") != null;
                if (hasCommand) activity(t.optJSONObject("command"));
                String toolCallId = t.optString("toolCallId");
                String toolName = t.optString("toolName");
                String title = firstNonEmpty(t.optString("title"), t.optString("label"));
                String kind = t.optString("kind");
                String target = firstNonEmpty(t.optString("target"), toolTargetFromArgs(t.optJSONObject("args"), toolName));
                String lbl = toolLabel(toolName, title, kind, target);
                String key = toolCallId.isEmpty() ? ("live:" + i + ":" + toolName) : toolCallId;
                activeTools.put(key, new ActiveTool(key, toolName, title, kind, target, lbl, hasCommand));
                if (isSwarmTool(toolName)) {
                    String swarmLabel = lbl.isEmpty() ? toolLabel(toolName, "", "", "") : lbl;
                    recordSwarmStepStart(toolCallId, swarmLabel, false, false);
                }
            }
        }

        JSONObject liveMsg = liveTurn.optJSONObject("assistantMessage");
        if (liveMsg != null) {
            JSONArray cmds = liveMsg.optJSONArray("commands");
            if (cmds != null) {
                for (int i = 0; i < cmds.length(); i++) activity(cmds.optJSONObject(i));
            }
            Row liveRow = row(liveMsg);
            if (liveRow != null && !liveRow.user) {
                Row last = rows.isEmpty() ? null : rows.get(rows.size() - 1);
                boolean duplicate = last != null && !last.user && liveRow.text.equals(last.text)
                        && liveRow.pictures.equals(last.pictures)
                        && (liveRow.time == 0 || last.time == liveRow.time);
                if (!duplicate) {
                    rows.add(liveRow);
                    streaming = liveRow;
                } else {
                    streaming = last;
                }
                started = true;
                if (!liveRow.text.isEmpty()) {
                    int textIndex = liveTurn.optInt("textIndex", 0);
                    partial.put(textIndex, new StringBuilder(liveRow.text));
                    partialFilters.computeIfAbsent(textIndex, k -> new ThinkingFilter.StreamFilter()).process(liveRow.text);
                }
            }
        }

        if (!activeTools.isEmpty()) {
            refreshActiveToolPhase();
        } else {
            String phase = liveTurn.optString("phase");
            if (!phase.isEmpty() && streaming == null) {
                applyTurnPhase(Wire.obj("phase", phase, "label", liveTurn.optString("phaseLabel")));
            }
        }
    }

    /** Protocol v3 two-phase hydration completion: apply settings/capabilities WITHOUT rebuilding transcript history. */
    void sessionReady(JSONObject payload) {
        if (payload == null) return;
        String err = payload.optString("error");
        if (!err.isEmpty()) {
            issue = err;
            return;
        }
        issue = "";
        previewOnly = false;
        ready = true;
        JSONObject settings = payload.optJSONObject("settings");
        if (settings != null) applySettings(settings);
        if (payload.has("isStreaming")) {
            running = payload.optBoolean("isStreaming");
            if (!running) {
                activeTools.clear();
                clearTurnPhase();
            }
        }
        JSONObject liveTurn = payload.optJSONObject("liveTurn");
        if (liveTurn != null && running) {
            hydrateLiveTurn(liveTurn);
        }
        JSONObject caps = payload.optJSONObject("capabilities");
        if (caps != null) {
            if (caps.has("forkSupported")) forkSupported = caps.optBoolean("forkSupported");
            if (caps.has("fileUploads")) fileUploads = caps.optBoolean("fileUploads");
            if (caps.has("steerAttachments")) steerAttachments = caps.optBoolean("steerAttachments");
            if (caps.has("planModeSupported")) planSupported = caps.optBoolean("planModeSupported");
            if (caps.has("swarmModeSupported")) swarmModeSupported = caps.optBoolean("swarmModeSupported");
            if (caps.has("fullAccessSupported")) fullAccessSupported = caps.optBoolean("fullAccessSupported");
            if (caps.has("composerTools")) composerTools = caps.optBoolean("composerTools");
        }
        if (payload.has("fileUploads")) fileUploads = payload.optBoolean("fileUploads");
        if (payload.has("steerAttachments")) steerAttachments = payload.optBoolean("steerAttachments");
        if (payload.has("planModeSupported")) planSupported = payload.optBoolean("planModeSupported");
        if (payload.has("swarmModeSupported")) swarmModeSupported = payload.optBoolean("swarmModeSupported");
        if (payload.has("fullAccessSupported")) fullAccessSupported = payload.optBoolean("fullAccessSupported");
        if (payload.has("composerTools")) composerTools = payload.optBoolean("composerTools");
        if (payload.has("models")) models = array(payload, "models");
        JSONObject names = payload.optJSONObject("providerNames");
        if (names != null) providers = names;
        if (payload.has("interactions")) {
            approvals.clear();
            JSONArray list = array(payload, "interactions");
            for (int i = 0; i < list.length(); i++) approval(list.optJSONObject(i));
        }
    }

    /** Apply a lightweight settings update in place without rebuilding transcript history. */
    void applySettings(JSONObject settings) {
        if (settings == null) return;
        if (settings.has("model") && !settings.isNull("model")) {
            JSONObject current = settings.optJSONObject("model");
            if (current != null) model = current;
        }
        if (settings.has("backend") && !settings.isNull("backend"))
            backend = settings.optString("backend", model.optString("provider", backend));
        if (settings.has("isStreaming")) {
            running = settings.optBoolean("isStreaming");
            if (!running) {
                activeTools.clear();
                clearTurnPhase();
            }
        }
        if (settings.has("fastMode")) fastMode = settings.optBoolean("fastMode");
        if (settings.has("swarmMode")) swarmMode = settings.optBoolean("swarmMode");
        if (settings.has("swarmModeSupported")) swarmModeSupported = settings.optBoolean("swarmModeSupported");
        if (settings.has("planMode")) planMode = settings.optBoolean("planMode");
        if (settings.has("fullAccess")) fullAccess = settings.optBoolean("fullAccess");
        if (!settings.isNull("permissionMode")) permission = settings.optString("permissionMode");
        else if (!settings.isNull("acpMode")) permission = settings.optString("acpMode");
        if (settings.has("acpModes")) acpModes = array(settings, "acpModes");
        if (settings.has("thinkingLevel") && !settings.isNull("thinkingLevel"))
            effort = settings.optString("thinkingLevel");
        if (settings.has("thinkingLevels")) levels = array(settings, "thinkingLevels");
        else if (levels.length() == 0 && model.has("levels")) levels = array(model, "levels");
        if (settings.has("models")) models = array(settings, "models");
        if (settings.has("selectionError")) selectionError = settings.optString("selectionError");
        JSONObject k = settings.optJSONObject("kernels");
        if (k != null) kernels = k;
        JSONObject names = settings.optJSONObject("providerNames");
        if (names != null) providers = names;
        if (settings.has("title") && !settings.optString("title").isEmpty()) title = settings.optString("title");
    }

    /** Apply live session_meta_update (title and/or settings) in place. */
    void metaUpdate(JSONObject payload) {
        if (payload == null) return;
        String nextTitle = payload.optString("title");
        if (!nextTitle.isEmpty()) title = nextTitle;
        JSONObject settings = payload.optJSONObject("settings");
        if (settings != null) applySettings(settings);
        else {
            // Also support flat fields from session_meta_update if sent directly.
            if (payload.has("permissionMode") || payload.has("acpMode") || payload.has("acpModes")
                    || payload.has("model") || payload.has("thinkingLevel")
                    || payload.has("planMode") || payload.has("fastMode") || payload.has("fullAccess")
                    || payload.has("swarmMode") || payload.has("swarmModeSupported")
                    || payload.has("isStreaming")) applySettings(payload);
        }
    }

    private void clearPartial() {
        partial.clear();
        partialFilters.clear();
    }

    private void clearTurnPhase() {
        activity = "";
        turnPhase = "";
        phaseLabel = "";
    }

    private static String firstNonEmpty(String a, String b) {
        if (a != null && !a.trim().isEmpty()) return a.trim();
        return b == null ? "" : b.trim();
    }

    private void applyPlan(JSONArray entries) {
        planStepsList.clear();
        if (entries == null) return;
        for (int i = 0; i < entries.length() && planStepsList.size() < MAX_PLAN_STEPS; i++) {
            JSONObject item = entries.optJSONObject(i);
            if (item == null) continue;
            String content = item.optString("content").trim();
            if (content.isEmpty()) continue;
            String rawStatus = item.optString("status", "pending").toLowerCase(Locale.ROOT).trim();
            String status = switch (rawStatus) {
                case "in_progress", "completed", "pending" -> rawStatus;
                default -> "pending";
            };
            String rawPriority = item.optString("priority", "medium").toLowerCase(Locale.ROOT).trim();
            String priority = switch (rawPriority) {
                case "high", "medium", "low" -> rawPriority;
                default -> "medium";
            };
            planStepsList.add(new PlanStep(content, status, priority));
        }
    }

    private void refreshActiveToolPhase() {
        ActiveTool latest = null;
        for (ActiveTool t : activeTools.values()) latest = t;
        if (latest == null) {
            activity = "";
            if ("tool".equals(turnPhase)) {
                turnPhase = "";
                phaseLabel = "";
            }
            return;
        }
        String lbl = latest.label();
        if (lbl.isEmpty()) {
            lbl = activeTools.size() > 1 ? "正在执行 " + activeTools.size() + " 项工具" : "正在执行工具";
        }
        turnPhase = "tool";
        phaseLabel = lbl;
        activity = latest.hasCommand() ? "" : lbl;
    }

    private String resolveActiveToolKey(String toolCallId, String toolName, boolean createNew) {
        if (toolCallId != null && !toolCallId.isEmpty()) return toolCallId;
        String cleanName = toolName == null ? "" : toolName.trim();
        if (!createNew) {
            String matched = null;
            for (Map.Entry<String, ActiveTool> entry : activeTools.entrySet()) {
                if (cleanName.isEmpty() || cleanName.equals(entry.getValue().toolName())) {
                    matched = entry.getKey();
                }
            }
            if (matched != null) return matched;
        }
        return "anon:" + (++anonToolSeq) + ":" + cleanName;
    }

    private void recordSwarmStepStart(String toolCallId, String label, boolean fromTurnPhase, boolean updateOnly) {
        String clean = label == null ? "" : label.trim();
        if (clean.isEmpty()) return;
        String id = toolCallId == null ? "" : toolCallId.trim();
        if (!id.isEmpty()) {
            for (int i = swarmSteps.size() - 1; i >= 0; i--) {
                SwarmStep existing = swarmSteps.get(i);
                if (id.equals(existing.toolCallId())) {
                    if (existing.running()) {
                        if (existing.label().equals(clean)) return;
                        if (!fromTurnPhase || clean.length() > existing.label().length()) {
                            swarmSteps.set(i, new SwarmStep(id, clean, true, false));
                        }
                    }
                    return;
                }
            }
            swarmSteps.add(new SwarmStep(id, clean, true, false));
            while (swarmSteps.size() > MAX_SWARM_STEPS) swarmSteps.remove(0);
            return;
        }
        if (!swarmSteps.isEmpty()) {
            SwarmStep last = swarmSteps.get(swarmSteps.size() - 1);
            if (last.running()) {
                if (last.label().equals(clean)) return;
                if (updateOnly) {
                    swarmSteps.set(swarmSteps.size() - 1, new SwarmStep(last.toolCallId(), clean, true, false));
                    return;
                }
                if (fromTurnPhase) {
                    if (clean.length() > last.label().length() && clean.startsWith(last.label())) {
                        swarmSteps.set(swarmSteps.size() - 1, new SwarmStep(last.toolCallId(), clean, true, false));
                    }
                    return;
                }
            }
        }
        swarmSteps.add(new SwarmStep("", clean, true, false));
        while (swarmSteps.size() > MAX_SWARM_STEPS) swarmSteps.remove(0);
    }

    private void completeSwarmStep(String toolCallId, String label, boolean failed) {
        String id = toolCallId == null ? "" : toolCallId.trim();
        if (!id.isEmpty()) {
            for (int i = swarmSteps.size() - 1; i >= 0; i--) {
                SwarmStep s = swarmSteps.get(i);
                if (s.running() && id.equals(s.toolCallId())) {
                    swarmSteps.set(i, new SwarmStep(id, s.label(), false, failed));
                    return;
                }
            }
        }
        String clean = label == null ? "" : label.trim();
        for (int i = swarmSteps.size() - 1; i >= 0; i--) {
            SwarmStep s = swarmSteps.get(i);
            if (!s.running()) continue;
            if (clean.isEmpty() || s.label().equals(clean) || s.label().startsWith(clean)) {
                swarmSteps.set(i, new SwarmStep(s.toolCallId(), s.label(), false, failed));
                return;
            }
        }
        for (int i = swarmSteps.size() - 1; i >= 0; i--) {
            SwarmStep s = swarmSteps.get(i);
            if (s.running()) {
                swarmSteps.set(i, new SwarmStep(s.toolCallId(), s.label(), false, failed));
                return;
            }
        }
    }

    private boolean mergesQueue() { return "antigravity-acp".equals(backend); }

    private void syncQueue() {
        for (Row row : rows) queue.deliver(row, mergesQueue());
        if (running) return;
        if (hasMore) queue.dropBefore(rows.stream().mapToLong(r -> r.time).filter(t -> t > 0).min().orElse(0));
        queue.turnEnded();
    }

    /** Show a message immediately before the desktop confirms it. */
    Row enqueueMessage(String text, List<Picture> pictures, List<String> attachments) {
        return enqueueMessage(text, pictures, attachments, "", true);
    }

    Row enqueueMessage(String text, List<Picture> pictures, List<String> attachments, String clientMsgId, boolean steer) {
        Row row = new Row(text, pictures, attachments, clientMsgId);
        queue.add(row, rows.stream().mapToLong(r -> r.time).max().orElse(0), clientMsgId, steer);
        return row;
    }

    void prepend(JSONObject page) {
        rows.addAll(0, historyRows(array(page, "messages")));
        cursor = page.optJSONObject("cursor");
        hasMore = page.optBoolean("hasMore") && cursor != null;
        dirtyCommandRows.clear();
        historyVersion++;
    }

    static ArrayList<Row> historyRows(JSONArray msgs) {
        ArrayList<Row> result = new ArrayList<>();
        for (int i = 0; i < msgs.length(); i++) {
            JSONObject message = msgs.optJSONObject(i);
            Row next = row(message);
            if (next != null) result.add(next);
            if (message != null && "assistant".equals(message.optString("role"))) {
                JSONArray list = message.optJSONArray("commands");
                if (list != null) for (int j = 0; j < list.length(); j++) addCommand(result, list.optJSONObject(j));
            }
        }
        return result;
    }

    private static Row commandRow(List<Step> steps) {
        return new Row(false, false, "", Collections.emptyList(), 0, new Commands(steps));
    }

    private static void addCommand(ArrayList<Row> rows, JSONObject command) {
        if (command == null) return;
        Commands prior = rows.isEmpty() ? null : rows.get(rows.size() - 1).commands;
        ArrayList<Step> steps = prior == null ? new ArrayList<>() : new ArrayList<>(prior.steps);
        steps.add(Step.from(command));
        if (prior == null) rows.add(commandRow(steps));
        else rows.set(rows.size() - 1, commandRow(steps));
    }

    // Multiple tools can finish in a different order from the one they started in.
    private void activity(JSONObject command) {
        if (command == null) return;
        Step next = Step.from(command);
        if (!next.ref.isEmpty()) {
            for (int i = rows.size() - 1; i >= 0; i--) {
                Commands group = rows.get(i).commands;
                if (group == null) continue;
                for (int j = group.count() - 1; j >= 0; j--) {
                    Step prior = group.steps.get(j);
                    if (!prior.ref.equals(next.ref)) continue;
                    if (prior.revision >= next.revision) return;
                    ArrayList<Step> steps = new ArrayList<>(group.steps);
                    steps.set(j, next);
                    rows.set(i, commandRow(steps));
                    if (i != rows.size() - 1) dirtyCommandRows.add(i);
                    return;
                }
            }
        }
        addCommand(rows, command);
    }

    private void stopActivities() {
        for (int i = rows.size() - 1; i >= 0; i--) {
            Commands group = rows.get(i).commands;
            if (group == null || group.steps.stream().noneMatch(Step::running)) continue;
            ArrayList<Step> steps = new ArrayList<>(group.steps);
            steps.replaceAll(s -> s.running
                    ? new Step(s.ref, s.label, s.revision + 1, false, false, true, s.summary, s.target, s.elapsedMs) : s);
            rows.set(i, commandRow(steps));
            dirtyCommandRows.add(i);
        }
    }

    private static Row row(JSONObject m) {
        return row(m, "");
    }

    private static Row row(JSONObject m, String eventClientMsgId) {
        if (m == null) return null;
        boolean user = "user".equals(m.optString("role"));
        if (!user && !"assistant".equals(m.optString("role"))) return null;
        StringBuilder text = new StringBuilder();
        List<Picture> pictures = Collections.emptyList();
        Object content = m.opt("content");
        ThinkingFilter.State filterState = user ? null : new ThinkingFilter.State();
        if (content instanceof String s) {
            text.append(user ? ThinkingFilter.stripDcpTags(s) : ThinkingFilter.strip(s, filterState));
        }
        if (content instanceof JSONArray parts) {
            for (int i = 0; i < parts.length(); i++) {
                JSONObject part = parts.optJSONObject(i);
                if (part == null) continue;
                String partType = part.optString("type");
                if ("text".equals(partType)) {
                    String rawPart = part.optString("text");
                    String cleanedPart = user ? ThinkingFilter.stripDcpTags(rawPart)
                            : ThinkingFilter.strip(rawPart, filterState);
                    if (!cleanedPart.isEmpty()) {
                        if (text.length() > 0) text.append("\n\n");
                        text.append(cleanedPart);
                    }
                } else if ("image".equals(partType) || "remoteImage".equals(partType)) {
                    String data = part.optString("data");
                    String path = part.optString("path");
                    if (data.isEmpty() && path.isEmpty()) continue;
                    if (pictures.isEmpty()) pictures = new ArrayList<>();
                    Picture picture = new Picture(path, data, part.optString("mimeType", "image/png"));
                    if (path.isEmpty() || !pictures.contains(picture)) pictures.add(picture);
                }
            }
        }
        if (user && (text.indexOf("[[pi-desktop:auto-retry]]") >= 0
                || text.indexOf("[[pi-desktop:restart-recovery]]") >= 0)) return null;
        String failure = m.optString("errorMessage");
        if (!failure.isEmpty()) text.append("\n").append(failure);
        String clean = text.toString().trim();
        List<String> extraAttachments = Collections.emptyList();
        if (user && m.has("attachments")) {
            JSONArray att = m.optJSONArray("attachments");
            if (att != null && att.length() > 0) {
                extraAttachments = new ArrayList<>(att.length());
                for (int i = 0; i < att.length(); i++) {
                    String name = att.optString(i).trim();
                    if (!name.isEmpty()) extraAttachments.add(name);
                }
            }
        }
        if (clean.isEmpty() && pictures.isEmpty() && extraAttachments.isEmpty()) return null;
        String cid = eventClientMsgId != null && !eventClientMsgId.isEmpty()
                ? eventClientMsgId : m.optString("clientMsgId");
        JSONObject selector = m.optJSONObject("remoteSelector");
        String entryId = firstNonEmpty(m.optString("__historyEntryId"),
                selector != null ? selector.optString("entryId") : "");
        String rawText = selector != null ? selector.optString("rawText") : "";
        return new Row(user, !failure.isEmpty(), clean, pictures, m.optLong("timestamp"), null,
                cid, entryId, rawText, extraAttachments);
    }

    private void approval(JSONObject event) {
        if (event == null || event.optString("id").isEmpty()) return;
        switch (event.optString("method")) {
            case "select", "confirm", "input", "editor" -> approvals.put(event.optString("id"), event);
        }
    }

    private void update(Row r) {
        if (r == null) return;
        Row last = rows.isEmpty() ? null : rows.get(rows.size() - 1);
        if (last != null && (last == streaming && !r.user
                || (r.time > 0 && r.time == last.time && last.user == r.user && last.text.equals(r.text)
                && last.pictures.equals(r.pictures) && last.attachments.equals(r.attachments)))) {
            rows.set(rows.size() - 1, r);
        } else rows.add(r);
        if (!r.user) streaming = r;
    }

    private void delta(JSONObject change) {
        if (change == null) return;
        int index = change.optInt("contentIndex");
        switch (change.optString("type")) {
            case "text_start" -> {
                partial.put(index, new StringBuilder());
                partialFilters.put(index, new ThinkingFilter.StreamFilter());
            }
            case "text_delta" -> {
                String chunk = change.optString("delta");
                partial.computeIfAbsent(index, k -> new StringBuilder()).append(chunk);
            }
            case "text_end" -> {
                if (change.opt("content") instanceof String content) {
                    partial.put(index, new StringBuilder(content));
                    partialFilters.put(index, new ThinkingFilter.StreamFilter());
                }
            }
            default -> { return; }
        }
        pendingText = true;
    }

    private static boolean hasEmptyTextContent(JSONObject message) {
        if (message == null) return true;
        Object content = message.opt("content");
        if (content == null || content == JSONObject.NULL) return true;
        if (content instanceof String s) return ThinkingFilter.strip(s).trim().isEmpty();
        if (content instanceof JSONArray parts) {
            ThinkingFilter.State st = new ThinkingFilter.State();
            for (int i = 0; i < parts.length(); i++) {
                JSONObject p = parts.optJSONObject(i);
                if (p != null && "text".equals(p.optString("type"))
                        && !ThinkingFilter.strip(p.optString("text"), st).trim().isEmpty())
                    return false;
            }
            return true;
        }
        return true;
    }

    private String accumulatedText() {
        if (partial.isEmpty()) return "";
        if (partial.size() == 1) {
            Map.Entry<Integer, StringBuilder> entry = partial.firstEntry();
            ThinkingFilter.StreamFilter filter = partialFilters.computeIfAbsent(
                    entry.getKey(), k -> new ThinkingFilter.StreamFilter());
            return filter.process(entry.getValue().toString());
        }
        StringBuilder joined = new StringBuilder();
        for (Map.Entry<Integer, StringBuilder> entry : partial.entrySet()) {
            ThinkingFilter.StreamFilter filter = partialFilters.computeIfAbsent(
                    entry.getKey(), k -> new ThinkingFilter.StreamFilter());
            String part = filter.process(entry.getValue().toString());
            if (part.isEmpty()) continue;
            if (joined.length() > 0) joined.append("\n\n");
            joined.append(part);
        }
        return joined.toString();
    }

    // Keep token deltas in their builders until the next paint or message boundary.
    void flushText() {
        if (!pendingText) return;
        pendingText = false;
        String text = accumulatedText();
        if (!text.trim().isEmpty()) {
            clearTurnPhase();
            update(new Row(false, false, text, Collections.emptyList(), 0, null, ""));
        }
    }

    private void applyTurnPhase(JSONObject e) {
        String phase = e.optString("phase");
        if ("ready".equals(phase)) {
            if (activeTools.isEmpty()) clearTurnPhase();
            return;
        }
        if ("thinking".equals(phase) || "responding".equals(phase)) {
            turnPhase = phase;
            phaseLabel = "";
            activity = "";
            return;
        }
        String label = e.optString("label");
        String toolName = e.optString("toolName");
        String target = e.optString("target");
        String toolCallId = e.optString("toolCallId");
        int count = e.optInt("count");
        turnPhase = phase;
        String resolved = label;
        if (resolved.isEmpty()) {
            resolved = switch (phase) {
                case "tool" -> {
                    String t = toolLabel(toolName, "", "", target);
                    yield t.isEmpty() ? (count > 1 ? "正在执行 " + count + " 项工具" : "正在执行工具") : t;
                }
                case "retrying" -> count > 0 ? "正在重试（第 " + count + " 次）…" : "正在重试…";
                case "compacting" -> "正在整理上下文…";
                case "connecting" -> "正在连接 Antigravity…";
                case "loading_session" -> "正在加载会话…";
                case "waiting" -> "等待确认…";
                default -> "";
            };
        }
        phaseLabel = resolved;
        activity = resolved;
        if ("tool".equals(phase) && isSwarmTool(toolName) && !resolved.isEmpty()) {
            recordSwarmStepStart(toolCallId, resolved, true, false);
        }
    }

    void event(JSONObject e) {
        enqueue(e);
        flushText();
    }

    void enqueue(JSONObject e) {
        if (e == null) return;
        String type = e.optString("type");
        if ("message_update".equals(type) && e.optJSONObject("message") == null) {
            delta(e.optJSONObject("assistantMessageEvent"));
            return;
        }
        flushText();
        if ("turn_phase".equals(type) || "acp_phase".equals(type)) {
            applyTurnPhase(e);
            return;
        }
        if ("acp_plan_update".equals(type)) {
            JSONArray entries = e.optJSONArray("entries");
            if (entries == null) entries = e.optJSONArray("plan");
            applyPlan(entries);
            return;
        }
        if ("session_meta_update".equals(type)) {
            metaUpdate(e);
            return;
        }
        if (type.startsWith("tool_execution_")) {
            boolean hasCommand = e.has("command") && e.optJSONObject("command") != null;
            if (hasCommand) activity(e.optJSONObject("command"));
            String toolCallId = e.optString("toolCallId");
            String toolName = e.optString("toolName");
            String title = firstNonEmpty(e.optString("title"), e.optString("label"));
            String kind = e.optString("kind");
            String target = firstNonEmpty(e.optString("target"), toolTargetFromArgs(e.optJSONObject("args"), toolName));
            if ("tool_execution_end".equals(type)) {
                String key = resolveActiveToolKey(toolCallId, toolName, false);
                activeTools.remove(key);
                if (isSwarmTool(toolName)) {
                    String endLbl = toolLabel(toolName, title, kind, target);
                    completeSwarmStep(toolCallId, endLbl, e.optBoolean("isError"));
                }
                refreshActiveToolPhase();
            } else {
                boolean isUpdate = "tool_execution_update".equals(type);
                String lbl = toolLabel(toolName, title, kind, target);
                String key = resolveActiveToolKey(toolCallId, toolName, !isUpdate);
                ActiveTool prev = activeTools.get(key);
                String effectiveLabel = !lbl.isEmpty() ? lbl : (prev != null ? prev.label() : "");
                boolean effectiveHasCmd = hasCommand || (prev != null && prev.hasCommand());
                activeTools.put(key, new ActiveTool(key, toolName, title, kind, target, effectiveLabel, effectiveHasCmd));
                if (!effectiveLabel.isEmpty()) {
                    turnPhase = "tool";
                    phaseLabel = effectiveLabel;
                }
                if (isSwarmTool(toolName)) {
                    recordSwarmStepStart(toolCallId,
                            effectiveLabel.isEmpty() ? toolLabel(toolName, "", "", "") : effectiveLabel,
                            false, isUpdate);
                }
                activity = effectiveHasCmd ? "" : effectiveLabel;
            }
            return;
        }
        switch (type) {
            case "plan_mode" -> planMode = e.optBoolean("enabled");
            case "fast_mode" -> fastMode = e.optBoolean("enabled");
            case "swarm_mode" -> swarmMode = e.optBoolean("enabled");
            case "agent_start", "prompt_sent" -> {
                running = true;
                lastAborted = false;
                clearTurnPhase();
                activeTools.clear();
                swarmSteps.clear();
                planStepsList.clear();
                queue.turnStarted();
            }
            case "agent_end", "agent_settled", "__rpc_exit__" -> {
                running = false;
                if ("agent_settled".equals(type)) lastAborted = e.optBoolean("aborted");
                // A retry may follow agent_end and still deliver waiting messages.
                if (!"agent_end".equals(type)) queue.turnEnded();
                stopActivities();
                clearTurnPhase();
                activeTools.clear();
                swarmSteps.clear();
                if (!"agent_end".equals(type)) planStepsList.clear();
                clearPartial();
                streaming = null;
                started = false;
            }
            case "message_start", "message_end", "message_update" -> {
                JSONObject message = e.optJSONObject("message");
                if (message == null) return;
                if ("assistant".equals(message.optString("role"))) {
                    if ("message_start".equals(type) || !started) {
                        clearPartial();
                        if ("message_start".equals(type)) streaming = null;
                        started = true;
                    }
                    Row parsed = row(message);
                    boolean deltaComplete = "message_end".equals(type)
                            && (e.optBoolean("deltaComplete") || message.optBoolean("deltaComplete"));
                    boolean emptyContent = hasEmptyTextContent(message);
                    if ("message_end".equals(type) && emptyContent
                            && (deltaComplete || (streaming != null && !streaming.text.isEmpty() && !message.optString("errorMessage").isEmpty()))) {
                        String text = streaming != null && !streaming.text.isEmpty() ? streaming.text : accumulatedText();
                        String failure = message.optString("errorMessage");
                        if (!failure.isEmpty()) text = text.isEmpty() ? failure : text + "\n" + failure;
                        List<Picture> pics = parsed != null && !parsed.pictures.isEmpty() ? parsed.pictures
                                : (streaming != null ? streaming.pictures : Collections.emptyList());
                        boolean err = !failure.isEmpty() || (parsed != null && parsed.error);
                        long ts = message.optLong("timestamp", streaming != null ? streaming.time : 0);
                        if (!text.isEmpty() || !pics.isEmpty()) {
                            update(new Row(false, err, text, pics, ts, null, ""));
                        }
                    } else if (parsed != null) {
                        update(parsed);
                    }
                    if ("message_end".equals(type)) {
                        clearPartial();
                        streaming = null;
                        started = false;
                    }
                } else {
                    Row row = row(message, e.optString("clientMsgId"));
                    update(row);
                    if ("message_start".equals(type) || (row != null && !row.clientMsgId.isEmpty() && "message_end".equals(type)))
                        queue.deliver(row, mergesQueue());
                }
            }
            case "extension_ui_request" -> approval(e);
            case "extension_ui_resolved", "codex_ui_resolved" -> approvals.remove(e.optString("id"));
        }
    }
}
