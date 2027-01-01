package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Wire.obj;

/** One editable page. Project selection and local drafts outlive speculative desktop requests. */
final class StartPage {
    /** One quick-action prompt starter shown on the empty start screen. */
    record Starter(String icon, String label, String prompt) {}

    private static final List<Starter> DEFAULT_STARTERS = List.of(
            new Starter("search", "排查代码", "帮我排查当前项目的代码问题，先梳理最近变更与潜在风险。"),
            new Starter("command", "运行测试", "运行当前项目的测试套件，并汇总通过与失败项。"),
            new Starter("plan", "总结变更", "总结当前工作区未提交的 Git 变更与核心改动点。"),
            new Starter("computer", "检查服务器", "检查当前工作区环境、服务状态与关键日志。")
    );

    static List<Starter> starters() { return DEFAULT_STARTERS; }

    final String draftKey;
    private boolean chosen;
    private Object flight;
    private boolean failed;
    private Runnable pendingAction;
    private Runnable pendingAbort;
    private JSONArray tools;
    private boolean readingTools;
    private Consumer<JSONObject> toolsMenu;

    StartPage(String draftKey) { this.draftKey = draftKey; }

    /** Preserve the desktop's order and ignore missing, non-string or duplicate project entries. */
    static List<String> projects(JSONObject source) {
        JSONArray paths = Conversation.array(source, "projects");
        LinkedHashSet<String> unique = new LinkedHashSet<>();
        for (int i = 0; i < paths.length(); i++) {
            if (paths.opt(i) instanceof String path && !path.trim().isEmpty()) unique.add(path);
        }
        return new ArrayList<>(unique);
    }

    /** Keep a manual choice while listed. Removed projects must never silently redirect a queued send. */
    String project(List<String> entries, String current) {
        if (chosen && entries.contains(current)) return current;
        return entries.isEmpty() ? "" : entries.get(0);
    }

    /** Change the target, invalidating callbacks from the previous project even on A → B → A. */
    void reset(boolean manual) {
        Runnable abort = pendingAbort;
        chosen = manual;
        flight = null;
        failed = false;
        tools = null;
        readingTools = false;
        toolsMenu = null;
        pendingAction = null;
        pendingAbort = null;
        if (abort != null) abort.run();
    }

    /** Begin at most once per project. A failed start requires an explicit retry. */
    Object begin() {
        if (flight != null || failed) return null;
        flight = new Object();
        return flight;
    }

    boolean chosen() { return chosen; }
    void choose() { chosen = true; }

    boolean current(Object request) { return flight == request; }
    boolean waiting() { return pendingAction != null; }

    /** Save one deliberate action while the channel starts. Never replay after a disconnect or failure. */
    void enqueue(Runnable action) {
        enqueue(action, null);
    }

    void enqueue(Runnable action, Runnable onAbort) {
        if (waiting()) throw new IllegalStateException("上一项操作尚未完成");
        pendingAction = action;
        pendingAbort = onAbort;
    }

    /** Consume before dispatch so a second snapshot cannot repeat a command. */
    void ready() {
        Runnable action = pendingAction;
        pendingAction = null;
        pendingAbort = null;
        if (action != null) action.run();
    }

    /** Cancel the waiting intent while retaining the caller's editable draft. */
    void fail() {
        reset(chosen);
        failed = true;
    }

    void retry() { failed = false; }

    static String backendOf(String provider) {
        if (provider == null || provider.isEmpty()) return "";
        return switch (provider) {
            case "codex-app-server", "codex" -> "codex";
            case "antigravity-acp" -> "antigravity-acp";
            default -> "pi";
        };
    }

    /** Overlay a user's remembered model/kernel/thinking choice onto composer defaults without inventing unavailable models. */
    static JSONObject withPreference(JSONObject base, String provider, String modelId, String thinkingLevel) {
        boolean hasModel = provider != null && !provider.isEmpty() && modelId != null && !modelId.isEmpty();
        boolean hasThinking = thinkingLevel != null && !thinkingLevel.isEmpty();
        if (!hasModel && !hasThinking) return base;
        JSONObject copy;
        try {
            copy = base != null ? new JSONObject(base.toString()) : new JSONObject();
            if (hasModel) {
                JSONArray models = copy.optJSONArray("models");
                JSONObject matched = null;
                if (models != null && models.length() > 0) {
                    for (int i = 0; i < models.length(); i++) {
                        JSONObject m = models.optJSONObject(i);
                        if (m != null && provider.equals(m.optString("provider")) && modelId.equals(m.optString("id"))) {
                            matched = m;
                            break;
                        }
                    }
                    if (matched != null) {
                        copy.put("model", matched);
                        copy.put("backend", backendOf(provider));
                        if (matched.has("levels")) {
                            JSONArray modelLevels = matched.optJSONArray("levels");
                            if (modelLevels != null) {
                                copy.put("levels", modelLevels);
                                copy.put("thinkingLevels", modelLevels);
                            }
                        }
                    }
                } else {
                    copy.put("model", obj("provider", provider, "id", modelId));
                    copy.put("backend", backendOf(provider));
                }
            }
            if (hasThinking) {
                JSONArray levels = copy.optJSONArray("thinkingLevels");
                if (levels == null) levels = copy.optJSONArray("levels");
                boolean compatible = levels == null || levels.length() == 0;
                if (!compatible) {
                    for (int i = 0; i < levels.length(); i++) {
                        if (thinkingLevel.equals(levels.optString(i))) { compatible = true; break; }
                    }
                }
                if (compatible) copy.put("effort", thinkingLevel);
            }
        } catch (Exception ignored) {
            return base;
        }
        return copy;
    }

    /** Public model metadata is a preview only. It never marks a session ready or grants permissions. */
    static void preview(Conversation page, JSONObject value) {
        if (value == null) return;
        JSONObject model = value.optJSONObject("model");
        if (model != null) page.model = model;
        page.models = Conversation.array(value, "models");
        page.effort = value.optString("effort", value.optString("thinkingLevel"));
        JSONArray levels = value.optJSONArray("thinkingLevels");
        if (levels == null) levels = value.optJSONArray("levels");
        if (levels == null && page.model.has("levels")) levels = page.model.optJSONArray("levels");
        page.levels = levels != null ? levels : new JSONArray();
        page.backend = value.optString("backend", page.model.optString("provider"));
        page.fastMode = value.optBoolean("fast", value.optBoolean("fastMode"));
        page.swarmModeSupported = "antigravity-acp".equals(page.backend) && value.optBoolean("swarmModeSupported");
        page.permission = value.optString("acpMode", value.optString("permission", value.optString("permissionMode")));
        page.acpModes = Conversation.array(value, "acpModes");
        JSONObject providers = value.optJSONObject("providers");
        if (providers == null) providers = value.optJSONObject("providerNames");
        if (providers != null) page.providers = providers;
        JSONObject kernels = value.optJSONObject("kernels");
        if (kernels != null) page.kernels = kernels;
    }

    /** Cache display fields only, never session identifiers, messages or elevated fullAccess permissions. */
    static JSONObject display(Conversation page, List<String> entries) {
        return obj(
                "projects", new JSONArray(entries),
                "backend", page.backend,
                "model", page.model,
                "models", page.models,
                "effort", page.effort,
                "levels", page.levels,
                "thinkingLevels", page.levels,
                "fast", page.fastMode,
                "swarmModeSupported", page.swarmModeSupported,
                "acpMode", page.permission,
                "acpModes", page.acpModes,
                "providers", page.providers,
                "kernels", page.kernels
        );
    }

    /** Share one catalog read between prefetch and an open popup. Discard superseded replies. */
    void catalog(Consumer<Consumer<JSONObject>> read, Consumer<JSONObject> menu) {
        if (tools != null) {
            if (menu != null) menu.accept(obj("success", true, "data", obj("tools", tools)));
            return;
        }
        if (menu != null) toolsMenu = menu;
        if (readingTools) return;
        readingTools = true;
        Object request = flight;
        read.accept(result -> {
            if (!current(request)) return;
            readingTools = false;
            if (result != null && result.optBoolean("success"))
                tools = Conversation.array(result.optJSONObject("data"), "tools");
            Consumer<JSONObject> target = toolsMenu;
            toolsMenu = null;
            if (target != null) target.accept(result);
            else if (tools == null) android.util.Log.w("PI Remote", "Composer tool prefetch failed");
        });
    }
}
