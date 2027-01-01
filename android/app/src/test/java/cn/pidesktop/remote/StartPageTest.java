package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Wire.obj;
import static org.junit.Assert.*;

/** Check startup ordering, draft ownership, single delivery and host isolation without Android views. */
public class StartPageTest {
    @Test public void chooseFirstValidEntryAndKeepExplicitChoiceAcrossIndexRefresh() {
        JSONObject index = obj("projects", new JSONArray().put("").put(42).put(" /first").put("/second").put("/second"));
        List<String> entries = StartPage.projects(index);
        assertEquals(List.of(" /first", "/second"), entries);
        StartPage page = new StartPage("draft");
        assertEquals(" /first", page.project(entries, "/second"));
        page.choose();
        assertEquals("/second", page.project(entries, "/second"));
        assertEquals("/new", page.project(List.of("/new"), "/second"));
        assertEquals("", page.project(List.of(), "/old"));
    }

    @Test public void reconnectOrSwitchIgnoresOutOfOrderStartsAndNeverReplaysASend() {
        StartPage page = new StartPage("draft");
        Object previous = page.begin();
        assertNull(page.begin());
        List<String> sent = new ArrayList<>();
        page.enqueue(() -> sent.add("old"));
        page.reset(true);
        Object next = page.begin();
        assertFalse(page.current(previous));
        assertTrue(page.current(next));
        page.enqueue(() -> sent.add("first"));
        assertThrows(IllegalStateException.class, () -> page.enqueue(() -> sent.add("duplicate")));
        page.ready();
        page.ready();
        assertEquals(List.of("first"), sent);
        assertFalse(page.waiting());
    }

    @Test public void failedStartWaitsForAnExplicitRetryAndClearsQueuedAction() {
        StartPage page = new StartPage("draft");
        page.begin();
        page.enqueue(() -> fail("an abandoned prompt must not be sent"));
        page.fail();
        assertFalse(page.waiting());
        assertNull(page.begin());
        page.retry();
        assertNotNull(page.begin());
        page.ready();
    }

    @Test public void warmSnapshotUsesActualModelButKeepsDraftIdentityUntilClaim() {
        Conversation page = Conversation.pending("/first");
        String original = page.draftKey();
        StartPage.preview(page, obj("model", obj("id", "previous"), "fullAccess", true));
        assertEquals("previous", page.modelLabel());
        assertFalse(page.fullAccess);
        assertFalse(page.ready);
        page.created(obj("file", "real"));
        page.snapshot(obj("bundle", obj("state", obj("model", obj("id", "actual"), "fullAccess", true))));
        assertEquals("actual", page.modelLabel());
        assertEquals(original, page.draftKey());
        page.start = null;
        assertEquals("real", page.draftKey());
    }

    @Test public void cachedLabelsArePerComputerAndContainNoHistoryOrPermissions() throws Exception {
        Conversation page = Conversation.pending("/first");
        page.snapshot(obj("bundle", obj("state", obj("model", obj("id", "live"), "fullAccess", true),
                "messages", new JSONArray().put(obj("role", "user", "content", "private message")))));
        JSONObject display = StartPage.display(page, List.of("/first"));
        assertFalse(display.toString().contains("private message"));
        assertFalse(display.has("fullAccess"));
        JSONObject pair = obj("relayUrl", "wss://example.org/", "sessionId", "test-pairing-id-123456", "secret",
                Wire.encode(new byte[32]), "composer", display, "project", "/last");
        Wire.Host host = new Wire.Host(pair, false);
        assertNull(host.composer);
        host.composer = display;
        Wire.Host restored = new Wire.Host(host.saved(), true);
        assertEquals("live", restored.composer.getJSONObject("model").getString("id"));
        assertEquals(List.of("/first"), StartPage.projects(restored.composer));
    }

    @Test public void pluginPopupJoinsPrefetchAndRejectsOldProjects() {
        StartPage page = new StartPage("draft");
        List<Consumer<JSONObject>> reads = new ArrayList<>();
        List<JSONObject> seen = new ArrayList<>();
        page.begin();
        page.catalog(reads::add, null);
        page.catalog(reads::add, seen::add);
        assertEquals(1, reads.size());
        page.reset(true);
        page.begin();
        page.catalog(reads::add, seen::add);
        JSONObject tools = obj("success", true, "data", obj("tools", new JSONArray()));
        reads.get(0).accept(tools);
        assertTrue(seen.isEmpty());
        reads.get(1).accept(tools);
        page.catalog(reads::add, seen::add);
        assertEquals(2, reads.size());
        assertEquals(2, seen.size());
    }

    @Test public void lightSettingsUpdateModelWithoutRebuildingHistory() {
        Conversation page = new Conversation(obj("file", "s.jsonl", "cwd", "/repo", "backend", "antigravity-acp"));
        page.snapshot(obj("bundle", obj(
                "state", obj("model", obj("provider", "antigravity-acp", "id", "gemini-4-neon"),
                        "backend", "antigravity-acp", "thinkingLevel", "medium", "acpMode", "default", "fastMode", false),
                "thinkingLevels", new JSONArray().put("low").put("medium").put("high"),
                "messages", new JSONArray().put(obj("role", "user", "content", "hello")))));
        int versionBefore = page.historyVersion;
        assertEquals(1, page.rows.size());
        page.applySettings(obj(
                "backend", "antigravity-acp",
                "model", obj("provider", "antigravity-acp", "id", "gemini-4-carbon"),
                "thinkingLevel", "high",
                "thinkingLevels", new JSONArray().put("low").put("high"),
                "acpMode", "plan",
                "fastMode", false,
                "planMode", true));
        assertEquals(versionBefore, page.historyVersion);
        assertEquals(1, page.rows.size());
        assertEquals("gemini-4-carbon", page.modelLabel());
        assertEquals("high", page.effort);
        assertEquals(2, page.levels.length());
        assertEquals("plan", page.permission);
        assertTrue(page.planMode);
        assertFalse(page.fastMode);
    }
}
