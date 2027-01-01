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

    @Test public void hostPersistsModelKernelAndThinkingPreferenceAndStartPageOverlaysIt() throws Exception {
        JSONObject pair = obj("relayUrl", "wss://example.org/", "sessionId", "test-pairing-id-123456",
                "secret", Wire.encode(new byte[32]),
                "preferredProvider", "untrusted", "preferredModelId", "untrusted-model", "preferredThinking", "high");
        Wire.Host fresh = new Wire.Host(pair, false);
        assertFalse(fresh.hasPreferredModel());
        assertEquals("", fresh.preferredThinking);

        fresh.preferredProvider = "antigravity-acp";
        fresh.preferredModelId = "gemini-4-neon";
        fresh.preferredThinking = "xhigh";
        Wire.Host restored = new Wire.Host(fresh.saved(), true);
        assertTrue(restored.hasPreferredModel());
        assertEquals("antigravity-acp", restored.preferredProvider);
        assertEquals("gemini-4-neon", restored.preferredModelId);
        assertEquals("xhigh", restored.preferredThinking);
        assertEquals("gemini-4-neon", restored.preferredModelJson().getString("modelId"));

        JSONObject desktopDefaults = obj(
                "backend", "antigravity-acp",
                "model", obj("provider", "antigravity-acp", "id", "gemini-4-carbon", "name", "Gemini 4 Carbon"),
                "effort", "medium",
                "models", new JSONArray()
                        .put(obj("provider", "antigravity-acp", "id", "gemini-4-carbon", "name", "Gemini 4 Carbon",
                                "levels", new JSONArray().put("low").put("medium")))
                        .put(obj("provider", "antigravity-acp", "id", "gemini-4-neon", "name", "Gemini 4 Neon",
                                "levels", new JSONArray().put("low").put("high").put("xhigh")))
                        .put(obj("provider", "codex-app-server", "id", "gpt-5.4", "name", "GPT-5.4",
                                "levels", new JSONArray().put("medium").put("high")))
        );

        JSONObject overlaid = StartPage.withPreference(desktopDefaults, "antigravity-acp", "gemini-4-neon", "xhigh");
        Conversation page = Conversation.pending("/repo");
        StartPage.preview(page, overlaid);
        assertEquals("antigravity-acp", page.backend);
        assertEquals("Gemini 4 Neon", page.modelLabel());
        assertEquals("xhigh", page.effort);
        assertEquals(3, page.levels.length());

        // Switching to another kernel updates backend and model cleanly.
        JSONObject codexOverlaid = StartPage.withPreference(desktopDefaults, "codex-app-server", "gpt-5.4", "high");
        Conversation codexPage = Conversation.pending("/repo");
        StartPage.preview(codexPage, codexOverlaid);
        assertEquals("codex", codexPage.backend);
        assertEquals("GPT-5.4", codexPage.modelLabel());
        assertEquals("high", codexPage.effort);

        // Unavailable saved model gracefully falls back to desktop default without crashing.
        JSONObject fallback = StartPage.withPreference(desktopDefaults, "codex-app-server", "removed-model", "high");
        assertEquals("gemini-4-carbon", fallback.getJSONObject("model").getString("id"));
    }

    @Test public void startPageAbortCallbackRunsOnFailOrResetButNotAfterReady() {
        StartPage page = new StartPage("draft");
        List<String> log = new ArrayList<>();
        page.enqueue(() -> log.add("ready"), () -> log.add("abort"));
        page.fail();
        assertEquals(List.of("abort"), log);

        log.clear();
        page.retry();
        page.enqueue(() -> log.add("ready"), () -> log.add("abort"));
        page.ready();
        page.reset(false);
        assertEquals(List.of("ready"), log);
    }

    @Test public void missingSessionDetectionAndEmptyDraftClassification() {
        assertTrue(Conversation.isMissingSession(obj("sessionMissing", true)));
        assertTrue(Conversation.isMissingSession(obj("error", "远程会话不在桌面会话列表中")));
        assertFalse(Conversation.isMissingSession(obj("error", "网络超时")));

        Conversation empty = new Conversation(obj("file", "draft.jsonl", "cwd", "/repo"));
        assertTrue(empty.isEmptyDraft());
        empty.recoveredMissing = true;
        empty.snapshot(obj("bundle", obj("state", obj("backend", "antigravity-acp"),
                "messages", new JSONArray().put(obj("role", "user", "content", "hello")))));
        assertFalse(empty.recoveredMissing);
        assertFalse(empty.isEmptyDraft());
    }

    @Test public void promptStartersProvideLocalizedQuickActions() {
        List<StartPage.Starter> starters = StartPage.starters();
        assertEquals(4, starters.size());
        for (StartPage.Starter starter : starters) {
            assertFalse(starter.icon().isEmpty());
            assertFalse(starter.label().isEmpty());
            assertFalse(starter.prompt().isEmpty());
        }
        assertEquals("排查代码", starters.get(0).label());
        assertEquals("运行测试", starters.get(1).label());
        assertEquals("总结变更", starters.get(2).label());
        assertEquals("检查服务器", starters.get(3).label());
    }
}
