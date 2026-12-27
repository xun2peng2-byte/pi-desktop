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
        void receive(JSONObject payload);
        void refresh();
        void sendFailed(String id);
    }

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
    private final Runnable authTimeout = () -> reconnect("电脑没有响应");
    private volatile WebSocket socket;
    private String epoch = "";
    private long lastSeq;
    private int attempts;
    private boolean online, closed, greeting;

    Relay(Wire.Host computer, Listener listener) {
        this.host = computer;
        this.listener = listener;
        this.wire = new Wire(computer);
    }

    void connect() {
        if (closed) return;
        detach();
        listener.status("正在连接", false);
        try {
            Request request = new Request.Builder().url(host.relay).build();
            socket = CLIENT.newWebSocket(request, new Callbacks());
        } catch (IllegalArgumentException badEndpoint) {
            listener.status("中继地址无效，请重新扫码", false);
        }
    }

    private void detach() {
        WebSocket old = socket;
        socket = null;
        online = false;
        greeting = false;
        main.removeCallbacks(retry);
        main.removeCallbacks(sync);
        main.removeCallbacks(authTimeout);
        if (old != null && !old.close(1000, null)) old.cancel();
    }

    void close() {
        closed = true;
        detach();
        writes.shutdown();
    }

    private void reconnect(String reason) {
        if (closed) return;
        detach();
        int delay = Math.min(30, 1 << Math.min(5, attempts++));
        listener.status(reason + " · " + delay + " 秒后重试", false);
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
        if (!connected) {
            online = false;
            greeting = false;
            main.removeCallbacks(authTimeout);
            listener.status("电脑离线，等待连接", false);
        } else if (!online && !greeting) {
            greeting = true;
            listener.status("正在验证设备", false);
            write(obj("type", "hello_device", "name", Build.MODEL,
                    "platform", "Android " + Build.VERSION.RELEASE));
            main.postDelayed(authTimeout, 15000);
        }
    }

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
            ws.send(obj("type", "hello", "sessionId", host.sessionId, "role", "mobile",
                    "deviceId", host.device, "lastRelaySeq", 0).toString());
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
                    case "relay_error" -> post(ws, () -> reconnect(
                            frame.optString("error").contains("desktop") ? "电脑离线或配对已过期" : "中继暂不可用"));
                    case "data" -> read(ws, frame.getJSONObject("data"));
                    case "catchup" -> {
                        JSONArray missed = frame.getJSONArray("items");
                        for (int i = 0; i < missed.length(); i++) read(ws, missed.getJSONObject(i).getJSONObject("data"));
                    }
                    case "resync_required" -> post(ws, Relay.this::refreshIfOnline);
                }
            } catch (Exception invalid) {
                post(ws, () -> stop("配对信息不匹配，请重新扫码"));
            }
        }

        private void read(WebSocket ws, JSONObject envelope) throws Exception {
            final JSONObject message;
            synchronized (wire) { message = wire.decrypt(envelope); }
            if (message != null) post(ws, () -> payload(message));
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
