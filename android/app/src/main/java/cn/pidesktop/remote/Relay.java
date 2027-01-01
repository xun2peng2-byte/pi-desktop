package cn.pidesktop.remote;

import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ThreadLocalRandom;
import java.util.concurrent.TimeUnit;

import okhttp3.OkHttpClient;
import okhttp3.Request;
import okhttp3.Response;
import okhttp3.WebSocket;
import okhttp3.WebSocketListener;

import static cn.pidesktop.remote.Wire.obj;

/** One connection per selected computer. Commands are never retried on an uncertain delivery. */
final class Relay {
    interface Listener {
        void status(String label, boolean ready);
        /** Temporary, and retried automatically. */
        void interrupted(String label);
        /** The open socket answered a probe. */
        void alive();
        /** Whether results of commands sent before an interruption are still expected. */
        boolean awaitingResults();
        /** Optional pipelined startup hints for protocol v3 hello_device. */
        JSONObject helloHints();
        /** Negotiated capabilities, whether hello_device already pipelined index/subscribe, and whether epoch matched. */
        void onConnected(JSONObject capabilities, boolean pipelined, String pipelinedFile, boolean sameEpoch);
        void receive(JSONObject payload);
        void refresh();
        void sendFailed(String id);
    }

    static final int PROBE_MS = 1200;
    private static final int AUTH_TIMEOUT_MS = 6000;
    private static final int RESYNC_DEBOUNCE_MS = 50;
    private static final int MAX_PENDING_CATCHUP = 64;
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false).build();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService writes = Executors.newSingleThreadExecutor();
    private final Listener listener;
    private final Wire.Host host;
    private final Wire wire;
    private final SyncTracker syncState;
    private final Runnable retry = this::connect;
    private final Runnable sync = this::syncGap;
    private final Runnable probeTimeout = () -> reconnect("网络连接失败");
    private final Runnable authTimeout = () -> reconnect("电脑没有响应");
    private volatile WebSocket socket;
    private long gapSinceSeq;
    private volatile long relaySeq;
    private int attempts;
    private int relayIndex;
    private boolean online, closed, greeting, opening, networkOffline, desktopResync;
    private String helloSubscribedFile = "";

    /** Pure, JVM-testable state machine for epoch/sequence tracking, catchup buffering, and resync_required races. */
    static final class SyncTracker {
        interface Sink {
            void onOnline(JSONObject readyPayload, JSONObject caps, boolean pipelined, boolean sameEpoch);
            void onRejected();
            void onDeliver(JSONObject payload);
            void onScheduleGap(long sinceSeq, boolean desktopResync);
            void onRefreshNow();
            void onSetCompressDeflate(boolean enabled);
        }

        private final String deviceId;
        private final Sink sink;
        private final LinkedHashSet<Long> sequences = new LinkedHashSet<>();
        private final List<JSONObject> pendingCatchup = new ArrayList<>();
        private String epoch = "";
        private long lastSeq;
        private boolean online;
        private boolean desktopResync;
        private boolean pendingResyncRequired;

        SyncTracker(String deviceId, Sink sink) {
            this.deviceId = deviceId;
            this.sink = sink;
        }

        String epoch() { return epoch; }
        long lastSeq() { return lastSeq; }
        boolean isOnline() { return online; }
        boolean isDesktopResync() { return desktopResync; }
        boolean hasPendingResyncRequired() { return pendingResyncRequired; }

        void resetConnection() {
            online = false;
            desktopResync = false;
            pendingResyncRequired = false;
            pendingCatchup.clear();
        }

        void onResyncRequired() {
            if (online) {
                pendingResyncRequired = false;
                sink.onRefreshNow();
            } else {
                pendingResyncRequired = true;
            }
        }

        void onCatchupMessage(JSONObject message) {
            if (message == null) return;
            String type = message.optString("type");
            if ("command_result".equals(type)) {
                if (recordCatchupSeq(message)) sink.onDeliver(message);
                return;
            }
            if (isReplayableCatchup(type)) {
                if (online) {
                    onPayload(message);
                } else if (pendingCatchup.size() < MAX_PENDING_CATCHUP) {
                    pendingCatchup.add(message);
                } else {
                    pendingResyncRequired = true;
                }
                return;
            }
            // Non-replayable frames (session_snapshot, session_index, screen_state, etc.) were already
            // decrypted (recorded in wire.seen) and dropped during catchup -> force full resync.
            if (!"device_ready".equals(type) && !"device_rejected".equals(type) && !"revoked".equals(type)) {
                if (online) sink.onRefreshNow();
                else pendingResyncRequired = true;
            }
        }

        /** Records seq for catchup command_result; returns false if already processed. */
        private boolean recordCatchupSeq(JSONObject message) {
            if (!message.has("seq")) return true;
            String current = message.optString("epoch");
            if (!epoch.isEmpty() && !current.isEmpty() && !current.equals(epoch)) return true;
            if (epoch.isEmpty() && !current.isEmpty()) epoch = current;
            long n = message.optLong("seq");
            if (!sequences.add(n)) return false;
            trimSequences();
            if (lastSeq > 0 && n > lastSeq + 1) {
                if (online) sink.onScheduleGap(lastSeq, desktopResync);
                else pendingResyncRequired = true;
            }
            lastSeq = Math.max(lastSeq, n);
            return true;
        }

        private void trimSequences() {
            while (sequences.size() > 1024) sequences.remove(sequences.iterator().next());
        }

        void onPayload(JSONObject value) {
            if (value == null) return;
            String type = value.optString("type");
            if ("device_ready".equals(type) || "device_rejected".equals(type) || "revoked".equals(type)) {
                if (!deviceId.equals(value.optString("deviceId", deviceId))) return;
                if (!"device_ready".equals(type)) {
                    sink.onRejected();
                    return;
                }
                String readyEpoch = value.optString("epoch");
                boolean sameEpoch = !readyEpoch.isEmpty() && readyEpoch.equals(epoch);
                if (online && (sameEpoch || readyEpoch.isEmpty())) {
                    if (value.has("seq")) {
                        long n = value.optLong("seq");
                        boolean added = sequences.add(n);
                        trimSequences();
                        if (added && lastSeq > 0 && n > lastSeq + 1) sink.onScheduleGap(lastSeq, desktopResync);
                        lastSeq = Math.max(lastSeq, n);
                    }
                    return;
                }
                JSONObject caps = value.optJSONObject("capabilities");
                boolean compress = caps != null && "deflate".equals(caps.optString("compress"));
                sink.onSetCompressDeflate(compress);
                desktopResync = caps != null && caps.optBoolean("resync");
                boolean pipelined = value.optInt("protocol") >= 3;
                if (!readyEpoch.isEmpty() && !readyEpoch.equals(epoch)) {
                    sequences.clear();
                    epoch = readyEpoch;
                    lastSeq = 0;
                }
                online = true;
                sink.onOnline(value, caps, pipelined, sameEpoch);
                if (!pendingCatchup.isEmpty()) {
                    List<JSONObject> buffered = new ArrayList<>(pendingCatchup);
                    pendingCatchup.clear();
                    for (JSONObject item : buffered) {
                        String itemEpoch = item.optString("epoch");
                        if (!itemEpoch.isEmpty() && !epoch.isEmpty() && !itemEpoch.equals(epoch)) continue;
                        onPayload(item);
                    }
                }
                if (value.has("seq")) {
                    long n = value.optLong("seq");
                    sequences.add(n);
                    trimSequences();
                    if (sameEpoch && lastSeq > 0 && n > lastSeq + 1 && !pendingResyncRequired) {
                        sink.onScheduleGap(lastSeq, desktopResync);
                    }
                    lastSeq = Math.max(lastSeq, n);
                }
                if (pendingResyncRequired) {
                    pendingResyncRequired = false;
                    sink.onRefreshNow();
                }
                return;
            }
            if (!online) return;
            if (value.optBoolean("ephemeral") && deviceId.equals(value.optString("deviceId", deviceId))) {
                sink.onDeliver(value);
                return;
            }
            if (!value.has("seq")) {
                if (isDirectType(type)) sink.onDeliver(value);
                return;
            }
            String current = value.optString("epoch");
            if (!current.equals(epoch)) {
                sequences.clear();
                epoch = current;
                lastSeq = 0;
            }
            long n = value.optLong("seq");
            if (!sequences.add(n)) return;
            trimSequences();
            if (lastSeq > 0 && n > lastSeq + 1) {
                sink.onScheduleGap(lastSeq, desktopResync);
            }
            lastSeq = Math.max(lastSeq, n);
            sink.onDeliver(value);
        }
    }

    Relay(Wire.Host computer, Listener listener) {
        this.host = computer;
        this.listener = listener;
        this.wire = new Wire(computer);
        this.syncState = new SyncTracker(computer.device, new SyncTracker.Sink() {
            @Override public void onOnline(JSONObject readyPayload, JSONObject caps, boolean pipelined, boolean sameEpoch) {
                main.removeCallbacks(authTimeout);
                desktopResync = syncState.isDesktopResync();
                online = true;
                attempts = 0;
                listener.status("已连接", true);
                listener.receive(readyPayload);
                listener.onConnected(caps, pipelined, helloSubscribedFile, sameEpoch);
            }

            @Override public void onRejected() {
                stop("设备已停用，请在电脑端重新配对");
            }

            @Override public void onDeliver(JSONObject payload) {
                listener.receive(payload);
            }

            @Override public void onScheduleGap(long sinceSeq, boolean useDesktopResync) {
                gapSinceSeq = sinceSeq;
                main.removeCallbacks(sync);
                main.postDelayed(sync, useDesktopResync ? RESYNC_DEBOUNCE_MS : 450);
            }

            @Override public void onRefreshNow() {
                main.removeCallbacks(sync);
                if (online) listener.refresh();
            }

            @Override public void onSetCompressDeflate(boolean enabled) {
                wire.setCompressDeflate(enabled);
            }
        });
    }

    String currentEpoch() { return syncState.epoch(); }
    long currentLastSeq() { return syncState.lastSeq(); }
    boolean isNetworkOffline() { return networkOffline; }
    private String currentRelayUrl() { return host.relays.get(Math.floorMod(relayIndex, host.relays.size())); }

    /** Build a desktop-compatible edit_message command payload (matches remote-control.js edit_message). */
    static JSONObject editMessageCommand(String file, String entryId, String rawText, String newMessage) {
        JSONObject cmd = obj("type", "edit_message",
                "file", file == null ? "" : file,
                "message", newMessage == null ? "" : newMessage.trim());
        try {
            if (entryId != null && !entryId.isEmpty()) cmd.put("entryId", entryId);
            if (rawText != null && !rawText.isEmpty()) cmd.put("rawText", rawText);
        } catch (Exception ignored) {}
        return cmd;
    }

    /** Send an edit_message request directly over the active relay connection. */
    boolean editMessage(String file, String entryId, String rawText, String newMessage, String localId) {
        JSONObject cmd = editMessageCommand(file, entryId, rawText, newMessage);
        if (localId != null && !localId.isEmpty()) {
            try { cmd.put("localId", localId); } catch (Exception ignored) {}
        }
        return send(cmd);
    }

    boolean editMessage(String file, String entryId, String rawText, String newMessage) {
        return editMessage(file, entryId, rawText, newMessage, null);
    }

    void connect() {
        if (closed) return;
        if (networkOffline) {
            detach();
            listener.interrupted("等待网络连接");
            return;
        }
        detach();
        opening = true;
        listener.interrupted("正在连接");
        try {
            Request request = new Request.Builder().url(currentRelayUrl()).build();
            socket = CLIENT.newWebSocket(request, new Callbacks());
        } catch (IllegalArgumentException badEndpoint) {
            opening = false;
            listener.status("中继地址无效，请重新扫码", false);
        }
    }

    private void detach() {
        WebSocket old = socket;
        socket = null;
        online = false;
        opening = false;
        greeting = false;
        desktopResync = false;
        wire.setCompressDeflate(false);
        syncState.resetConnection();
        main.removeCallbacks(retry);
        main.removeCallbacks(sync);
        main.removeCallbacks(authTimeout);
        main.removeCallbacks(probeTimeout);
        if (old != null && !old.close(1000, null)) old.cancel();
    }

    /** Reconnect now instead of waiting for the backoff. */
    void restart() {
        networkOffline = false;
        attempts = 0;
        relayIndex = 0;
        connect();
    }

    /** Respond immediately to Android ConnectivityManager transitions. */
    void networkChanged(boolean available) {
        if (closed) return;
        networkOffline = !available;
        if (!available) {
            detach();
            listener.interrupted("网络已断开");
        } else if (!online && !opening && !greeting) {
            attempts = 0;
            relayIndex = 0;
            connect();
        } else if (online) {
            // Network switched (e.g. Wi-Fi <-> 5G); quickly verify existing socket.
            probe();
        }
    }

    void pause() { detach(); }

    /** After the app was frozen, an open socket may already be dead. */
    void probe() {
        WebSocket current = socket;
        if (current == null) return;
        main.removeCallbacks(probeTimeout);
        main.postDelayed(probeTimeout, PROBE_MS);
        if (!current.send("{\"type\":\"ping\"}")) {
            main.removeCallbacks(probeTimeout);
            reconnect("网络连接失败");
        }
    }

    void close() {
        closed = true;
        detach();
        writes.shutdown();
    }

    private void reconnect(String reason) {
        if (closed) return;
        boolean wasOnline = online;
        detach();
        if (networkOffline) {
            listener.interrupted("网络已断开");
            return;
        }
        // Fail over across LAN ws:// -> public wss:// relay candidates immediately on connection failure.
        boolean failoverImmediate = false;
        if (!wasOnline && host.relays.size() > 1) {
            relayIndex = (relayIndex + 1) % host.relays.size();
            if (attempts < host.relays.size() - 1) failoverImmediate = true;
        }
        // First retry (or immediate LAN->public failover) is immediate; subsequent retries use capped exponential backoff + jitter.
        long delayMs;
        if (attempts == 0 || failoverImmediate) {
            delayMs = 0;
        } else {
            long baseMs = Math.min(20, 1 << Math.min(4, attempts - 1)) * 1000L;
            delayMs = baseMs + ThreadLocalRandom.current().nextInt(0, 400);
        }
        attempts++;
        int shownSec = (int) Math.max(1, Math.round(delayMs / 1000.0));
        listener.interrupted(delayMs == 0 ? reason : reason + " · " + shownSec + " 秒后重试");
        main.postDelayed(retry, delayMs);
    }

    private void stop(String reason) {
        detach();
        listener.status(reason, false);
    }

    private void syncGap() {
        if (!online) return;
        String currentEpoch = syncState.epoch();
        if (desktopResync && !currentEpoch.isEmpty() && gapSinceSeq > 0) {
            send(obj("type", "resync", "lastSeq", gapSinceSeq, "epoch", currentEpoch));
        } else {
            listener.refresh();
        }
    }

    private void peer(boolean connected) {
        opening = false;
        if (!connected) {
            online = false;
            greeting = false;
            syncState.resetConnection();
            main.removeCallbacks(authTimeout);
            listener.status("电脑离线，等待连接", false);
        } else if (!online && !greeting) {
            greeting = true;
            listener.interrupted("正在验证设备");
            JSONObject caps = obj(
                    "fastPreview", true,
                    "deltaIndex", true,
                    "turnPhase", true,
                    "lightEvents", true,
                    "resync", true,
                    "switchWatch", true,
                    "streamThinking", false,
                    "compress", "deflate"
            );
            JSONObject hello = obj(
                    "type", "hello_device",
                    "protocol", 3,
                    "composer", true,
                    "lightSettings", true,
                    "capabilities", caps,
                    "name", Build.MODEL,
                    "platform", "Android " + Build.VERSION.RELEASE
            );
            helloSubscribedFile = "";
            JSONObject hints = listener.helloHints();
            if (hints != null) {
                for (Iterator<String> keys = hints.keys(); keys.hasNext(); ) {
                    String k = keys.next();
                    try { hello.put(k, hints.get(k)); } catch (Exception ignored) {}
                }
                helloSubscribedFile = hints.optString("subscribeFile");
            }
            write(hello);
            main.postDelayed(authTimeout, AUTH_TIMEOUT_MS);
        }
    }

    /** True only while opening or authenticating the initial socket. */
    boolean connecting() { return !online && (greeting || opening); }

    boolean send(JSONObject message) {
        if (!online || socket == null || closed) return false;
        write(message);
        return true;
    }

    private void write(JSONObject payload) {
        final WebSocket dest = socket;
        String id = payload.optString("localId");
        writes.execute(() -> {
            try {
                if (dest != null && dest == socket
                        && dest.send(obj("type", "data", "data", wire.encrypt(payload)).toString())) return;
            } catch (Exception invalid) {
                // Do not log the raw frame, URL or message.
            }
            main.post(() -> {
                if (closed) return;
                if (!id.isEmpty()) listener.sendFailed(id);
                if (socket == dest) reconnect("发送失败");
            });
        });
    }

    private void payload(JSONObject value) {
        syncState.onPayload(value);
    }

    private static boolean isDirectType(String type) {
        return switch (type) {
            case "session_index", "session_index_delta", "session_index_unchanged",
                    "session_snapshot", "session_ready", "session_settings",
                    "session_meta_update", "events", "screen_state", "command_result",
                    "agent_status", "automation_result", "phone_notice" -> true;
            default -> false;
        };
    }

    private static boolean isReplayableCatchup(String type) {
        return switch (type) {
            case "events", "session_settings", "session_meta_update", "session_ready",
                    "session_index_delta", "agent_status", "automation_result", "phone_notice" -> true;
            default -> false;
        };
    }

    private final class Callbacks extends WebSocketListener {
        private void post(WebSocket source, Runnable action) {
            main.post(() -> {
                if (!closed && socket == source) action.run();
            });
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            // Always send lastRelaySeq so micro-reconnects catch up missed streaming events and results.
            ws.send(obj("type", "hello", "sessionId", host.sessionId, "role", "mobile",
                    "deviceId", host.device, "lastRelaySeq", relaySeq).toString());
        }

        @Override public void onMessage(WebSocket ws, String text) {
            if (ws != socket || text.length() > 8 * 1024 * 1024) return;
            try {
                JSONObject frame = new JSONObject(text);
                switch (frame.optString("type")) {
                    case "ping" -> ws.send("{\"type\":\"pong\"}");
                    case "peer" -> {
                        if ("desktop".equals(frame.optString("role")))
                            post(ws, () -> peer(frame.optBoolean("connected")));
                    }
                    case "presence" -> {
                        long serverSeq = frame.optLong("relaySeq", -1);
                        if (serverSeq >= 0 && serverSeq < relaySeq) relaySeq = serverSeq;
                        JSONArray devices = frame.getJSONArray("devices");
                        boolean desktop = false;
                        for (int i = 0; i < devices.length(); i++)
                            if ("desktop".equals(devices.getJSONObject(i).optString("role"))) desktop = true;
                        boolean present = desktop;
                        post(ws, () -> peer(present));
                    }
                    case "relay_error" -> post(ws, () -> {
                        boolean offline = frame.optString("error").contains("desktop");
                        if (offline) listener.status("电脑离线或配对已过期", false);
                        reconnect(offline ? "电脑离线或配对已过期" : "中继暂不可用");
                    });
                    case "pong" -> post(ws, () -> {
                        main.removeCallbacks(probeTimeout);
                        listener.alive();
                    });
                    case "data" -> {
                        read(ws, frame.getJSONObject("data"), false);
                        long seq = frame.optLong("relaySeq", 0);
                        if (seq > relaySeq) relaySeq = seq;
                    }
                    case "catchup" -> {
                        JSONArray missed = frame.getJSONArray("items");
                        for (int i = 0; i < missed.length(); i++) {
                            JSONObject item = missed.getJSONObject(i);
                            read(ws, item.getJSONObject("data"), true);
                            long seq = item.optLong("relaySeq", 0);
                            if (seq > relaySeq) relaySeq = seq;
                        }
                    }
                    case "resync_required" -> post(ws, syncState::onResyncRequired);
                }
            } catch (Exception invalid) {
                post(ws, () -> stop("配对信息不匹配，请重新扫码"));
            }
        }

        private void read(WebSocket ws, JSONObject envelope, boolean missed) throws Exception {
            final JSONObject message;
            synchronized (wire) { message = wire.decrypt(envelope); }
            if (message == null) return;
            if (!missed) {
                post(ws, () -> payload(message));
            } else {
                post(ws, () -> syncState.onCatchupMessage(message));
            }
        }

        @Override public void onClosing(WebSocket ws, int code, String reason) {
            ws.close(1000, null);
            post(ws, () -> reconnect("连接中断"));
        }

        @Override public void onFailure(WebSocket ws, Throwable failure, Response response) {
            post(ws, () -> reconnect(failure instanceof javax.net.ssl.SSLException
                    ? "无法验证中继证书" : "网络连接失败"));
        }
    }
}
