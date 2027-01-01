package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.TreeMap;

/** In-memory, per-session view of the public transcript. Expanded command text is kept outside this model. */
final class Conversation {
    record Picture(String path, String data, String mediaType) {}
    record Step(String ref, String label, int revision, boolean running, boolean failed, boolean stopped) {
        static Step from(JSONObject value) {
            return new Step(value.optString("ref"), value.optString("label", "终端命令"), value.optInt("revision"),
                    value.optBoolean("running"), value.optBoolean("failed"), value.optBoolean("stopped"));
        }
        boolean operation() { return label.startsWith("窗口") || label.startsWith("浏览器"); }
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
            if (steps.stream().anyMatch(Step::running)) return operations ? "正在执行操作" : "正在运行命令";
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
        final boolean user, error;
        final String text;
        final List<Picture> pictures;
        final List<String> attachments;
        final Commands commands;
        final long time;
        Row(boolean user, boolean error, String text, List<Picture> pictures, long time) {
            this(user, error, text, pictures, time, null);
        }
        Row(boolean user, boolean error, String text, List<Picture> pictures, long time, Commands commands) {
            this.user = user;
            this.error = error;
            this.attachments = user ? uploadedFiles(text) : Collections.emptyList();
            if (!attachments.isEmpty()) text = text.substring(0, text.lastIndexOf(FILE_LIST)).trim();
            this.text = user && (("[附件]".equals(text) && !attachments.isEmpty())
                    || ("[图片]".equals(text) && !pictures.isEmpty())) ? "" : text;
            this.pictures = pictures;
            this.commands = commands;
            this.time = time;
        }
        /** A local message. Its attachments have names but no desktop paths yet. */
        Row(String text, List<Picture> pictures, List<String> attachments) {
            user = true;
            error = false;
            this.text = text;
            this.pictures = pictures;
            this.attachments = attachments;
            commands = null;
            time = 0;
        }
    }

    // Only collapse the exact, host-generated attachment footer. These are
    // display names, never paths to pass back to the remote file reader.
    private static final String FILE_LIST = "\n\n我附加了以下文件（可用工具直接读取）：\n";
    static List<String> uploadedFiles(String text) {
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
    JSONArray models = new JSONArray(), levels = new JSONArray();
    JSONObject model = new JSONObject(), providers = new JSONObject();
    String cwd, title, backend, effort = "", issue = "", activity = "";
    boolean running, ready, hasMore;
    StartPage start;
    boolean fileUploads, steerAttachments, fastMode, planMode, planSupported, composerTools, fullAccess, fullAccessSupported;
    String permission = "";
    JSONArray acpModes = new JSONArray();
    JSONObject cursor;
    int historyVersion;
    private Row streaming;
    private boolean started, pendingText;

    Conversation(JSONObject summary) {
        file = summary.optString("file");
        cwd = summary.optString("cwd");
        title = summary.optString("title");
        backend = summary.optString("backend");
        running = summary.optBoolean("running");
    }

    /** The draft keeps its local key until an action commits the prepared session. */
    static Conversation pending(String cwd) {
        Conversation page = new Conversation(Wire.obj("file", PENDING + java.util.UUID.randomUUID(), "cwd", cwd));
        page.start = new StartPage(page.file);
        return page;
    }

    String draftKey() { return start == null ? file : start.draftKey; }

    boolean isPending() { return isPending(file); }
    static boolean isPending(String file) { return file.startsWith(PENDING); }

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
        if (!id.isEmpty() && !"unknown".equals(id)) return id;
        return ready && models.length() == 0 ? "暂无可用模型" : "选择模型";
    }

    static String kernel(String backend) {
        return switch (backend) {
            case "codex", "codex-app-server" -> "Codex";
            case "google", "antigravity-acp" -> "Google";
            case "" -> "";
            default -> "Pi";
        };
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
        JSONObject current = state.optJSONObject("model");
        model = current == null ? new JSONObject() : current;
        fileUploads = payload.optBoolean("fileUploads");
        steerAttachments = payload.optBoolean("steerAttachments");
        fastMode = state.optBoolean("fastMode");
        planMode = state.optBoolean("planMode");
        planSupported = payload.optBoolean("planModeSupported", state.has("planMode"));
        fullAccess = state.optBoolean("fullAccess");
        fullAccessSupported = payload.optBoolean("fullAccessSupported");
        composerTools = payload.optBoolean("composerTools");
        permission = state.optString("permissionMode", state.optString("acpMode"));
        acpModes = array(state, "acpModes");
        JSONObject names = bundle.optJSONObject("providerNames");
        providers = names == null ? new JSONObject() : names;
        backend = state.optString("backend", model.optString("provider", backend));
        effort = state.optString("thinkingLevel");
        cwd = bundle.optString("cwd", cwd);
        if (state.has("isStreaming")) running = state.optBoolean("isStreaming");
        if (!running) activity = "";
        models = array(bundle, "models");
        levels = array(bundle, "thinkingLevels");
        JSONObject history = bundle.optJSONObject("history");
        cursor = history != null ? history.optJSONObject("cursor") : null;
        hasMore = history != null && history.optBoolean("hasMore") && cursor != null;
        partial.clear();
        pendingText = false;
        streaming = null;
        started = false;
        rows.clear();
        rows.addAll(historyRows(array(bundle, "messages")));
        historyVersion++;
        syncQueue();
        approvals.clear();
        JSONArray list = array(payload, "interactions");
        for (int i = 0; i < list.length(); i++) approval(list.optJSONObject(i));
    }

    /** Apply a lightweight settings update in place without rebuilding transcript history. */
    void applySettings(JSONObject settings) {
        if (settings == null) return;
        if (settings.has("model")) {
            JSONObject current = settings.optJSONObject("model");
            model = current == null ? new JSONObject() : current;
        }
        if (settings.has("backend") && !settings.isNull("backend"))
            backend = settings.optString("backend", model.optString("provider", backend));
        if (settings.has("fastMode")) fastMode = settings.optBoolean("fastMode");
        if (settings.has("planMode")) planMode = settings.optBoolean("planMode");
        if (settings.has("fullAccess")) fullAccess = settings.optBoolean("fullAccess");
        if (!settings.isNull("permissionMode")) permission = settings.optString("permissionMode");
        else if (!settings.isNull("acpMode")) permission = settings.optString("acpMode");
        if (settings.has("acpModes")) acpModes = array(settings, "acpModes");
        if (settings.has("thinkingLevel") && !settings.isNull("thinkingLevel"))
            effort = settings.optString("thinkingLevel");
        if (settings.has("thinkingLevels")) levels = array(settings, "thinkingLevels");
    }

    private boolean mergesQueue() { return "antigravity-acp".equals(backend); }

    private void syncQueue() {
        for (Row row : rows) queue.deliver(row, mergesQueue());
        if (running) return;
        if (hasMore) queue.dropBefore(rows.stream().mapToLong(r -> r.time).filter(t -> t > 0).min().orElse(0));
        queue.turnEnded();
    }

    /** Show a message for the running turn before the desktop confirms it. */
    Row enqueueMessage(String text, List<Picture> pictures, List<String> attachments) {
        Row row = new Row(text, pictures, attachments);
        queue.add(row, rows.stream().mapToLong(r -> r.time).max().orElse(0));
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
            steps.replaceAll(s -> s.running ? new Step(s.ref, s.label, s.revision + 1, false, false, true) : s);
            rows.set(i, commandRow(steps));
            historyVersion++;
        }
    }

    private static Row row(JSONObject m) {
        if (m == null) return null;
        boolean user = "user".equals(m.optString("role"));
        if (!user && !"assistant".equals(m.optString("role"))) return null;
        StringBuilder text = new StringBuilder();
        List<Picture> pictures = Collections.emptyList();
        Object content = m.opt("content");
        if (content instanceof String s) text.append(s);
        if (content instanceof JSONArray parts) {
            for (int i = 0; i < parts.length(); i++) {
                JSONObject part = parts.optJSONObject(i);
                if (part == null) continue;
                if ("text".equals(part.optString("type"))) {
                    if (text.length() > 0) text.append("\n\n");
                    text.append(part.optString("text"));
                }
                if ("image".equals(part.optString("type")) || "remoteImage".equals(part.optString("type"))) {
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
        if (clean.isEmpty() && pictures.isEmpty()) return null;
        return new Row(user, !failure.isEmpty(), clean, pictures, m.optLong("timestamp"));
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
            case "text_start" -> partial.put(index, new StringBuilder());
            case "text_delta" -> partial.computeIfAbsent(index, k -> new StringBuilder()).append(change.optString("delta"));
            case "text_end" -> {
                if (change.opt("content") instanceof String content) partial.put(index, new StringBuilder(content));
            }
            default -> { return; }
        }
        pendingText = true;
    }

    // Keep token deltas in their builders until the next paint or message boundary.
    void flushText() {
        if (!pendingText) return;
        pendingText = false;
        String text = partial.size() == 1 ? partial.firstEntry().getValue().toString()
                : String.join("\n\n", partial.values());
        if (!text.isEmpty()) update(new Row(false, false, text, Collections.emptyList(), 0));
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
        if (type.startsWith("tool_execution_") && e.has("command")) {
            activity(e.optJSONObject("command"));
            activity = "";
            return;
        }
        switch (type) {
            case "plan_mode" -> planMode = e.optBoolean("enabled");
            case "fast_mode" -> fastMode = e.optBoolean("enabled");
            case "agent_start", "prompt_sent" -> { running = true; activity = ""; queue.turnStarted(); }
            case "agent_end", "agent_settled", "__rpc_exit__" -> {
                running = false;
                // A retry may follow agent_end and still deliver waiting messages.
                if (!"agent_end".equals(type)) queue.turnEnded();
                stopActivities();
                activity = "";
                partial.clear();
                streaming = null;
                started = false;
            }
            case "message_start", "message_end", "message_update" -> {
                JSONObject message = e.optJSONObject("message");
                if (message == null) return;
                if ("assistant".equals(message.optString("role"))) {
                    if ("message_start".equals(type) || !started) {
                        partial.clear();
                        if ("message_start".equals(type)) streaming = null;
                        started = true;
                    }
                    update(row(message));
                    if ("message_end".equals(type)) {
                        partial.clear();
                        streaming = null;
                        started = false;
                    }
                } else {
                    Row row = row(message);
                    update(row);
                    if ("message_start".equals(type)) queue.deliver(row, mergesQueue());
                }
            }
            case "tool_execution_start" -> activity = switch (e.optString("toolName")) {
                case "apply_patch", "edit", "write" -> "正在修改文件";
                case "web_search" -> "正在检索资料";
                case "bash", "shell" -> "正在执行命令";
                default -> "";
            };
            case "tool_execution_end" -> activity = "";
            case "extension_ui_request" -> approval(e);
            case "extension_ui_resolved", "codex_ui_resolved" -> approvals.remove(e.optString("id"));
        }
    }
}
