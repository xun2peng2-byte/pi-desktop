package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.TreeMap;

/** In-memory, per-session view of the public transcript. Expanded command text is kept outside this model. */
final class Conversation {
    private static final int MAX_THINKING_CHARS = 32768;

    record Picture(String path, String data, String mediaType) {}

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
        final String text, thinking, clientMsgId;
        final List<Picture> pictures;
        final List<String> attachments;
        final Commands commands;
        final long time, thinkingStartMs, thinkingMs;

        Row(boolean user, boolean error, String text, List<Picture> pictures, long time) {
            this(user, error, text, pictures, time, null, "", false, 0, 0, "");
        }

        Row(boolean user, boolean error, String text, List<Picture> pictures, long time, Commands commands) {
            this(user, error, text, pictures, time, commands, "", false, 0, 0, "");
        }

        Row(boolean user, boolean error, String text, List<Picture> pictures, long time, Commands commands,
            String thinking, boolean thinkingActive, long thinkingStartMs, long thinkingMs, String clientMsgId) {
            this.user = user;
            this.error = error;
            this.attachments = user ? uploadedFiles(text) : Collections.emptyList();
            if (!attachments.isEmpty()) text = text.substring(0, text.lastIndexOf(FILE_LIST)).trim();
            this.text = user && (("[附件]".equals(text) && !attachments.isEmpty())
                    || ("[图片]".equals(text) && !pictures.isEmpty())) ? "" : text;
            this.pictures = pictures;
            this.commands = commands;
            this.time = time;
            this.thinking = thinking == null ? "" : thinking;
            this.thinkingActive = thinkingActive;
            this.thinkingStartMs = thinkingStartMs;
            this.thinkingMs = thinkingMs;
            this.clientMsgId = clientMsgId == null ? "" : clientMsgId;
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
            thinkingStartMs = 0;
            thinkingMs = 0;
            this.clientMsgId = clientMsgId == null ? "" : clientMsgId;
        }

        boolean hasThinking() { return !thinking.isEmpty() || thinkingActive; }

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
    MessageQueue queue = new MessageQueue();
    final LinkedHashMap<String, JSONObject> approvals = new LinkedHashMap<>();
    final TreeMap<Integer, StringBuilder> partial = new TreeMap<>();
    private final StringBuilder thinkingBuf = new StringBuilder();
    JSONArray models = new JSONArray(), levels = new JSONArray();
    JSONObject model = new JSONObject(), providers = new JSONObject(), kernels = new JSONObject();
    String cwd, title, backend, effort = "", issue = "", activity = "", selectionError = "";
    String turnPhase = "", phaseLabel = "";
    long phaseStartedAt;
    boolean running, ready, hasMore, previewOnly, lastAborted, forkSupported = true, recoveredMissing;
    String recoveredFromFile = "";
    StartPage start;
    boolean fileUploads, steerAttachments, fastMode, swarmMode, swarmModeSupported, planMode, planSupported, composerTools, fullAccess, fullAccessSupported;
    String permission = "";
    JSONArray acpModes = new JSONArray();
    JSONObject cursor;
    int historyVersion;
    private Row streaming;
    private boolean started, pendingText, thinkingActive;
    private long thinkingStartMs, thinkingElapsedMs;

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

    /** Concise human-readable label for Antigravity ACP, Codex, and Pi tool calls. */
    static String toolLabel(String toolName, String title, String kind, String target) {
        String cleanTarget = target == null ? "" : target.replaceAll("\\s+", " ").trim();
        if (cleanTarget.length() > 28) cleanTarget = cleanTarget.substring(0, 27) + "…";
        if (title != null && !title.trim().isEmpty()) {
            String cleanTitle = title.trim();
            if (!cleanTarget.isEmpty() && !cleanTitle.contains(cleanTarget)) return cleanTitle + " · " + cleanTarget;
            return cleanTitle;
        }
        String name = toolName == null ? "" : toolName.toLowerCase(Locale.ROOT).trim();
        String base = switch (name) {
            case "swarm" -> "蜂群调度";
            case "post_message" -> "蜂群发帖";
            case "read_board" -> "读取蜂群板";
            case "swarm_wait" -> "等待蜂群回复";
            case "view_file", "read_file", "view_file_outline", "view_code_item", "read" -> "正在查阅文件";
            case "grep_search", "find_by_name", "list_dir", "search", "glob", "grep" -> "正在搜索代码";
            case "write_to_file", "replace_file_content", "multi_replace_file_content", "apply_patch", "edit", "write" -> "正在修改文件";
            case "run_command", "command_status", "send_command_input", "bash", "shell", "terminal" -> "正在执行命令";
            case "search_web", "read_url_content", "web_search", "fetch_url" -> "正在检索资料";
            default -> {
                if (name.startsWith("browser_")) yield "正在操作浏览器";
                if (name.startsWith("mcp_")) yield "正在调用工具";
                yield switch (kind == null ? "" : kind.toLowerCase(Locale.ROOT)) {
                    case "read" -> "正在查阅文件";
                    case "search" -> "正在搜索代码";
                    case "edit" -> "正在修改文件";
                    case "execute" -> "正在执行命令";
                    case "fetch" -> "正在检索资料";
                    default -> "";
                };
            }
        };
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
        partial.clear();
        thinkingBuf.setLength(0);
        thinkingActive = false;
        thinkingStartMs = 0;
        thinkingElapsedMs = 0;
        pendingText = false;
        streaming = null;
        started = false;
        ArrayList<Row> nextRows = historyRows(array(bundle, "messages"));
        rows.clear();
        rows.addAll(nextRows);
        historyVersion++;
        syncQueue();
        approvals.clear();
        JSONArray list = array(payload, "interactions");
        for (int i = 0; i < list.length(); i++) approval(list.optJSONObject(i));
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
            if (payload.has("acpMode") || payload.has("model") || payload.has("thinkingLevel")
                    || payload.has("swarmMode") || payload.has("swarmModeSupported")) applySettings(payload);
        }
    }

    private void clearTurnPhase() {
        activity = "";
        turnPhase = "";
        phaseLabel = "";
        phaseStartedAt = 0;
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
                    if (i != rows.size() - 1) historyVersion++;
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
            historyVersion++;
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
        StringBuilder thought = new StringBuilder();
        List<Picture> pictures = Collections.emptyList();
        Object content = m.opt("content");
        if (content instanceof String s) text.append(s);
        if (content instanceof JSONArray parts) {
            for (int i = 0; i < parts.length(); i++) {
                JSONObject part = parts.optJSONObject(i);
                if (part == null) continue;
                String partType = part.optString("type");
                if ("text".equals(partType)) {
                    if (text.length() > 0) text.append("\n\n");
                    text.append(part.optString("text"));
                } else if (!user && "thinking".equals(partType)) {
                    String t = part.optString("thinking", part.optString("text"));
                    if (!t.isEmpty()) {
                        if (thought.length() > 0) thought.append("\n\n");
                        thought.append(t);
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
        String cleanThought = thought.toString().trim();
        if (clean.isEmpty() && pictures.isEmpty() && cleanThought.isEmpty()) return null;
        String cid = eventClientMsgId != null && !eventClientMsgId.isEmpty()
                ? eventClientMsgId : m.optString("clientMsgId");
        return new Row(user, !failure.isEmpty(), clean, pictures, m.optLong("timestamp"), null,
                cleanThought, false, 0, m.optLong("thinkingMs"), cid);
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

    private void finalizeThinking() {
        if (thinkingActive) {
            long elapsed = thinkingStartMs > 0 ? Math.max(0, System.currentTimeMillis() - thinkingStartMs) : 0;
            thinkingElapsedMs = Math.max(thinkingElapsedMs, elapsed);
            thinkingActive = false;
        }
    }

    private void delta(JSONObject change) {
        if (change == null) return;
        int index = change.optInt("contentIndex");
        switch (change.optString("type")) {
            case "text_start" -> {
                finalizeThinking();
                partial.put(index, new StringBuilder());
            }
            case "text_delta" -> {
                String chunk = change.optString("delta");
                if (!chunk.isEmpty()) finalizeThinking();
                partial.computeIfAbsent(index, k -> new StringBuilder()).append(chunk);
            }
            case "text_end" -> {
                finalizeThinking();
                if (change.opt("content") instanceof String content) partial.put(index, new StringBuilder(content));
            }
            case "thinking_start" -> {
                if (!thinkingActive) {
                    thinkingActive = true;
                    if (thinkingStartMs == 0) thinkingStartMs = System.currentTimeMillis();
                }
                if (turnPhase.isEmpty()) {
                    turnPhase = "thinking";
                    phaseLabel = "思考中";
                    phaseStartedAt = thinkingStartMs;
                }
            }
            case "thinking_delta" -> {
                if (!thinkingActive) {
                    thinkingActive = true;
                    if (thinkingStartMs == 0) thinkingStartMs = System.currentTimeMillis();
                }
                String chunk = change.optString("delta");
                if (!chunk.isEmpty() && thinkingBuf.length() < MAX_THINKING_CHARS) {
                    int room = MAX_THINKING_CHARS - thinkingBuf.length();
                    thinkingBuf.append(chunk.length() <= room ? chunk : chunk.substring(0, room));
                }
            }
            case "thinking_end" -> {
                if (change.opt("content") instanceof String content && !content.isEmpty()) {
                    thinkingBuf.setLength(0);
                    thinkingBuf.append(content.length() <= MAX_THINKING_CHARS ? content : content.substring(0, MAX_THINKING_CHARS));
                }
                finalizeThinking();
            }
            default -> { return; }
        }
        pendingText = true;
    }

    private static boolean hasEmptyTextContent(JSONObject message) {
        if (message == null) return true;
        Object content = message.opt("content");
        if (content == null || content == JSONObject.NULL) return true;
        if (content instanceof String s) return s.trim().isEmpty();
        if (content instanceof JSONArray parts) {
            for (int i = 0; i < parts.length(); i++) {
                JSONObject p = parts.optJSONObject(i);
                if (p != null && "text".equals(p.optString("type")) && !p.optString("text").trim().isEmpty())
                    return false;
            }
            return true;
        }
        return true;
    }

    private String accumulatedText() {
        if (partial.isEmpty()) return "";
        return partial.size() == 1 ? partial.firstEntry().getValue().toString()
                : String.join("\n\n", partial.values());
    }

    // Keep token deltas in their builders until the next paint or message boundary.
    void flushText() {
        if (!pendingText) return;
        pendingText = false;
        String text = accumulatedText();
        String thought = thinkingBuf.toString();
        if (!text.isEmpty() || !thought.isEmpty() || thinkingActive) {
            update(new Row(false, false, text, Collections.emptyList(), 0, null,
                    thought, thinkingActive, thinkingStartMs, thinkingElapsedMs, ""));
        }
    }

    private void applyTurnPhase(JSONObject e) {
        String phase = e.optString("phase");
        String label = e.optString("label");
        String toolName = e.optString("toolName");
        String target = e.optString("target");
        int count = e.optInt("count");
        if (!phase.equals(turnPhase) || phaseStartedAt == 0) {
            turnPhase = phase;
            phaseStartedAt = System.currentTimeMillis();
        }
        String resolved = label;
        if (resolved.isEmpty()) {
            resolved = switch (phase) {
                case "thinking" -> "思考中";
                case "tool" -> {
                    String t = toolLabel(toolName, "", "", target);
                    yield t.isEmpty() ? (count > 1 ? "正在执行 " + count + " 项工具" : "正在执行工具") : t;
                }
                case "retrying" -> count > 0 ? "正在重试（第 " + count + " 次）…" : "正在重试…";
                case "compacting" -> "正在整理上下文…";
                case "responding" -> "";
                default -> "";
            };
        }
        phaseLabel = resolved;
        activity = resolved;
        if ("responding".equals(phase)) finalizeThinking();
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
        if ("turn_phase".equals(type)) {
            applyTurnPhase(e);
            return;
        }
        if ("session_meta_update".equals(type)) {
            metaUpdate(e);
            return;
        }
        if (type.startsWith("tool_execution_") && e.has("command")) {
            activity(e.optJSONObject("command"));
            if ("tool_execution_end".equals(type)) {
                activity = "";
                if ("tool".equals(turnPhase)) { turnPhase = ""; phaseLabel = ""; }
            } else {
                String lbl = toolLabel(e.optString("toolName"), e.optString("title"), e.optString("kind"), e.optString("target"));
                if (!lbl.isEmpty()) {
                    turnPhase = "tool";
                    phaseLabel = lbl;
                    if (phaseStartedAt == 0) phaseStartedAt = System.currentTimeMillis();
                }
                activity = "";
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
                phaseStartedAt = System.currentTimeMillis();
                queue.turnStarted();
            }
            case "agent_end", "agent_settled", "__rpc_exit__" -> {
                running = false;
                if ("agent_settled".equals(type)) lastAborted = e.optBoolean("aborted");
                // A retry may follow agent_end and still deliver waiting messages.
                if (!"agent_end".equals(type)) queue.turnEnded();
                finalizeThinking();
                if (streaming != null && streaming.thinkingActive) {
                    update(new Row(false, streaming.error, streaming.text, streaming.pictures, streaming.time, null,
                            streaming.thinking, false, streaming.thinkingStartMs, thinkingElapsedMs, ""));
                }
                stopActivities();
                clearTurnPhase();
                partial.clear();
                thinkingBuf.setLength(0);
                thinkingStartMs = 0;
                thinkingElapsedMs = 0;
                streaming = null;
                started = false;
            }
            case "message_start", "message_end", "message_update" -> {
                JSONObject message = e.optJSONObject("message");
                if (message == null) return;
                if ("assistant".equals(message.optString("role"))) {
                    if ("message_start".equals(type) || !started) {
                        partial.clear();
                        thinkingBuf.setLength(0);
                        thinkingActive = false;
                        thinkingStartMs = 0;
                        thinkingElapsedMs = 0;
                        if ("message_start".equals(type)) streaming = null;
                        started = true;
                    }
                    if ("message_end".equals(type)) finalizeThinking();
                    Row parsed = row(message);
                    boolean deltaComplete = "message_end".equals(type)
                            && (e.optBoolean("deltaComplete") || message.optBoolean("deltaComplete"));
                    String keptThinking = thinkingBuf.length() > 0 ? thinkingBuf.toString()
                            : (streaming != null ? streaming.thinking : "");
                    long keptMs = thinkingElapsedMs > 0 ? thinkingElapsedMs
                            : (streaming != null ? streaming.thinkingMs : 0);
                    if (deltaComplete && hasEmptyTextContent(message)) {
                        String text = streaming != null && !streaming.text.isEmpty() ? streaming.text : accumulatedText();
                        String failure = message.optString("errorMessage");
                        if (!failure.isEmpty()) text = text.isEmpty() ? failure : text + "\n" + failure;
                        List<Picture> pics = parsed != null && !parsed.pictures.isEmpty() ? parsed.pictures
                                : (streaming != null ? streaming.pictures : Collections.emptyList());
                        boolean err = !failure.isEmpty() || (parsed != null && parsed.error);
                        long ts = message.optLong("timestamp", streaming != null ? streaming.time : 0);
                        String thought = parsed != null && !parsed.thinking.isEmpty() ? parsed.thinking : keptThinking;
                        if (!text.isEmpty() || !pics.isEmpty() || !thought.isEmpty()) {
                            update(new Row(false, err, text, pics, ts, null, thought, false, 0, keptMs, ""));
                        }
                    } else if (parsed != null) {
                        if (parsed.thinking.isEmpty() && !keptThinking.isEmpty()) {
                            parsed = new Row(false, parsed.error, parsed.text, parsed.pictures, parsed.time, null,
                                    keptThinking, false, 0, keptMs, "");
                        }
                        update(parsed);
                    }
                    if ("message_end".equals(type)) {
                        partial.clear();
                        thinkingBuf.setLength(0);
                        thinkingActive = false;
                        thinkingStartMs = 0;
                        thinkingElapsedMs = 0;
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
            case "tool_execution_start", "tool_execution_update" -> {
                String lbl = toolLabel(e.optString("toolName"), e.optString("title"), e.optString("kind"), e.optString("target"));
                activity = lbl;
                if (!lbl.isEmpty()) {
                    if (!"tool".equals(turnPhase)) phaseStartedAt = System.currentTimeMillis();
                    turnPhase = "tool";
                    phaseLabel = lbl;
                }
            }
            case "tool_execution_end" -> {
                activity = "";
                if ("tool".equals(turnPhase)) { turnPhase = ""; phaseLabel = ""; }
            }
            case "extension_ui_request" -> approval(e);
            case "extension_ui_resolved", "codex_ui_resolved" -> approvals.remove(e.optString("id"));
        }
    }
}
