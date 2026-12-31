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
    final String draftKey;
    private boolean chosen;
    private Object flight;
    private boolean failed;
    private Runnable pendingAction;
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
        chosen = manual;
        flight = null;
        failed = false;
        tools = null;
        readingTools = false;
        toolsMenu = null;
        pendingAction = null;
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
        if (waiting()) throw new IllegalStateException("上一项操作尚未完成");
        pendingAction = action;
    }

    /** Consume before dispatch so a second snapshot cannot repeat a command. */
    void ready() {
        Runnable action = pendingAction;
        pendingAction = null;
        if (action != null) action.run();
    }

    /** Cancel the waiting intent while retaining the caller's editable draft. */
    void fail() {
        reset(chosen);
        failed = true;
    }

    void retry() { failed = false; }

    /** Public model metadata is a preview only. It never marks a session ready or grants permissions. */
    static void preview(Conversation page, JSONObject value) {
        if (value == null) return;
        JSONObject model = value.optJSONObject("model");
        if (model != null) page.model = model;
        page.models = Conversation.array(value, "models");
        page.effort = value.optString("effort");
        page.levels = Conversation.array(value, "levels");
        page.backend = page.model.optString("provider");
        page.fastMode = value.optBoolean("fast");
    }

    /** Cache display fields only, never session identifiers, messages or approvals. */
    static JSONObject display(Conversation page, List<String> entries) {
        return obj("projects", new JSONArray(entries), "model", page.model, "models", page.models,
                "effort", page.effort, "levels", page.levels, "fast", page.fastMode);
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
