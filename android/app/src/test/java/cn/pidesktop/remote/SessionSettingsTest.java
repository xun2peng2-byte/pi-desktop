package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;
import static org.junit.Assert.*;

public class SessionSettingsTest {
    private static JSONObject snapshot(JSONObject state) throws Exception {
        return new JSONObject().put("bundle", new JSONObject().put("state", state));
    }

    @Test public void switchesKernelWithoutLeakingPermissions() throws Exception {
        Conversation conversation = new Conversation(new JSONObject().put("file", "sample"));
        conversation.snapshot(snapshot(new JSONObject().put("backend", "codex")
                .put("permissionMode", "read-only").put("planMode", true)));
        assertEquals("read-only", conversation.permission);
        assertTrue(conversation.planMode);
        conversation.snapshot(snapshot(new JSONObject().put("backend", "antigravity-acp")
                .put("acpModes", new JSONArray().put(new JSONObject().put("id", "plan")))
                .put("acpMode", "default").put("fastMode", true)));
        assertFalse(conversation.planMode);
        assertTrue(conversation.fastMode);
        assertEquals("default", conversation.permission);
        assertEquals(1, conversation.acpModes.length());
        conversation.snapshot(snapshot(new JSONObject().put("backend", "pi")));
        assertEquals("", conversation.permission);
        assertEquals(0, conversation.acpModes.length());
        assertFalse(conversation.fastMode);
    }

    @Test public void upgradesOnlyTheOldPublicRelay() throws Exception {
        JSONObject old = new JSONObject().put("relayUrl", "wss://" + "140.233." + "175.39/pi-desktop/remote-ws")
                .put("sessionId", "test-session-id-12345678").put("secret", Wire.encode(new byte[32])).put("device", "test-device");
        Wire.Host migrated = new Wire.Host(old, true);
        assertEquals("wss://sub.superlower.bond/pi-desktop/remote-ws", migrated.relay);
        assertEquals("test-device", migrated.device);
        assertEquals("wss://example.org/custom", new Wire.Host(old.put("relayUrl", "wss://example.org/custom"), true).relay);
    }

    @Test public void legacyDesktopWithoutSettingsStillWorks() throws Exception {
        Conversation conversation = new Conversation(new JSONObject().put("file", "sample"));
        conversation.snapshot(snapshot(new JSONObject().put("model", new JSONObject().put("id", "m"))));
        assertTrue(conversation.ready);
        assertFalse(conversation.planMode);
        assertEquals("m", conversation.modelLabel());
    }

    @Test public void pendingPageBecomesTheCreatedSession() throws Exception {
        Conversation conversation = Conversation.pending("/work/demo");
        assertTrue(conversation.isPending());
        assertEquals("/work/demo", conversation.cwd);
        assertNotEquals(conversation.file, Conversation.pending("/work/demo").file);
        conversation.issue = "retry";
        conversation.created(new JSONObject().put("file", "/s/new.jsonl").put("backend", "codex"));
        assertFalse(conversation.isPending());
        assertEquals("/s/new.jsonl", conversation.file);
        assertEquals("/work/demo", conversation.cwd);
        assertEquals("codex", conversation.backend);
        assertEquals("", conversation.issue);
        assertFalse(conversation.ready);
    }

    @Test public void namesPermissionsInChineseAndTracksFullAccess() throws Exception {
        Conversation conversation = new Conversation(new JSONObject().put("file", "sample"));
        conversation.snapshot(snapshot(new JSONObject().put("backend", "codex").put("permissionMode", "workspace-write")));
        assertEquals("默认权限", conversation.permissionLabel());
        assertFalse(conversation.elevated());
        assertFalse(conversation.fullAccessSupported);
        conversation.snapshot(snapshot(new JSONObject().put("backend", "codex").put("permissionMode", "danger-full-access")
                .put("fullAccess", true)).put("fullAccessSupported", true));
        assertTrue(conversation.fullAccessSupported);
        assertEquals("完全权限", conversation.permissionLabel());
        assertTrue(conversation.elevated());
        assertTrue(Conversation.elevated("auto"));
        assertFalse(Conversation.elevated("accept-edits"));
        assertEquals("完全访问", Conversation.permissionLabel("danger-full-access", ""));
        assertEquals("Custom", Conversation.permissionLabel("custom", "Custom"));
        conversation.snapshot(snapshot(new JSONObject().put("backend", "pi")));
        assertEquals("", conversation.permissionLabel());
    }

    @Test public void parsesCachesAndResetsSwarmModeBackwardCompatibly() throws Exception {
        Conversation conversation = new Conversation(new JSONObject().put("file", "acp.jsonl").put("backend", "antigravity-acp"));
        // Legacy desktop omitting swarm fields keeps both false.
        conversation.snapshot(snapshot(new JSONObject().put("backend", "antigravity-acp")));
        assertFalse(conversation.swarmMode);
        assertFalse(conversation.swarmModeSupported);

        // Snapshot with swarmMode & swarmModeSupported enabled.
        conversation.snapshot(snapshot(new JSONObject().put("backend", "antigravity-acp")
                .put("swarmMode", true).put("swarmModeSupported", true)).put("swarmModeSupported", true));
        assertTrue(conversation.swarmMode);
        assertTrue(conversation.swarmModeSupported);

        // SessionCache round-trips swarmMode & swarmModeSupported cleanly.
        JSONObject cached = SessionCache.compactSnapshot(conversation);
        Conversation restored = new Conversation(new JSONObject().put("file", "acp.jsonl"));
        restored.snapshot(cached);
        assertTrue(restored.swarmMode);
        assertTrue(restored.swarmModeSupported);

        // Live metaUpdate (nested settings & flat fields) and swarm_mode event update state in place.
        conversation.metaUpdate(new JSONObject().put("settings", new JSONObject().put("swarmMode", false).put("swarmModeSupported", true)));
        assertFalse(conversation.swarmMode);
        assertTrue(conversation.swarmModeSupported);
        conversation.metaUpdate(new JSONObject().put("swarmMode", true));
        assertTrue(conversation.swarmMode);
        conversation.event(new JSONObject().put("type", "swarm_mode").put("enabled", false));
        assertFalse(conversation.swarmMode);

        // sessionReady capabilities can set swarmModeSupported without clearing transcript.
        conversation.sessionReady(new JSONObject()
                .put("settings", new JSONObject().put("swarmMode", true).put("swarmModeSupported", true))
                .put("capabilities", new JSONObject().put("swarmModeSupported", true)));
        assertTrue(conversation.swarmMode);
        assertTrue(conversation.swarmModeSupported);

        // Switching to a non-ACP kernel resets both fields cleanly.
        conversation.snapshot(snapshot(new JSONObject().put("backend", "codex").put("fastMode", true)));
        assertFalse(conversation.swarmMode);
        assertFalse(conversation.swarmModeSupported);
    }

    @Test public void startPagePreviewKeepsSwarmSupportedOnlyForAcp() throws Exception {
        Conversation acp = Conversation.pending("/repo");
        acp.snapshot(snapshot(new JSONObject().put("backend", "antigravity-acp")
                .put("swarmMode", true).put("swarmModeSupported", true)).put("swarmModeSupported", true));
        JSONObject display = StartPage.display(acp, java.util.List.of("/repo"));
        assertTrue(display.optBoolean("swarmModeSupported"));
        assertFalse(display.has("swarmMode"));

        Conversation freshAcp = Conversation.pending("/repo");
        StartPage.preview(freshAcp, display);
        assertTrue(freshAcp.swarmModeSupported);
        assertFalse(freshAcp.swarmMode);

        Conversation freshCodex = Conversation.pending("/repo");
        StartPage.preview(freshCodex, new JSONObject(display.toString()).put("backend", "codex"));
        assertFalse(freshCodex.swarmModeSupported);
    }

    @Test public void formatsSwarmAgentStatusAndSubtitleCleanly() {
        assertEquals("工作中", Chat.agentStatusLabel("working"));
        assertEquals("工作中", Chat.agentStatusLabel(" WORKING "));
        assertEquals("运行中", Chat.agentStatusLabel("running"));
        assertEquals("等待中", Chat.agentStatusLabel("waiting"));
        assertEquals("等待中", Chat.agentStatusLabel("idle"));
        assertEquals("已完成", Chat.agentStatusLabel("completed"));
        assertEquals("已完成", Chat.agentStatusLabel("done"));
        assertEquals("已停止", Chat.agentStatusLabel("stopped"));
        assertEquals("已结束", Chat.agentStatusLabel("killed"));
        assertEquals("异常", Chat.agentStatusLabel("failed"));
        assertEquals("异常", Chat.agentStatusLabel("error"));
        assertEquals("custom", Chat.agentStatusLabel("custom"));
        assertEquals("", Chat.agentStatusLabel(null));

        assertEquals("Gemini 3.1 Pro · AGY", Chat.agentSubtitle("Gemini 3.1 Pro", "agy"));
        assertEquals("GPT-5.4 · Codex", Chat.agentSubtitle("GPT-5.4", "codex-app-server"));
        assertEquals("Claude Sonnet · Pi", Chat.agentSubtitle("Claude Sonnet", "pi"));
        assertEquals("AGY", Chat.agentSubtitle("", "antigravity-acp"));
        assertEquals("Gemini 3.1 Pro", Chat.agentSubtitle("Gemini 3.1 Pro", ""));
        assertEquals("", Chat.agentSubtitle("", ""));
    }
}
