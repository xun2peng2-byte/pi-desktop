package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.Arrays;

import static cn.pidesktop.remote.Wire.obj;
import static org.junit.Assert.*;

public class ProtocolTest {
    private static String url(String endpoint) {
        byte[] secret = new byte[32];
        Arrays.fill(secret, (byte) 7);
        String p = obj("sessionId", "abcdefghijklmnOP1234_567", "hostName", "测试机",
                "relayUrl", endpoint, "secret", Wire.encode(secret)).toString();
        return "https://example.invalid/remote/#pair=" + Wire.encode(Wire.utf8(p));
    }

    @Test public void modelLabelDoesNotExposeEmptySessionPlaceholders() throws Exception {
        Conversation chat = new Conversation(obj("file", "chat"));
        assertEquals("选择模型", chat.modelLabel());
        chat.ready = true;
        chat.model = obj("id", "unknown", "provider", "unknown");
        assertEquals("暂无可用模型", chat.modelLabel());
        chat.models.put(obj("id", "demo"));
        assertEquals("选择模型", chat.modelLabel());
        chat.model = chat.models.getJSONObject(0);
        assertEquals("demo", chat.modelLabel());
    }

    @Test public void pairingRequiresSecureLinksAndValidDevice() throws Exception {
        String good = url("wss://example.invalid/ws");
        Wire.Host host = Wire.Host.fromLink(good);
        assertEquals("测试机", host.name);
        assertEquals(host.device, new Wire.Host(host.saved(), true).device);
        for (String bad : new String[]{"", "PI123456", "https://example.invalid/#pair=broken",
                good.replace("https:", "http:"), url("ws://example.invalid/ws"),
                url("ws://8.8.8.8:8787/ws"), url("ws://172.32.0.1:8787/ws"),
                url("wss://user:pass@example.invalid/ws"), url("https://example.invalid/ws")}) {
            assertThrows(Exception.class, () -> Wire.Host.fromLink(bad));
        }
    }

    @Test public void acceptsPrivateLanRelayUrlsAndPersistsCandidates() throws Exception {
        byte[] secret = new byte[32];
        Arrays.fill(secret, (byte) 7);
        JSONArray relayUrls = new JSONArray()
                .put("ws://192.168.1.42:8787/pi-desktop/remote-ws")
                .put("ws://10.0.0.5:8787/ws")
                .put("ws://172.16.4.9:8787/ws")
                .put("ws://127.0.0.1:8787/ws")
                .put("ws://169.254.1.2:8787/ws")
                .put("ws://[::1]:8787/ws")
                .put("ws://example.invalid/ws") // public ws:// must be dropped!
                .put("wss://sub.superlower.bond/pi-desktop/remote-ws");
        String payload = obj("sessionId", "abcdefghijklmnOP1234_567", "hostName", "局域网电脑",
                "relayUrl", "wss://sub.superlower.bond/pi-desktop/remote-ws",
                "relayUrls", relayUrls,
                "secret", Wire.encode(secret)).toString();
        Wire.Host host = Wire.Host.fromLink("https://example.invalid/remote/#pair=" + Wire.encode(Wire.utf8(payload)));
        assertEquals("wss://sub.superlower.bond/pi-desktop/remote-ws", host.relay);
        assertEquals(7, host.relays.size());
        assertEquals("ws://192.168.1.42:8787/pi-desktop/remote-ws", host.relays.get(0));
        assertFalse(host.relays.contains("ws://example.invalid/ws"));

        Wire.Host restored = new Wire.Host(host.saved(), true);
        assertEquals(host.relays, restored.relays);

        // Private LAN ws:// can also be the sole relayUrl.
        Wire.Host lanOnly = Wire.Host.fromLink(url("ws://192.168.10.8:9000/ws"));
        assertEquals("ws://192.168.10.8:9000/ws", lanOnly.relay);
        assertTrue(Wire.Host.isPrivateLanHost("localhost"));
        assertTrue(Wire.Host.isPrivateLanHost("[fe80::1]"));
        assertFalse(Wire.Host.isPrivateLanHost("172.15.0.1"));
        assertFalse(Wire.Host.isPrivateLanHost("172.32.0.1"));
    }

    @Test public void decryptNodeFixtureAndIgnoreReplayedId() throws Exception {
        // Created with remote-crypto.js using synthetic values for an interop fixture.
        Wire wire = new Wire(Wire.Host.fromLink(url("wss://example.invalid/ws")));
        JSONObject frame = obj("v", 1, "iv", "AwMDAwMDAwMDAwMD",
                "data", "XtzKZ3gSfAMNDQcdnBq7TZpxpK7D2NAxWJPD8JTHbJrBxgRO9JrBYvTzaXH0voJnHQZnofr2H1sOXEvbSg6yShNem50KG5utxQMZDjEaVxGA19HzFs2zGZizDX08dTX9Gyc");
        assertEquals("你好，安卓", wire.decrypt(frame).getString("text"));
        assertNull(wire.decrypt(frame));
    }

    @Test public void outboundPayloadIsBoundToSelectedDevice() throws Exception {
        Wire.Host host = Wire.Host.fromLink(url("wss://example.invalid/ws"));
        Wire wire = new Wire(host);
        JSONObject frame = wire.encrypt(obj("type", "request_index"));
        assertFalse(frame.toString().contains("request_index"));
        assertEquals(host.device, wire.decrypt(frame).getString("deviceId"));
    }

    @Test public void streamsPublicTextWithoutDuplicatingAnEcho() {
        Conversation c = new Conversation(obj("file", "a"));
        JSONObject user = obj("role", "user", "content", "你好", "timestamp", 102);
        c.event(obj("type", "agent_start"));
        c.event(obj("type", "message_start", "message", user));
        c.event(obj("type", "message_end", "message", user));
        c.event(obj("type", "message_start", "message", obj("role","assistant","content",new JSONArray())));
        c.event(obj("type", "message_update","assistantMessageEvent",obj("type","thinking_delta","delta","private")));
        c.event(obj("type", "message_update","assistantMessageEvent",obj("type","text_delta","delta","Hi")));
        c.event(obj("type", "message_update","assistantMessageEvent",obj("type","text_delta","delta"," there")));
        assertTrue(c.running);
        assertEquals(2, c.rows.size());
        assertEquals("Hi there", c.rows.get(1).text);
        c.event(obj("type", "message_end", "message", obj("role","assistant","content","Hi there!")));
        c.event(obj("type", "agent_settled"));
        assertEquals(2, c.rows.size());
        assertEquals("Hi there!", c.rows.get(1).text);
        assertFalse(c.running);
    }

    @Test public void snapshotRestoresBranchCursorAndPendingApprovals() {
        Conversation c = new Conversation(obj("file", "a"));
        JSONObject confirm = obj("method","confirm","id","1","title","Run test?");
        JSONObject bundle = obj("state",obj("backend","codex","model",obj("id","test")),
                "history",obj("cursor",obj("position",35,"leafId","stable"),"hasMore",true),
                "messages",new JSONArray().put(obj("role","toolResult","content","private")));
        c.snapshot(obj("bundle",bundle,"interactions",new JSONArray().put(confirm)));
        assertTrue(c.ready);
        assertTrue(c.hasMore);
        assertEquals("stable", c.cursor.optString("leafId"));
        assertTrue(c.rows.isEmpty());
        assertEquals(1, c.approvals.size());
        c.event(obj("type","extension_ui_resolved","id","1"));
        assertTrue(c.approvals.isEmpty());
    }

    @Test public void batchesDeltasAndFlushesBeforeACompletedMessage() {
        Conversation c = new Conversation(obj("file", "a"));
        JSONObject delta = obj("type", "message_update", "assistantMessageEvent",
                obj("type", "text_delta", "contentIndex", 0, "delta", "好"));
        for (int i = 0; i < 1000; i++) c.enqueue(delta);
        assertTrue(c.rows.isEmpty());
        c.flushText();
        assertEquals(1000, c.rows.get(0).text.length());
        c.enqueue(delta);
        c.enqueue(obj("type", "message_end", "message", obj("role", "assistant", "content", "完成")));
        assertEquals(1, c.rows.size());
        assertEquals("完成", c.rows.get(0).text);
    }

    @Test public void pictureOnlyRowsSurvivePagingAndConsecutiveAssistantMessages() {
        Conversation c = new Conversation(obj("file", "a"));
        JSONObject image = obj("type", "remoteImage", "path", "截图.png");
        JSONObject photo = obj("type", "image", "mimeType", "image/jpeg", "data", "YWJj");
        c.event(obj("type", "message_end", "message", obj("role", "assistant", "timestamp", 120,
                "content", new JSONArray().put(image).put(image).put(photo))));
        c.event(obj("type", "message_end", "message", obj("role", "assistant", "timestamp", 140, "content", "结果")));
        c.prepend(obj("messages", new JSONArray().put(obj("role", "user", "content", new JSONArray().put(photo)))));
        assertEquals(3, c.rows.size());
        assertTrue(c.rows.get(0).user);
        assertEquals(2, c.rows.get(1).pictures.size());
        assertEquals("截图.png", c.rows.get(1).pictures.get(0).path());
        assertEquals("结果", c.rows.get(2).text);
        RemoteFile file = RemoteFile.inline(c.rows.get(0).pictures.get(0), "/Users/demo");
        assertEquals("图片.jpg", file.name);
        assertEquals("", file.fullPath);
        assertEquals(3, file.size);
        assertArrayEquals(new byte[]{97, 98, 99}, file.bytes());
    }

    @Test public void adjacentCommandSummariesMergeWithoutChangingPublishedRows() {
        Conversation c = new Conversation(obj("file", "a"));
        JSONObject command = obj("label", "编译与打包", "failed", false);
        c.snapshot(obj("bundle", obj("state", obj("backend", "pi"),
                "messages", new JSONArray().put(obj("role", "assistant", "commands", new JSONArray().put(command))))));
        Conversation.Row old = c.rows.get(0);
        c.event(obj("type", "tool_execution_end", "command", command));
        c.event(obj("type", "tool_execution_end", "command", obj("label", "测试", "failed", true)));
        assertEquals(1, old.commands.count());
        assertEquals(1, c.rows.size());
        assertEquals(3, c.rows.get(0).commands.count());
        assertEquals(1, c.rows.get(0).commands.failed());
        assertEquals(Integer.valueOf(2), c.rows.get(0).commands.kinds().get("编译与打包"));
    }

    @Test public void liveCommandsUpdateInPlaceAndIgnoreLateRevisions() {
        Conversation c = new Conversation(obj("file", "a"));
        JSONObject start = obj("label", "编译与打包", "ref", "job1", "running", true, "revision", 0);
        c.event(obj("type", "tool_execution_start", "command", start));
        assertEquals("正在运行命令", c.rows.get(0).commands.label());
        c.event(obj("type", "tool_execution_update", "command",
                obj("label", "编译与打包", "ref", "job1", "running", true, "revision", 1)));
        c.event(obj("type", "tool_execution_start", "command",
                obj("label", "运行测试与检查", "ref", "job2", "running", true, "revision", 0)));
        c.event(obj("type", "message_end", "message", obj("role", "assistant", "content", "更新进度")));
        c.event(obj("type", "tool_execution_end", "command",
                obj("label", "运行测试与检查", "ref", "job2", "failed", true, "revision", 1)));
        c.event(obj("type", "tool_execution_end", "command",
                obj("label", "编译与打包", "ref", "job1", "revision", 2)));
        c.event(obj("type", "tool_execution_start", "command", start));
        assertEquals(2, c.rows.size());
        assertEquals("已运行 2 条命令 · 1 条失败", c.rows.get(0).commands.label());
        assertEquals(2, c.rows.get(0).commands.steps().get(0).revision());
        assertEquals("更新进度", c.rows.get(1).text);
    }

    @Test public void stoppingDoesNotLeaveRunningStepsOrDuplicateTheHistory() {
        Conversation c = new Conversation(obj("file", "a"));
        JSONObject step = obj("label", "窗口截图", "ref", "shot", "running", true, "revision", 0);
        c.snapshot(obj("bundle", obj("state", obj("backend", "pi"),
                "messages", new JSONArray().put(obj("role", "assistant", "commands", new JSONArray().put(step))))));
        c.event(obj("type", "tool_execution_start", "command", step));
        c.event(obj("type", "agent_settled", "aborted", true));
        assertEquals(1, c.rows.size());
        assertEquals("窗口截图 · 已停止", c.rows.get(0).commands.label());
    }

    @Test public void fullPathsSizesAndDownloadVersionsMatchTheDesktop() throws Exception {
        assertEquals("97.4 KB", RemoteFile.sizeLabel(99785));
        assertEquals("1.5 MB", RemoteFile.sizeLabel(1572864));
        assertEquals("D:\\项目\\结果.png", RemoteFile.absolute("D:\\项目", "结果.png"));
        assertEquals("/Users/me/doc.txt", RemoteFile.absolute("/Users/me/", "doc.txt"));
        assertEquals("/Users/me/doc.txt", RemoteFile.absolute("/Users/me", "/Users/me/doc.txt"));
        JSONObject payload = obj("kind", "too-large", "thumbnail", "eA==", "name", "file.png", "path", "file.png",
                "size", 8, "mtimeMs", 123.55, "downloadLimit", 100);
        RemoteFile file = new RemoteFile(payload, "/tmp/test");
        assertTrue(file.hasPreview());
        JSONObject chunk = obj("path", "file.png", "size", 8, "mtimeMs", 123.55, "offset", 4, "data", "YWJjZA==");
        assertArrayEquals(new byte[]{97, 98, 99, 100}, file.chunk(chunk, 4));
        assertThrows(java.io.IOException.class, () -> file.chunk(chunk, 0));
        chunk.put("mtimeMs", 123.56);
        assertThrows(java.io.IOException.class, () -> file.chunk(chunk, 4));
        assertArrayEquals("你好\n".getBytes(java.nio.charset.StandardCharsets.UTF_8),
                new RemoteFile(obj("kind", "text", "text", "你好\n"), "").bytes());
    }
}
