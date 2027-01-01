package cn.pidesktop.remote;

import android.os.Build;
import android.os.Handler;
import android.os.Looper;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.LinkedHashSet;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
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
        void receive(JSONObject payload);
        void refresh();
        void sendFailed(String id);
    }

    private static final int PROBE_MS = 3000;
    private static final OkHttpClient CLIENT = new OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .pingInterval(25, TimeUnit.SECONDS)
            .followRedirects(false)
            .followSslRedirects(false).build();

    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService writes = Executors.newSingleThreadExecutor();
    private final Listener listener;
    private final Wire.Host host;
    private final Wire wire;
    private final LinkedHashSet<Long> sequences = new LinkedHashSet<>();
    private final Runnable retry = this::connect;
    private final Runnable sync = () -> refreshIfOnline();
    private final Runnable probeTimeout = () -> reconnect("网络连接失败");
    private final Runnable authTimeout = () -> reconnect("电脑没有响应");
    private volatile WebSocket socket;
    private String epoch = "";
    private long lastSeq;
    private volatile long relaySeq;
    private int attempts;
    private boolean online, closed, greeting, opening;

    Relay(Wire.Host computer, Listener listener) {
        this.host = computer;
        this.listener = listener;
        this.wire = new Wire(computer);
    }

    void connect() {
        if (closed) return;
        detach();
        lastSeq = 0;
        opening = true;
        listener.interrupted("正在连接");
        try {
            Request request = new Request.Builder().url(host.relay).build();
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
        main.removeCallbacks(retry);
        main.removeCallbacks(sync);
        main.removeCallbacks(authTimeout);
        main.removeCallbacks(probeTimeout);
        if (old != null && !old.close(1000, null)) old.cancel();
    }

    /** Reconnect now instead of waiting for the backoff. */
    void restart() {
        attempts = 0;
        connect();
    }

    void pause() { detach(); }

    /** After the app was frozen, an open socket may already be dead. */
    void probe() {
        WebSocket current = socket;
        if (current == null) return;
        main.removeCallbacks(probeTimeout);
        main.postDelayed(probeTimeout, PROBE_MS);
        current.send("{\"type\":\"ping\"}");
    }

    void close() {
        closed = true;
        detach();
        writes.shutdown();
    }

    private void reconnect(String reason) {
        if (closed) return;
        detach();
        // The first retry is immediate. Only repeated failures back off.
        int delay = attempts == 0 ? 0 : Math.min(30, 1 << Math.min(5, attempts - 1));
        attempts++;
        listener.interrupted(delay == 0 ? reason : reason + " · " + delay + " 秒后重试");
        main.postDelayed(retry, delay * 1000L);
    }

    private void stop(String reason) {
        detach();
        listener.status(reason, false);
    }

    private void refreshIfOnline() {
        if (online) listener.refresh();
    }

    private void peer(boolean connected) {
        opening = false;
        if (!connected) {
            online = false;
            greeting = false;
            main.removeCallbacks(authTimeout);
            listener.status("电脑离线，等待连接", false);
        } else if (!online && !greeting) {
            greeting = true;
            listener.interrupted("正在验证设备");
            write(obj("type", "hello_device", "composer", true, "lightSettings", true, "name", Build.MODEL,
                    "platform", "Android " + Build.VERSION.RELEASE));
            main.postDelayed(authTimeout, 15000);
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
        if (value == null) return;
        String type = value.optString("type");
        if ("device_ready".equals(type) || "device_rejected".equals(type) || "revoked".equals(type)) {
            if (!host.device.equals(value.optString("deviceId", host.device))) return;
            if (!"device_ready".equals(type)) {
                stop("设备已停用，请在电脑端重新配对");
                return;
            }
            main.removeCallbacks(authTimeout);
            online = true;
            attempts = 0;
            listener.status("已连接", true);
            listener.refresh();
        }
        if (!online) return;
        if ("command_result".equals(type) && value.optBoolean("ephemeral")
                && host.device.equals(value.optString("deviceId"))) {
            listener.receive(value);
            return;
        }
        if (!value.has("seq")) return;
        String current = value.optString("epoch");
        if (!current.equals(epoch)) {
            sequences.clear();
            epoch = current;
            lastSeq = 0;
        }
        long n = value.optLong("seq");
        if (!sequences.add(n)) return;
        if (sequences.size() > 1024) sequences.remove(sequences.iterator().next());
        if (lastSeq > 0 && n > lastSeq + 1) {
            // Refresh state after a gap instead of replaying user commands.
            main.removeCallbacks(sync);
            main.postDelayed(sync, 900);
        }
        lastSeq = Math.max(lastSeq, n);
        listener.receive(value);
    }

    private final class Callbacks extends WebSocketListener {
        private void post(WebSocket source, Runnable action) {
            main.post(() -> {
                if (!closed && socket == source) action.run();
            });
        }

        @Override public void onOpen(WebSocket ws, Response response) {
            // The snapshot restores the page. Missed frames matter only for unanswered commands.
            ws.send(obj("type", "hello", "sessionId", host.sessionId, "role", "mobile",
                    "deviceId", host.device, "lastRelaySeq", listener.awaitingResults() ? relaySeq : 0).toString());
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
                        relaySeq = frame.optLong("relaySeq", relaySeq);
                    }
                    case "catchup" -> {
                        JSONArray missed = frame.getJSONArray("items");
                        for (int i = 0; i < missed.length(); i++) read(ws, missed.getJSONObject(i).getJSONObject("data"), true);
                    }
                    case "resync_required" -> post(ws, Relay.this::refreshIfOnline);
                }
            } catch (Exception invalid) {
                post(ws, () -> stop("配对信息不匹配，请重新扫码"));
            }
        }

        private void read(WebSocket ws, JSONObject envelope, boolean missed) throws Exception {
            final JSONObject message;
            synchronized (wire) { message = wire.decrypt(envelope); }
            if (message == null) return;
            if (!missed) post(ws, () -> payload(message));
            else if ("command_result".equals(message.optString("type"))) post(ws, () -> listener.receive(message));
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
