package cn.pidesktop.remote;

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.List;

import static cn.pidesktop.remote.Wire.obj;

/** Prepares the selected computer's new chat without replacing the editor or capturing its focus. */
final class ComposerStartup {
    private final MainActivity activity;
    private JSONObject defaults;
    private List<String> projects = new ArrayList<>();
    private boolean live, supported, liveComposer;

    ComposerStartup(MainActivity activity) { this.activity = activity; }

    /** Switch pairing. Cached display data is never used to authorize a launch. */
    void select(Wire.Host host) {
        defaults = host == null ? null : StartPage.withPreference(host.composer,
                host.preferredProvider, host.preferredModelId, host.preferredThinking);
        projects = StartPage.projects(defaults);
        live = supported = liveComposer = false;
    }

    boolean hasLiveComposer() { return liveComposer && supported && defaults != null; }

    /** Persist the user's explicit model/kernel/thinking choice into both in-memory defaults and HostStore. */
    void rememberPreference(Wire.Host host, Conversation source) {
        if (host == null) return;
        JSONObject base = source != null && source.ready ? StartPage.display(source, projects) : defaults;
        JSONObject merged = StartPage.withPreference(base,
                host.preferredProvider, host.preferredModelId, host.preferredThinking);
        if (merged != null) {
            defaults = merged;
            activity.cacheComposer(merged);
        } else {
            activity.saveHostMetadata();
        }
    }

    List<String> projects() { return new ArrayList<>(projects); }

    /** Make a local editor immediately, before the network or runtime is ready. */
    Conversation page() {
        Conversation data = Conversation.pending(projects.isEmpty() ? "" : projects.get(0));
        StartPage.preview(data, defaults);
        return data;
    }

    /** The handshake is independent of the much larger session index. */
    void connected(JSONObject composer) {
        connected(composer, false);
    }

    void connected(JSONObject composer, boolean sameEpoch) {
        if (composer == null) {
            if (sameEpoch && liveComposer && defaults != null) {
                supported = true;
                return;
            }
            supported = false;
            liveComposer = false;
            return;
        }
        supported = true;
        liveComposer = true;
        Wire.Host host = activity.selected;
        defaults = host == null ? composer : StartPage.withPreference(composer,
                host.preferredProvider, host.preferredModelId, host.preferredThinking);
        Chat chat = activity.currentChat();
        if (chat != null) {
            if (chat.data.isPending()) StartPage.preview(chat.data, defaults);
            else {
                JSONObject k = defaults.optJSONObject("kernels");
                if (k != null) chat.data.kernels = k;
            }
        }
        index(defaults);
    }

    /** Apply the live order, preserving a manual selection while it remains available. */
    void index(JSONObject source) {
        List<String> entries = StartPage.projects(source);
        boolean changed = !live || !entries.equals(projects);
        live = true;
        projects = entries;
        Chat chat = activity.currentChat();
        if (chat == null || chat.data.start == null) return;
        Conversation data = chat.data;
        String target = data.start.project(entries, data.cwd);
        if (!changed) return;
        if (!target.equals(data.cwd)) {
            if (data.start.waiting() && !data.cwd.isEmpty()) {
                reset(chat, target, false);
                fail(chat, "项目已变化，请确认项目后重试");
                return;
            }
            if (data.cwd.isEmpty() && data.isPending()) data.cwd = target;
            else reset(chat, target, false);
        }
        chat.refreshMenu();
        // Defer speculative prepare_session RPC until user actually interacts/submits on New Chat.
        if (data.start.waiting()) prepare(chat);
        chat.render(false);
    }

    /** Keep the same views and draft when picking another listed project. */
    void choose(Chat chat, String path) {
        if (!chat.unstarted() || !projects.contains(path)) return;
        if (!path.equals(chat.data.cwd)) reset(chat, path, true);
        else chat.data.start.choose();
        chat.render(false);
        prepare(chat);
    }

    /** Release a speculative subscription. Its outstanding responses can no longer affect this page. */
    private void reset(Chat chat, String target, boolean chosen) {
        Conversation data = chat.data;
        if (!data.isPending()) activity.subscription(data.file, false);
        chat.cancelLoad();
        chat.cancelFirstMessage();
        data.start.reset(chosen);
        data.file = data.draftKey();
        data.ready = false;
        data.cwd = target;
        data.issue = "";
        StartPage.preview(data, defaults);
    }

    /** Re-authenticate the target on reconnect. A lost command must not run on a later connection. */
    void disconnected(Chat chat) {
        live = false;
        if (chat == null || chat.data.start == null) return;
        boolean interrupted = chat.data.start.waiting();
        reset(chat, chat.data.cwd, chat.data.start.chosen());
        if (interrupted) fail(chat, "连接已中断，操作未发送，请重试");
    }

    /** Release an idle unstarted prepared session on background pause so returning cleanly re-prepares. */
    void suspend(Chat chat) {
        live = false;
        if (chat == null || chat.data.start == null || chat.data.isPending() || chat.data.start.waiting()) return;
        Conversation data = chat.data;
        chat.cancelLoad();
        data.start.reset(data.start.chosen());
        data.file = data.draftKey();
        data.ready = false;
        data.issue = "";
    }

    /** Transparently replace an expired/evicted empty remote session with a fresh prepared session. */
    void recoverMissing(Chat chat, Runnable onReady, Runnable onAbort) {
        Conversation data = chat.data;
        chat.cancelLoad();
        String oldFile = data.file;
        data.recoveredFromFile = oldFile;
        String targetCwd = data.cwd;
        if (!projects.isEmpty() && (targetCwd.isEmpty() || !projects.contains(targetCwd))) {
            targetCwd = projects.get(0);
        }
        data.cwd = targetCwd;
        if (data.start == null) {
            String pendingKey = Conversation.newPendingKey();
            activity.migrateDraft(oldFile, pendingKey);
            data.start = new StartPage(pendingKey);
            if (!targetCwd.isEmpty() && (projects.isEmpty() || projects.contains(targetCwd))) {
                data.start.choose();
            }
            data.file = pendingKey;
        } else {
            data.start.reset(data.start.chosen());
            data.file = data.draftKey();
        }
        data.ready = false;
        data.issue = "";
        if (onReady != null) data.start.enqueue(onReady, onAbort);
        if (live) prepare(chat, true);
        else if (!activity.usable()) {
            data.start.reset(data.start.chosen());
        }
        chat.render(false);
    }

    /** Only a live project list can start a channel. Legacy hosts return a file, then a separate snapshot. */
    void prepare(Chat chat) { prepare(chat, false); }

    /** Explicit retries can reclaim an idle pool slot. Background work must never evict another chat. */
    private void prepare(Chat chat, boolean retry) {
        Conversation data = chat.data;
        if (data.start == null || !live || !activity.usable() || !data.isPending()) return;
        if (data.cwd.isEmpty() && !data.start.waiting()) return;
        Object request = data.start.begin();
        if (request == null) return;
        boolean warm = supported && !data.cwd.isEmpty();
        JSONObject command = obj("type", warm ? "prepare_session" : "new_session", "cwd", data.cwd,
                "interactive", retry || data.start.waiting());
        if (activity.selected != null) {
            JSONObject prefModel = activity.selected.preferredModelJson();
            if (prefModel != null) {
                try { command.put("model", prefModel); } catch (Exception ignored) {}
            }
            if (!activity.selected.preferredThinking.isEmpty()) {
                try { command.put("thinkingLevel", activity.selected.preferredThinking); } catch (Exception ignored) {}
            }
        }
        activity.fileCommand(command, result -> prepared(data, request, result));
    }

    /** Bind only the matching response, including when two starts finish out of order. */
    private void prepared(Conversation data, Object request, JSONObject result) {
        Chat chat = activity.currentChat();
        if (chat == null || chat.data != data || data.start == null || !data.start.current(request)) return;
        JSONObject info = result == null ? null : result.optJSONObject("data");
        if (info == null || !result.optBoolean("success") || info.optString("file").isEmpty()) {
            fail(chat, result == null ? "电脑未响应，请轻触重试" : result.optString("error", "新建会话失败，请轻触重试"));
            return;
        }
        if (!data.cwd.isEmpty() && !data.cwd.equals(info.optString("cwd"))) {
            fail(chat, "电脑返回的项目不一致，请重新选择项目");
            return;
        }
        data.created(info);
        JSONObject snapshot = info.optJSONObject("snapshot");
        if (snapshot != null && !data.file.equals(snapshot.optString("file"))) {
            fail(chat, "新会话与电脑返回的数据不一致，请重试");
        } else if (snapshot != null) chat.snapshot(snapshot);
        else {
            chat.watchLoad();
            activity.subscription(data.file, true);
        }
    }

    /** Keep failed starts visible and retryable. Refreshing an index must not retry them automatically. */
    void fail(Chat chat, String message) {
        reset(chat, chat.data.cwd, chat.data.start.chosen());
        chat.data.start.fail();
        chat.data.issue = message;
        chat.refreshMenu();
        chat.render(false);
    }

    /** A deliberate retry keeps the current text, project and attachments. */
    void retry(Chat chat) {
        chat.data.issue = "";
        chat.data.start.retry();
        if (live) prepare(chat, true);
        else activity.refresh();
        chat.render(false);
    }

    /** Only an authoritative new-session snapshot can refresh the next cold start's labels. */
    void ready(Chat chat) {
        Conversation data = chat.data;
        defaults = StartPage.display(data, projects);
        activity.cacheComposer(defaults);
        chat.refreshMenu();
        data.start.ready();
        // Defer composer_tools RPC until the user opens "+ -> 插件与技能" to avoid startup RTT noise.
    }
}
