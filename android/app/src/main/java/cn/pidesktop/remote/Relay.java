package cn.pidesktop.remote;

import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;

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

    static final int PROBE_LAN_MS = 1000;
    static final int PROBE_WAN_MS = 2500;
    static final int PROBE_MS = PROBE_WAN_MS;
    static final long BRIEF_BG_MS = 5_000L;
    static final long RECENT_INBOUND_MS = 10_000L;
    static final int LAN_HEAD_START_MS = 300;
    private static final int LAN_CONNECT_TIMEOUT_SEC = 2;
    private static final int AUTH_TIMEOUT_MS = 6000;
    private static final int RESYNC_DEBOUNCE_MS = 50;
    private static final int MAX_PENDING_CATCHUP = 64;
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .connectTimeout(8, TimeUnit.SECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false).build();
    private static final OkHttpClient LAN_CLIENT = CLIENT.newBuilder()
            .connectTimeout(LAN_CONNECT_TIMEOUT_SEC, TimeUnit.SECONDS)
            .build();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService writes = Executors.newSingleThreadExecutor();
    private final Object raceLock = new Object();
    private final List<WebSocket> racing = new ArrayList<>();
    private final Listener listener;
    private final Wire.Host host;
    private final Wire wire;
    private final SyncTracker syncState;
    private final Runnable retry = this::connect;
    private final Runnable sync = this::syncGap;
    private final Runnable probeTimeout = () -> {
        probing = false;
        reconnect("网络连接失败");
    };
    private final Runnable authTimeout = () -> reconnect("电脑没有响应");
    private Runnable staggerFallback;
    private volatile WebSocket socket;
    private volatile WebSocket helloSentForSocket;
    private volatile JSONObject cachedHelloHints;
    private long gapSinceSeq;
    private volatile long relaySeq;
    private volatile long lastInboundAtMs;
    private volatile boolean lanAllowed = true;
    private volatile boolean foreground = true;
    private volatile boolean probing;
    private volatile String lastWinningUrl = "";
    private volatile String activeSocketUrl = "";
    private int attempts;
    private int connectGen;
    private boolean online, closed, greeting, opening, networkOffline, desktopResync;
    private volatile String helloSubscribedFile = "";

    enum ResumeAction {
        OFFLINE,
        RECONNECT_SWITCHED,
        KEEP_ALIVE,
        PROBE,
        WAIT_IN_FLIGHT,
        RESTART
    }

    /** URL-aware resume probe timeout: 1000ms for LAN ws://, 2500ms for public WAN wss://. */
    static int probeTimeoutMs(String url) {
        return Wire.Host.isLanRelayUrl(url) ? PROBE_LAN_MS : PROBE_WAN_MS;
    }

    /** Pure, JVM-testable decision for Activity.onStart() resume handling. */
    static ResumeAction decideResume(boolean networkAvailable, boolean networkSwitched,
                                     boolean linkOnline, boolean relayConnecting,
                                     long backgroundDurationMs, long inboundAgeMs) {
        if (!networkAvailable) return ResumeAction.OFFLINE;
        if (networkSwitched) return ResumeAction.RECONNECT_SWITCHED;
        if (linkOnline) {
            if (backgroundDurationMs >= 0 && backgroundDurationMs < BRIEF_BG_MS
                    && inboundAgeMs >= 0 && inboundAgeMs < RECENT_INBOUND_MS) {
                return ResumeAction.KEEP_ALIVE;
            }
            return ResumeAction.PROBE;
        }
        if (relayConnecting) return ResumeAction.WAIT_IN_FLIGHT;
        return ResumeAction.RESTART;
    }

    /** Pure, JVM-testable state machine for epoch/sequence tracking, catchup buffering, and resync_required races. */
    static final class SyncTracker {
        interface Sink {
            void onOnline(JSONObject readyPayload, JSONObject caps, boolean pipelined, boolean sameEpoch);
            void onRejected();
            void onDeliver(JSONObject payload);
            void onScheduleGap(long sinceSeq, boolean desktopResync);
            default void onCancelGap() {}
            void onRefreshNow();
            void onSetCompressDeflate(boolean enabled);
        }

        private final String deviceId;
        private final Sink sink;
        private final LinkedHashSet<Long> sequences = new LinkedHashSet<>();
        private final List<JSONObject> pendingCatchup = new ArrayList<>();
        private String epoch = "";
        private long lastSeq;
        private long gapStartSeq;
        private long gapEndSeq;
        private boolean online;
        private boolean desktopResync;
        private boolean pendingResyncRequired;
        private boolean helloPipelined;

        SyncTracker(String deviceId, Sink sink) {
            this.deviceId = deviceId;
            this.sink = sink;
        }

        String epoch() { return epoch; }
        long lastSeq() { return lastSeq; }
        boolean isOnline() { return online; }
        boolean isDesktopResync() { return desktopResync; }
        boolean hasPendingResyncRequired() { return pendingResyncRequired; }
        boolean hasOpenGap() { return gapStartSeq > 0 && gapEndSeq > gapStartSeq + 1; }

        void setHelloPipelined(boolean pipelined) {
            this.helloPipelined = pipelined;
        }

        void resetConnection() {
            online = false;
            desktopResync = false;
            pendingResyncRequired = false;
            helloPipelined = false;
            gapStartSeq = 0;
            gapEndSeq = 0;
            pendingCatchup.clear();
        }

        private void recordGap(long sinceSeq, long targetSeq) {
            if (gapStartSeq == 0 || sinceSeq < gapStartSeq) gapStartSeq = sinceSeq;
            if (targetSeq > gapEndSeq) gapEndSeq = targetSeq;
            sink.onScheduleGap(gapStartSeq, desktopResync);
        }

        private void maybeCloseGap() {
            if (gapStartSeq <= 0 || gapEndSeq <= gapStartSeq + 1) return;
            if (gapEndSeq - gapStartSeq > 1024) return;
            for (long s = gapStartSeq + 1; s < gapEndSeq; s++) {
                if (!sequences.contains(s)) return;
            }
            gapStartSeq = 0;
            gapEndSeq = 0;
            sink.onCancelGap();
        }

        private void maybeAdoptSnapshotHeadSeq(String type, JSONObject value) {
            if (!"session_snapshot".equals(type) || !value.has("headSeq")) return;
            String snapEpoch = value.optString("epoch");
            if (!snapEpoch.isEmpty() && !epoch.isEmpty() && !snapEpoch.equals(epoch)) return;
            long head = Math.max(0L, value.optLong("headSeq", 0L));
            if (head > lastSeq) lastSeq = head;
            if (gapStartSeq > 0 && gapEndSeq <= lastSeq + 1) {
                gapStartSeq = 0;
                gapEndSeq = 0;
                sink.onCancelGap();
            }
        }

        void onResyncRequired() {
            if (online) {
                pendingResyncRequired = false;
                gapStartSeq = 0;
                gapEndSeq = 0;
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
            if ("session_index".equals(type) || "session_index_unchanged".equals(type)) {
                // Already covered by pipelined hello_device wantIndex/indexRevision; never trigger full resync.
                if (online) onPayload(message);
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
            // Non-replayable frames (e.g. session_snapshot) were already decrypted (recorded in wire.seen)
            // and dropped during catchup -> force full resync unless pipelined hello_device covers it.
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
                if (online) recordGap(lastSeq, n);
                else pendingResyncRequired = true;
            }
            lastSeq = Math.max(lastSeq, n);
            if (online) maybeCloseGap();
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
                        if (added && lastSeq > 0 && n > lastSeq + 1) recordGap(lastSeq, n);
                        lastSeq = Math.max(lastSeq, n);
                        maybeCloseGap();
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
                    lastSeq = Math.max(0L, value.optLong("headSeq", 0L));
                    gapStartSeq = 0;
                    gapEndSeq = 0;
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
                if (sameEpoch && value.optBoolean("syncHead") && value.has("headSeq")) {
                    long head = Math.max(0L, value.optLong("headSeq", 0L));
                    if (head > lastSeq) lastSeq = head;
                    if (gapStartSeq > 0) {
                        gapStartSeq = 0;
                        gapEndSeq = 0;
                        sink.onCancelGap();
                    }
                }
                if (value.has("seq")) {
                    long n = value.optLong("seq");
                    sequences.add(n);
                    trimSequences();
                    if (sameEpoch && lastSeq > 0 && n > lastSeq + 1 && !pendingResyncRequired) {
                        recordGap(lastSeq, n);
                    }
                    lastSeq = Math.max(lastSeq, n);
                    maybeCloseGap();
                }
                if (pendingResyncRequired) {
                    pendingResyncRequired = false;
                    if (!(pipelined && helloPipelined)) {
                        gapStartSeq = 0;
                        gapEndSeq = 0;
                        sink.onRefreshNow();
                    }
                }
                return;
            }
            if (!online) return;
            if (value.optBoolean("ephemeral") && deviceId.equals(value.optString("deviceId", deviceId))) {
                maybeAdoptSnapshotHeadSeq(type, value);
                sink.onDeliver(value);
                return;
            }
            if (!value.has("seq")) {
                if (isDirectType(type)) {
                    maybeAdoptSnapshotHeadSeq(type, value);
                    sink.onDeliver(value);
                }
                return;
            }
            String current = value.optString("epoch");
            if (!current.equals(epoch)) {
                sequences.clear();
                epoch = current;
                lastSeq = 0;
                gapStartSeq = 0;
                gapEndSeq = 0;
            }
            long n = value.optLong("seq");
            if (!sequences.add(n)) return;
            trimSequences();
            if (lastSeq > 0 && n > lastSeq + 1) {
                recordGap(lastSeq, n);
            }
            lastSeq = Math.max(lastSeq, n);
            maybeCloseGap();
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

            @Override public void onCancelGap() {
                main.removeCallbacks(sync);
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
    long lastInboundAtMs() { return lastInboundAtMs; }
    boolean isNetworkOffline() { return networkOffline; }
    void setForeground(boolean active) { this.foreground = active; }
    void syncNetworkState(boolean available, boolean lan) {
        if (closed) return;
        networkOffline = !available;
        setLanAllowed(lan);
    }
    void setLanAllowed(boolean allowed) {
        if (this.lanAllowed != allowed) {
            this.lanAllowed = allowed;
            if (!allowed && Wire.Host.isLanRelayUrl(lastWinningUrl)) lastWinningUrl = "";
        }
    }

    /** Pure, JVM-testable Happy Eyeballs candidate planner. */
    static List<String> planEndpoints(List<String> relays, boolean lanAllowed, String preferredUrl) {
        List<String> filtered = new ArrayList<>();
        if (relays != null) {
            for (String u : relays) {
                if (lanAllowed || !Wire.Host.isLanRelayUrl(u)) filtered.add(u);
            }
            if (filtered.isEmpty()) filtered.addAll(relays);
        }
        if (preferredUrl != null && !preferredUrl.isEmpty()) {
            int idx = filtered.indexOf(preferredUrl);
            if (idx > 0) {
                filtered.remove(idx);
                filtered.add(0, preferredUrl);
            }
        }
        return filtered;
    }

    /** First non-LAN public wss:// candidate to race after LAN_HEAD_START_MS when primary is LAN. */
    static String staggerPublicFallback(List<String> plan) {
        if (plan == null || plan.size() < 2 || !Wire.Host.isLanRelayUrl(plan.get(0))) return null;
        for (int i = 1; i < plan.size(); i++) {
            String candidate = plan.get(i);
            if (!Wire.Host.isLanRelayUrl(candidate)) return candidate;
        }
        return null;
    }

    /** Build a protocol v3 hello_device payload with optional startup hints (pure, JVM-testable). */
    static JSONObject buildHelloDevice(JSONObject hints, String deviceModel, String androidRelease) {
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
                "name", deviceModel == null ? "Android" : deviceModel,
                "platform", "Android " + (androidRelease == null ? "" : androidRelease)
        );
        if (hints != null) {
            for (Iterator<String> keys = hints.keys(); keys.hasNext(); ) {
                String k = keys.next();
                try { hello.put(k, hints.get(k)); } catch (Exception ignored) {}
            }
        }
        return hello;
    }

    /** Advance relaySeq only for non-ephemeral frames with positive relaySeq. */
    static long nextRelaySeq(long current, JSONObject frame) {
        if (frame == null || frame.optBoolean("ephemeral")) return current;
        long seq = frame.optLong("relaySeq", 0);
        return seq > 0 && seq > current ? seq : current;
    }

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
        cachedHelloHints = listener.helloHints();
        listener.interrupted("正在连接");
        List<String> plan = planEndpoints(host.relays, lanAllowed, lastWinningUrl);
        if (plan.isEmpty()) {
            opening = false;
            listener.status("中继地址无效，请重新扫码", false);
            return;
        }
        final int gen = ++connectGen;
        String primaryUrl = plan.get(0);
        String fallbackPublicUrl = staggerPublicFallback(plan);
        boolean startedPrimary = launchCandidate(primaryUrl, gen);
        if (!startedPrimary) {
            if (fallbackPublicUrl != null && launchCandidate(fallbackPublicUrl, gen)) return;
            opening = false;
            listener.status("中继地址无效，请重新扫码", false);
            return;
        }
        if (fallbackPublicUrl != null) {
            Runnable task = () -> {
                if (closed || gen != connectGen || !opening || socket != null) return;
                staggerFallback = null;
                launchCandidate(fallbackPublicUrl, gen);
            };
            staggerFallback = task;
            main.postDelayed(task, LAN_HEAD_START_MS);
        }
    }

    private boolean launchCandidate(String url, int gen) {
        try {
            Request request = new Request.Builder().url(url).build();
            OkHttpClient client = Wire.Host.isLanRelayUrl(url) ? LAN_CLIENT : CLIENT;
            synchronized (raceLock) {
                if (closed || gen != connectGen || socket != null) return false;
                WebSocket ws = client.newWebSocket(request, new Callbacks(url, gen));
                racing.add(ws);
            }
            return true;
        } catch (IllegalArgumentException badEndpoint) {
            return false;
        }
    }

    private void detach() {
        WebSocket old;
        List<WebSocket> losers;
        synchronized (raceLock) {
            connectGen++;
            old = socket;
            socket = null;
            helloSentForSocket = null;
            losers = new ArrayList<>(racing);
            racing.clear();
        }
        online = false;
        opening = false;
        greeting = false;
        desktopResync = false;
        probing = false;
        activeSocketUrl = "";
        wire.setCompressDeflate(false);
        syncState.resetConnection();
        main.removeCallbacks(retry);
        main.removeCallbacks(sync);
        main.removeCallbacks(authTimeout);
        main.removeCallbacks(probeTimeout);
        if (staggerFallback != null) {
            main.removeCallbacks(staggerFallback);
            staggerFallback = null;
        }
        for (WebSocket candidate : losers) {
            if (candidate != null && candidate != old) candidate.cancel();
        }
        if (old != null && !old.close(1000, null)) old.cancel();
    }

    /** Reconnect now instead of waiting for the backoff. */
    void restart() {
        networkOffline = false;
        attempts = 0;
        connect();
    }

    /** Respond immediately to Android ConnectivityManager transitions. */
    void networkChanged(boolean available) {
        networkChanged(available, false, lanAllowed);
    }

    void networkChanged(boolean available, boolean switched, boolean lan) {
        if (closed) return;
        networkOffline = !available;
        if (switched || this.lanAllowed != lan) {
            this.lanAllowed = lan;
            if (switched || (!lan && Wire.Host.isLanRelayUrl(lastWinningUrl))) {
                lastWinningUrl = "";
            }
        }
        if (!available) {
            detach();
            listener.interrupted("网络已断开");
        } else if (switched) {
            // Network interface switched (e.g. Wi-Fi <-> 5G): old TCP socket is dead; reconnect immediately.
            attempts = 0;
            connect();
        } else if (!online && !opening && !greeting) {
            attempts = 0;
            connect();
        } else if (online) {
            probe();
        }
    }

    void pause() { detach(); }

    /** After the app was frozen, an open socket may already be dead. */
    void probe() {
        WebSocket current = socket;
        if (current == null) return;
        probing = true;
        main.removeCallbacks(probeTimeout);
        main.postDelayed(probeTimeout, probeTimeoutMs(activeSocketUrl));
        if (!current.send("{\"type\":\"ping\"}")) {
            probing = false;
            main.removeCallbacks(probeTimeout);
            reconnect("网络连接失败");
        }
    }

    private void completeProbeIfPending(boolean forceAlive) {
        if (!probing && !forceAlive) return;
        probing = false;
        main.removeCallbacks(probeTimeout);
        listener.alive();
    }

    void close() {
        closed = true;
        detach();
        writes.shutdown();
    }

    private void reconnect(String reason) {
        if (closed) return;
        boolean wasOnline = online;
        boolean activeInFg = foreground || MessageService.active();
        String failedUrl = lastWinningUrl;
        if (activeInFg && !wasOnline && !failedUrl.isEmpty()) lastWinningUrl = "";
        detach();
        if (!activeInFg) {
            listener.interrupted("已暂停");
            return;
        }
        if (networkOffline) {
            listener.interrupted("网络已断开");
            return;
        }
        // First retry is immediate; subsequent retries use capped exponential backoff + jitter.
        long delayMs;
        if (attempts == 0) {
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
            if (probing) {
                probing = false;
                main.removeCallbacks(probeTimeout);
            }
            online = false;
            greeting = false;
            helloSentForSocket = null;
            syncState.resetConnection();
            main.removeCallbacks(authTimeout);
            listener.status("电脑离线，等待连接", false);
        } else if (online) {
            completeProbeIfPending(false);
        } else {
            WebSocket active = socket;
            if (active != null && helloSentForSocket == active) {
                // Already pipelined hello_device in onOpen(); ensure greeting state and authTimeout are armed.
                if (!greeting) {
                    greeting = true;
                    listener.interrupted("正在验证设备");
                    main.removeCallbacks(authTimeout);
                    main.postDelayed(authTimeout, AUTH_TIMEOUT_MS);
                }
                return;
            }
            if (!greeting) {
                greeting = true;
                listener.interrupted("正在验证设备");
                JSONObject hints = listener.helloHints();
                if (hints != null && syncState.hasPendingResyncRequired()) {
                    hints.remove("lastSeq");
                }
                cachedHelloHints = hints;
                helloSubscribedFile = hints != null ? hints.optString("subscribeFile") : "";
                helloSentForSocket = active;
                syncState.setHelloPipelined(hints != null && hints.optBoolean("wantIndex"));
                write(buildHelloDevice(hints, Build.MODEL, Build.VERSION.RELEASE));
                main.removeCallbacks(authTimeout);
                main.postDelayed(authTimeout, AUTH_TIMEOUT_MS);
            }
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
                    "session_index_delta", "screen_state", "agent_status",
                    "automation_result", "phone_notice" -> true;
            default -> false;
        };
    }

    private final class Callbacks extends WebSocketListener {
        private final String url;
        private final int gen;

        Callbacks(String url, int gen) {
            this.url = url;
            this.gen = gen;
        }

        private void post(WebSocket source, Runnable action) {
            main.post(() -> {
                if (!closed && socket == source) action.run();
            });
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            List<WebSocket> losers = null;
            synchronized (raceLock) {
                if (closed || gen != connectGen || socket != null) {
                    racing.remove(ws);
                    ws.cancel();
                    return;
                }
                socket = ws;
                activeSocketUrl = url;
                lastWinningUrl = url;
                lastInboundAtMs = SystemClock.elapsedRealtime();
                if (!racing.isEmpty()) {
                    losers = new ArrayList<>(racing);
                    racing.clear();
                }
            }
            if (losers != null) {
                for (WebSocket other : losers) {
                    if (other != null && other != ws) other.cancel();
                }
            }
            // Send hello and immediately pipeline encrypted hello_device on the same socket thread (saves 1 full RTT).
            ws.send(obj("type", "hello", "sessionId", host.sessionId, "role", "mobile",
                    "deviceId", host.device, "lastRelaySeq", relaySeq).toString());
            boolean pipelinedHello = false;
            boolean pipelinedWantIndex = false;
            try {
                JSONObject hints = cachedHelloHints;
                helloSubscribedFile = hints != null ? hints.optString("subscribeFile") : "";
                pipelinedWantIndex = hints != null && hints.optBoolean("wantIndex");
                JSONObject helloDevice = buildHelloDevice(hints, Build.MODEL, Build.VERSION.RELEASE);
                JSONObject encrypted;
                synchronized (wire) { encrypted = wire.encrypt(helloDevice); }
                if (ws.send(obj("type", "data", "data", encrypted).toString())) {
                    helloSentForSocket = ws;
                    pipelinedHello = true;
                }
            } catch (Exception ignored) {
                // Fall back cleanly to sending hello_device on presence/peer.
            }
            final boolean sentHello = pipelinedHello;
            final boolean sentWantIndex = pipelinedHello && pipelinedWantIndex;
            post(ws, () -> {
                if (staggerFallback != null) {
                    main.removeCallbacks(staggerFallback);
                    staggerFallback = null;
                }
                if (sentWantIndex) syncState.setHelloPipelined(true);
                if (!online && sentHello) {
                    opening = false;
                    greeting = true;
                    listener.interrupted("正在验证设备");
                    main.removeCallbacks(authTimeout);
                    main.postDelayed(authTimeout, AUTH_TIMEOUT_MS);
                }
            });
        }

        @Override public void onMessage(WebSocket ws, String text) {
            if (ws != socket || text.length() > 8 * 1024 * 1024) return;
            try {
                JSONObject frame = new JSONObject(text);
                String type = frame.optString("type");
                lastInboundAtMs = SystemClock.elapsedRealtime();
                if (probing && !"pong".equals(type) && !"relay_error".equals(type)
                        && !"peer".equals(type) && !"presence".equals(type)) {
                    post(ws, () -> completeProbeIfPending(false));
                }
                switch (type) {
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
                    case "pong" -> post(ws, () -> completeProbeIfPending(true));
                    case "data" -> {
                        read(ws, frame.getJSONObject("data"), false);
                        relaySeq = nextRelaySeq(relaySeq, frame);
                    }
                    case "catchup" -> {
                        JSONArray missed = frame.getJSONArray("items");
                        List<JSONObject> batch = new ArrayList<>(missed.length());
                        for (int i = 0; i < missed.length(); i++) {
                            JSONObject item = missed.getJSONObject(i);
                            JSONObject message = decryptEnvelope(item.getJSONObject("data"));
                            if (message != null) batch.add(message);
                            relaySeq = nextRelaySeq(relaySeq, item);
                        }
                        if (!batch.isEmpty()) {
                            post(ws, () -> {
                                for (JSONObject message : batch) syncState.onCatchupMessage(message);
                            });
                        }
                    }
                    case "resync_required" -> post(ws, syncState::onResyncRequired);
                }
            } catch (Exception invalid) {
                post(ws, () -> stop("配对信息不匹配，请重新扫码"));
            }
        }

        private JSONObject decryptEnvelope(JSONObject envelope) throws Exception {
            synchronized (wire) { return wire.decrypt(envelope); }
        }

        private void read(WebSocket ws, JSONObject envelope, boolean missed) throws Exception {
            final JSONObject message = decryptEnvelope(envelope);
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
            boolean wasWinner;
            boolean remainingRacers;
            synchronized (raceLock) {
                if (closed || gen != connectGen) return;
                wasWinner = (socket == ws);
                racing.remove(ws);
                remainingRacers = !racing.isEmpty();
            }
            if (wasWinner) {
                post(ws, () -> reconnect(failure instanceof javax.net.ssl.SSLException
                        ? "无法验证中继证书" : "网络连接失败"));
                return;
            }
            main.post(() -> {
                if (closed || gen != connectGen || socket != null) return;
                if (staggerFallback != null) {
                    // Primary LAN candidate failed quickly (e.g., ECONNREFUSED); trigger public wss:// immediately.
                    Runnable immediate = staggerFallback;
                    staggerFallback = null;
                    main.removeCallbacks(immediate);
                    immediate.run();
                    return;
                }
                if (!remainingRacers) {
                    synchronized (raceLock) {
                        if (!racing.isEmpty() || socket != null) return;
                    }
                    reconnect(failure instanceof javax.net.ssl.SSLException
                            ? "无法验证中继证书" : "网络连接失败");
                }
            });
        }
    }
}
