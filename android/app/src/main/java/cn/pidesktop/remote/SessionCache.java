package cn.pidesktop.remote;

import android.content.Context;
import android.os.Handler;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.security.MessageDigest;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Set;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Wire.obj;

/**
 * Per-host encrypted cache of session_index (with revision) and lightweight tail snapshot of the last opened session.
 * All files are encrypted with HostStore's AndroidKeyStore AES-GCM key — zero plaintext on disk.
 */
final class SessionCache {
    private static final String DIR = "session-cache";
    private static final int MAX_CACHED_MESSAGES = 40;
    private static final int MAX_CACHED_TEXT_CHARS = 8000;

    record Snapshot(JSONObject index, int revision, String epoch, String lastFile, JSONObject lastSnapshot) {}

    private final Context appContext;
    private final HostStore store;
    private final Handler main;
    private final Map<String, Runnable> pendingWrites = new HashMap<>();

    SessionCache(Context context, HostStore store, Handler main) {
        this.appContext = context.getApplicationContext();
        this.store = store;
        this.main = main;
    }

    static void clearAll(Context context) {
        HostStore.STORE_IO.execute(() -> {
            File dir = new File(context.getCacheDir(), DIR);
            File[] files = dir.listFiles();
            if (files != null) for (File f : files) f.delete();
        });
    }

    void discard(Wire.Host host) {
        if (host == null) return;
        String key = host.sessionId;
        Runnable task = pendingWrites.remove(key);
        if (task != null) main.removeCallbacks(task);
        HostStore.STORE_IO.execute(() -> fileFor(appContext, key).delete());
    }

    void load(Wire.Host host, Consumer<Snapshot> callback) {
        if (host == null) { callback.accept(null); return; }
        String key = host.sessionId;
        HostStore.STORE_IO.execute(() -> {
            Snapshot result = null;
            try {
                File f = fileFor(appContext, key);
                if (f.isFile() && f.length() > 0 && f.length() < 4 * 1024 * 1024) {
                    String encrypted = new String(Files.readAllBytes(f.toPath()), StandardCharsets.UTF_8);
                    JSONObject parsed = new JSONObject(store.decryptRecord(encrypted));
                    result = new Snapshot(
                            parsed.optJSONObject("index"),
                            parsed.optInt("revision", 0),
                            parsed.optString("epoch"),
                            parsed.optString("lastFile"),
                            parsed.optJSONObject("lastSnapshot")
                    );
                }
            } catch (Exception ignored) {
                fileFor(appContext, key).delete();
            }
            Snapshot delivered = result;
            main.post(() -> callback.accept(delivered));
        });
    }

    /** Debounce encrypted disk writes off the UI thread. */
    void scheduleSave(Wire.Host host, JSONObject index, int revision, String epoch, Conversation open) {
        if (host == null || index == null) return;
        String key = host.sessionId;
        Runnable old = pendingWrites.remove(key);
        if (old != null) main.removeCallbacks(old);
        String indexCopy = index.toString();
        String savedEpoch = epoch == null ? "" : epoch;
        String lastFile = open != null && !open.isPending() ? open.file : "";
        JSONObject lightSnap = open != null && !open.isPending() && open.ready ? compactSnapshot(open) : null;
        String snapCopy = lightSnap == null ? null : lightSnap.toString();
        Runnable task = () -> {
            pendingWrites.remove(key);
            HostStore.STORE_IO.execute(() -> {
                try {
                    JSONObject doc = obj("revision", revision, "epoch", savedEpoch,
                            "index", new JSONObject(indexCopy), "lastFile", lastFile);
                    if (snapCopy != null) doc.put("lastSnapshot", new JSONObject(snapCopy));
                    String encrypted = store.encryptRecord(doc.toString(), false);
                    File target = fileFor(appContext, key);
                    File parent = target.getParentFile();
                    if (parent != null) parent.mkdirs();
                    File tmp = new File(parent, target.getName() + ".tmp");
                    Files.write(tmp.toPath(), encrypted.getBytes(StandardCharsets.UTF_8));
                    if (!tmp.renameTo(target)) {
                        Files.write(target.toPath(), encrypted.getBytes(StandardCharsets.UTF_8));
                        tmp.delete();
                    }
                } catch (Exception ignored) {}
            });
        };
        pendingWrites.put(key, task);
        main.postDelayed(task, 1200);
    }

    /** Build a compact, image-free snapshot payload suitable for instant cold-start preview. */
    static JSONObject compactSnapshot(Conversation data) {
        JSONArray messages = new JSONArray();
        int start = Math.max(0, data.rows.size() - MAX_CACHED_MESSAGES);
        for (int i = start; i < data.rows.size(); i++) {
            Conversation.Row row = data.rows.get(i);
            if (row.commands != null) {
                JSONArray cmds = new JSONArray();
                for (Conversation.Step step : row.commands.steps()) {
                    JSONObject cmd = obj("ref", step.ref(), "label", step.label(), "revision", step.revision(),
                            "running", false, "failed", step.failed(), "stopped", step.stopped(),
                            "summary", step.summary());
                    try {
                        if (!step.target().isEmpty()) cmd.put("target", step.target());
                        if (step.elapsedMs() >= 0) cmd.put("elapsed", step.elapsedMs());
                    } catch (JSONException ignored) {}
                    cmds.put(cmd);
                }
                messages.put(obj("role", "assistant", "content", "", "commands", cmds));
                continue;
            }
            String text = row.text.length() > MAX_CACHED_TEXT_CHARS
                    ? row.text.substring(0, MAX_CACHED_TEXT_CHARS) + "\n…" : row.text;
            JSONObject m = obj("role", row.user ? "user" : "assistant",
                    "content", row.error ? "" : text, "timestamp", row.time);
            try {
                if (row.error) m.put("errorMessage", text.isEmpty() ? "错误" : text);
                if (!row.clientMsgId.isEmpty()) m.put("clientMsgId", row.clientMsgId);
                if (!row.entryId.isEmpty()) m.put("__historyEntryId", row.entryId);
                if (row.user && !row.attachments.isEmpty()) {
                    JSONArray att = new JSONArray();
                    for (String name : row.attachments) att.put(name);
                    m.put("attachments", att);
                }
            } catch (JSONException ignored) {}
            messages.put(m);
        }
        JSONObject state = obj(
                "backend", data.backend,
                "model", data.model,
                "thinkingLevel", data.effort,
                "permissionMode", data.permission,
                "acpModes", data.acpModes,
                "planMode", data.planMode,
                "fastMode", data.fastMode,
                "swarmMode", data.swarmMode,
                "swarmModeSupported", data.swarmModeSupported,
                "fullAccess", data.fullAccess,
                "isStreaming", false
        );
        JSONObject bundle = obj(
                "cwd", data.cwd,
                "state", state,
                "models", data.models,
                "thinkingLevels", data.levels,
                "providerNames", data.providers,
                "messages", messages
        );
        return obj("file", data.file, "preview", true, "bundle", bundle,
                "fileUploads", data.fileUploads, "steerAttachments", data.steerAttachments,
                "planModeSupported", data.planSupported, "swarmModeSupported", data.swarmModeSupported,
                "fullAccessSupported", data.fullAccessSupported,
                "forkSupported", data.forkSupported,
                "composerTools", data.composerTools);
    }

    /** Apply a protocol v3 session_index_delta ({ revision, upserts, removed }) to an existing index cleanly. */
    static JSONObject applyIndexDelta(JSONObject current, JSONObject delta) {
        if (delta == null) return current;
        JSONObject base = current != null ? current : obj("sessions", new JSONArray(), "projects", new JSONArray());
        JSONArray existing = Conversation.array(base, "sessions");
        JSONArray upserts = Conversation.array(delta, "upserts");
        JSONArray removed = Conversation.array(delta, "removed");
        Set<String> drop = new HashSet<>();
        for (int i = 0; i < removed.length(); i++) {
            String f = removed.optString(i);
            if (!f.isEmpty()) drop.add(f);
        }
        LinkedHashMap<String, JSONObject> byFile = new LinkedHashMap<>();
        for (int i = 0; i < existing.length(); i++) {
            JSONObject item = existing.optJSONObject(i);
            if (item == null) continue;
            String file = item.optString("file");
            if (!file.isEmpty() && !drop.contains(file)) byFile.put(file, item);
        }
        for (int i = 0; i < upserts.length(); i++) {
            JSONObject item = upserts.optJSONObject(i);
            if (item == null) continue;
            String file = item.optString("file");
            if (!file.isEmpty()) byFile.put(file, item);
        }
        JSONArray nextSessions = new JSONArray();
        for (JSONObject item : byFile.values()) nextSessions.put(item);
        JSONObject next = new JSONObject();
        try {
            JSONArray projects = delta.has("projects") ? Conversation.array(delta, "projects")
                    : Conversation.array(base, "projects");
            next.put("projects", projects);
            next.put("sessions", nextSessions);
            if (delta.has("revision")) next.put("revision", delta.optInt("revision"));
            else if (base.has("revision")) next.put("revision", base.optInt("revision"));
            if (delta.has("activeFile")) {
                String activeFile = delta.optString("activeFile");
                if (!activeFile.isEmpty()) next.put("activeFile", activeFile);
            } else if (base.has("activeFile")) {
                String activeFile = base.optString("activeFile");
                if (!activeFile.isEmpty() && !drop.contains(activeFile)) next.put("activeFile", activeFile);
            }
        } catch (JSONException ignored) {}
        return next;
    }

    private static File fileFor(Context context, String sessionId) {
        String name;
        try {
            MessageDigest md = MessageDigest.getInstance("SHA-256");
            name = Attachment.hex(md.digest(Wire.utf8(sessionId))).substring(0, 24) + ".enc";
        } catch (Exception e) {
            name = Integer.toHexString(sessionId.hashCode()) + ".enc";
        }
        return new File(new File(context.getCacheDir(), DIR), name);
    }
}
