package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.security.GeneralSecurityException;
import java.util.Arrays;
import java.util.Collections;
import java.util.List;

import static cn.pidesktop.remote.Wire.obj;
import static org.junit.Assert.*;

/** Unit tests for Protocol v3, Wire v2 raw deflate, optimistic outbox, thinking/turn_phase, incremental Markdown & cache. */
public class ProtocolV3Test {
    private static Wire makeWire() throws Exception {
        byte[] secret = new byte[32];
        Arrays.fill(secret, (byte) 7);
        String p = obj("sessionId", "abcdefghijklmnOP1234_567", "hostName", "测试机",
                "relayUrl", "wss://example.invalid/ws", "secret", Wire.encode(secret)).toString();
        return new Wire(Wire.Host.fromLink("https://example.invalid/remote/#pair=" + Wire.encode(Wire.utf8(p))));
    }

    @Test public void wireV2DeflateRoundTripV1FallbackAndNonMutation() throws Exception {
        Wire sender = makeWire();
        Wire receiver = makeWire();
        sender.setCompressDeflate(true);

        // Small payloads (< 1024 bytes) stay v1 and caller JSONObject is never mutated.
        JSONObject small = obj("type", "prompt", "message", "hi");
        JSONObject smallEnv = sender.encrypt(small);
        assertFalse("encrypt must not mutate caller payload", small.has("deviceId"));
        assertEquals(1, smallEnv.getInt("v"));
        assertFalse(smallEnv.has("z"));
        assertEquals("hi", receiver.decrypt(smallEnv).getString("message"));

        // Large compressible payloads (> 1024 bytes) upgrade to v2 with raw deflate (z=1).
        String repeated = "Antigravity 流式优化测试 ".repeat(150);
        JSONObject large = obj("type", "session_snapshot", "text", repeated);
        JSONObject largeEnv = sender.encrypt(large);
        assertFalse(large.has("deviceId"));
        assertEquals(2, largeEnv.getInt("v"));
        assertEquals(1, largeEnv.getInt("z"));
        assertTrue("v2 envelope should be dramatically smaller than plaintext",
                largeEnv.getString("data").length() < repeated.length() / 3);
        JSONObject decoded = receiver.decrypt(largeEnv);
        assertEquals(repeated, decoded.getString("text"));
        // Replay protection still rejects re-delivered v2 frames.
        assertNull(receiver.decrypt(largeEnv));

        // Invalid z version on v2 must fail authentication/validation.
        JSONObject badZ = obj("v", 2, "z", 9, "iv", largeEnv.getString("iv"), "data", largeEnv.getString("data"));
        assertThrows(GeneralSecurityException.class, () -> receiver.decrypt(badZ));
    }

    @Test public void wireDecryptsNodeZlibDeflateRawV2Fixture() throws Exception {
        // Generated with Node.js zlib.deflateRawSync + crypto.createCipheriv('aes-256-gcm') + AAD 'pi-desktop-remote-v2'
        Wire wire = makeWire();
        JSONObject nodeV2 = obj("v", 2, "z", 1, "iv", "BAQEBAQEBAQEBAQE",
                "data", "_mXihDdbKSI7cGACJjj-ty1n_xf3w5FB41q7Coctz-h9gpyN3sb9qhRZkW1XqYyn18gSO8Cx5e5Suk16FUyOoe0ig6jFxMCmCtrrKnb7APunck7tI74LOB0PV1T9w-FukjlONgqgXWfixA4_mQ");
        JSONObject decoded = wire.decrypt(nodeV2);
        assertEquals("events", decoded.getString("type"));
        assertEquals("你好反重力 ".repeat(120), decoded.getString("text"));
        assertNull(wire.decrypt(nodeV2));
    }

    @Test public void optimisticIdleSendAndClientMsgIdReconciliation() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.snapshot(obj("bundle", obj("state", obj("isStreaming", false, "backend", "antigravity-acp"),
                "messages", new JSONArray())));

        // Idle optimistic send stays WAITING (not MISSED) even while running=false until agent_start arrives.
        Conversation.Row opt = c.enqueueMessage("帮我重构", Collections.emptyList(), Collections.emptyList(), "cid-100", false);
        c.queue.accept(opt, false);
        assertEquals(1, c.queue.items().size());
        assertEquals(MessageQueue.State.WAITING, c.queue.items().get(0).state());
        assertEquals("已发送", c.queue.items().get(0).displayLabel(true));

        // Server echoes message_start with clientMsgId (even if text differs slightly) -> deterministic match!
        c.event(obj("type", "agent_start"));
        c.event(obj("type", "message_start", "clientMsgId", "cid-100",
                "message", obj("role", "user", "content", "帮我重构（已展开）", "timestamp", 1000)));
        assertTrue(c.queue.isEmpty());
        assertEquals(1, c.rows.size());
    }

    @Test public void emptyTextAttachmentSteerDoesNotFalselyMatchPlainTextOnAntigravity() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.snapshot(obj("bundle", obj("state", obj("isStreaming", true, "backend", "antigravity-acp"),
                "messages", new JSONArray())));

        Conversation.Row photoOnly = c.enqueueMessage("",
                List.of(new Conversation.Picture("", "YWJj", "image/jpeg")),
                Collections.emptyList(), "", true);
        c.queue.accept(photoOnly, true);
        assertEquals("将中断并继续", c.queue.items().get(0).displayLabel(true));

        // Plain-text user message must NOT falsely clear the empty-text photo steer (old String.indexOf("") bug).
        c.event(obj("type", "message_start", "message", obj("role", "user", "content", "hello", "timestamp", 200)));
        assertEquals(1, c.queue.items().size());

        // User message with an image DOES reconcile the photo-only steer.
        JSONObject imgMsg = obj("role", "user", "timestamp", 300,
                "content", new JSONArray().put(obj("type", "image", "mimeType", "image/jpeg", "data", "YWJj")));
        c.event(obj("type", "message_start", "message", imgMsg));
        assertTrue(c.queue.isEmpty());

        // Failure & retry flow on MessageQueue
        Conversation.Row retryable = c.enqueueMessage("测试重发", Collections.emptyList(), Collections.emptyList(), "cid-2", false);
        c.queue.fail(retryable, "网络超时");
        assertEquals(MessageQueue.State.FAILED, c.queue.items().get(0).state());
        assertTrue(c.queue.items().get(0).displayLabel(true).contains("网络超时"));
        c.queue.retry(retryable, 300);
        assertEquals(MessageQueue.State.SENDING, c.queue.items().get(0).state());
    }

    @Test public void turnPhaseThinkingSuppressedDeltaCompleteAndAborted() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.event(obj("type", "agent_start"));
        c.event(obj("type", "turn_phase", "phase", "thinking", "label", "正在思考"));
        assertEquals("thinking", c.turnPhase);
        assertEquals("", c.phaseLabel);
        assertEquals("", c.activity);
        c.event(obj("type", "turn_phase", "phase", "thinking"));
        assertEquals("thinking", c.turnPhase);
        assertEquals("", c.phaseLabel);
        assertEquals("", c.activity);

        // Live thinking events must NOT create any assistant row or retain reasoning text/duration.
        c.event(obj("type", "message_start", "message", obj("role", "assistant", "content", new JSONArray())));
        c.event(obj("type", "message_update", "assistantMessageEvent", obj("type", "thinking_start")));
        c.event(obj("type", "message_update", "assistantMessageEvent", obj("type", "thinking_delta", "delta", "第一步分析")));
        c.event(obj("type", "message_update", "assistantMessageEvent", obj("type", "thinking_end", "content", "完整思考")));
        assertTrue(c.rows.isEmpty());

        // First text_delta creates the answer row with zero thinking text/duration and clears turnPhase.
        c.event(obj("type", "message_update", "assistantMessageEvent", obj("type", "text_delta", "delta", "最终回答")));
        assertEquals(1, c.rows.size());
        assertFalse(c.rows.get(0).thinkingActive);
        assertFalse(c.rows.get(0).hasThinking());
        assertEquals("", c.rows.get(0).thinking);
        assertEquals(0L, c.rows.get(0).thinkingMs);
        assertEquals("最终回答", c.rows.get(0).text);
        assertEquals("", c.turnPhase);
        assertEquals("", c.phaseLabel);

        // Compact message_end with deltaComplete=true and empty content still keeps accumulated streamed text!
        c.event(obj("type", "message_end", "deltaComplete", true,
                "message", obj("role", "assistant", "content", "", "timestamp", 500)));
        assertEquals(1, c.rows.size());
        assertEquals("最终回答", c.rows.get(0).text);
        assertEquals("", c.rows.get(0).thinking);
        assertEquals(0L, c.rows.get(0).thinkingMs);
        assertEquals(500L, c.rows.get(0).time);

        // Non-thinking turn_phase (tool / retrying / compacting) + Antigravity built-in tool mapping stay intact.
        c.event(obj("type", "turn_phase", "phase", "tool", "toolName", "view_file", "target", "Chat.java"));
        assertEquals("正在查阅文件 · Chat.java", c.phaseLabel);
        assertEquals("正在修改文件 · MainActivity.java", Conversation.toolLabel("replace_file_content", "", "edit", "MainActivity.java"));
        assertEquals("正在搜索代码", Conversation.toolLabel("grep_search", "", "search", ""));
        assertEquals("蜂群调度", Conversation.toolLabel("swarm", "", "other", ""));
        assertEquals("蜂群发帖", Conversation.toolLabel("post_message", "", "other", ""));
        assertEquals("读取蜂群板", Conversation.toolLabel("read_board", "", "other", ""));
        assertEquals("等待蜂群回复", Conversation.toolLabel("swarm_wait", "", "other", ""));

        c.event(obj("type", "turn_phase", "phase", "retrying", "count", 2));
        assertEquals("正在重试（第 2 次）…", c.phaseLabel);
        c.event(obj("type", "turn_phase", "phase", "compacting"));
        assertEquals("正在整理上下文…", c.phaseLabel);

        // agent_settled preserves aborted=true and clears turnPhase
        c.event(obj("type", "agent_settled", "aborted", true));
        assertTrue(c.lastAborted);
        assertFalse(c.running);
        assertEquals("", c.turnPhase);
        assertEquals("", c.phaseLabel);
    }

    @Test public void historyAndPrependDropThinkingBlocksAndDuration() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        JSONObject thinkingOnly = obj("role", "assistant", "timestamp", 10, "thinkingMs", 5200,
                "content", new JSONArray().put(obj("type", "thinking", "thinking", "仅内部推理")));
        JSONObject mixed = obj("role", "assistant", "timestamp", 20, "thinkingMs", 3400,
                "content", new JSONArray()
                        .put(obj("type", "thinking", "thinking", "步骤一"))
                        .put(obj("type", "text", "text", "公开回复")));
        c.snapshot(obj("bundle", obj("state", obj("backend", "antigravity-acp"),
                "messages", new JSONArray().put(thinkingOnly).put(mixed))));
        assertEquals(1, c.rows.size());
        assertEquals("公开回复", c.rows.get(0).text);
        assertEquals("", c.rows.get(0).thinking);
        assertEquals(0L, c.rows.get(0).thinkingMs);
        assertFalse(c.rows.get(0).hasThinking());

        JSONObject olderMixed = obj("role", "assistant", "timestamp", 5, "thinkingMs", 1800,
                "content", new JSONArray()
                        .put(obj("type", "thinking", "text", "历史思考"))
                        .put(obj("type", "text", "text", "更早回答")));
        c.prepend(obj("messages", new JSONArray().put(thinkingOnly).put(olderMixed)));
        assertEquals(2, c.rows.size());
        assertEquals("更早回答", c.rows.get(0).text);
        assertEquals("", c.rows.get(0).thinking);
        assertEquals(0L, c.rows.get(0).thinkingMs);
        assertFalse(c.rows.get(0).hasThinking());
    }

    @Test public void tracksDeduplicatesCompletesAndClearsSwarmToolSteps() {
        assertTrue(Conversation.isSwarmTool("swarm"));
        assertTrue(Conversation.isSwarmTool("SWARM"));
        assertTrue(Conversation.isSwarmTool("post_message"));
        assertTrue(Conversation.isSwarmTool("read_board"));
        assertTrue(Conversation.isSwarmTool("swarm_wait"));
        assertFalse(Conversation.isSwarmTool("view_file"));
        assertFalse(Conversation.isSwarmTool(""));
        assertFalse(Conversation.isSwarmTool(null));

        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.event(obj("type", "agent_start"));

        // tool_execution_start without a "command" object + matching turn_phase must dedupe to 1 running step.
        c.event(obj("type", "tool_execution_start", "toolName", "swarm", "title", "蜂群调度 · add scout", "kind", "other"));
        c.event(obj("type", "turn_phase", "phase", "tool", "toolName", "swarm", "label", "蜂群调度 · add scout"));
        assertEquals(1, c.swarmSteps.size());
        assertEquals("蜂群调度 · add scout", c.swarmSteps.get(0).label());
        assertTrue(c.swarmSteps.get(0).running());
        assertFalse(c.swarmSteps.get(0).failed());

        // Normal completion
        c.event(obj("type", "tool_execution_end", "toolName", "swarm", "title", "蜂群调度 · add scout", "isError", false));
        assertFalse(c.swarmSteps.get(0).running());
        assertFalse(c.swarmSteps.get(0).failed());

        // Non-swarm tool updates phaseLabel without polluting swarmSteps.
        c.event(obj("type", "tool_execution_start", "toolName", "view_file", "target", "Chat.java"));
        assertEquals("正在查阅文件 · Chat.java", c.phaseLabel);
        assertEquals(1, c.swarmSteps.size());
        c.event(obj("type", "tool_execution_end", "toolName", "view_file"));

        // Swarm step starting from base label then refined by turn_phase, then failing with isError=true.
        c.event(obj("type", "tool_execution_start", "toolName", "read_board"));
        c.event(obj("type", "turn_phase", "phase", "tool", "toolName", "read_board", "label", "读取蜂群板 · since #4"));
        assertEquals(2, c.swarmSteps.size());
        assertEquals("读取蜂群板 · since #4", c.swarmSteps.get(1).label());
        assertTrue(c.swarmSteps.get(1).running());
        c.event(obj("type", "tool_execution_end", "toolName", "read_board", "isError", true));
        assertFalse(c.swarmSteps.get(1).running());
        assertTrue(c.swarmSteps.get(1).failed());

        // Cap at 24 steps within a single turn.
        for (int i = 0; i < 30; i++) {
            c.event(obj("type", "tool_execution_start", "toolName", "post_message", "title", "蜂群发帖 · #" + i));
            c.event(obj("type", "tool_execution_end", "toolName", "post_message", "title", "蜂群发帖 · #" + i));
        }
        assertEquals(24, c.swarmSteps.size());
        assertEquals("蜂群发帖 · #29", c.swarmSteps.get(23).label());

        // agent_settled clears turn-scoped swarmSteps.
        c.event(obj("type", "agent_settled"));
        assertTrue(c.swarmSteps.isEmpty());

        // snapshot also clears stale swarmSteps.
        c.event(obj("type", "tool_execution_start", "toolName", "swarm_wait", "title", "等待蜂群回复 · all"));
        assertEquals(1, c.swarmSteps.size());
        c.snapshot(obj("bundle", obj("state", obj("backend", "antigravity-acp"), "messages", new JSONArray())));
        assertTrue(c.swarmSteps.isEmpty());
    }

    @Test public void sessionReadyAndMetaUpdateDoNotClearTranscript() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.snapshot(obj("preview", true, "bundle", obj(
                "state", obj("backend", "antigravity-acp", "model", obj("provider", "antigravity-acp", "id", "gemini-3", "name", "Gemini 3")),
                "messages", new JSONArray().put(obj("role", "user", "content", "hi", "timestamp", 1)))));
        assertTrue(c.previewOnly);
        assertEquals("Gemini 3", c.modelLabel());
        assertEquals("Antigravity", Conversation.kernel(c.backend));
        assertEquals("Google", Conversation.kernel("google"));
        int ver = c.historyVersion;

        c.sessionReady(obj("file", "agy.jsonl",
                "settings", obj("acpMode", "accept-edits", "thinkingLevel", "high",
                        "thinkingLevels", new JSONArray().put("low").put("high")),
                "capabilities", obj("forkSupported", false, "fileUploads", true, "composerTools", true)));
        assertFalse(c.previewOnly);
        assertEquals(ver, c.historyVersion);
        assertEquals(1, c.rows.size());
        assertFalse(c.forkSupported);
        assertTrue(c.fileUploads);
        assertEquals("accept-edits", c.permission);
        assertEquals("high", c.effort);

        c.metaUpdate(obj("file", "agy.jsonl", "title", "重构渲染引擎"));
        assertEquals("重构渲染引擎", c.title);
        assertEquals(ver, c.historyVersion);
    }

    @Test public void sessionIndexDeltaAndCompactSnapshot() {
        JSONObject base = obj("revision", 3,
                "projects", new JSONArray().put("/repo"),
                "sessions", new JSONArray()
                        .put(obj("file", "a.jsonl", "title", "A", "updatedAt", 100))
                        .put(obj("file", "b.jsonl", "title", "B", "updatedAt", 200)));
        JSONObject delta = obj("revision", 4,
                "upserts", new JSONArray()
                        .put(obj("file", "b.jsonl", "title", "B-updated", "updatedAt", 300))
                        .put(obj("file", "c.jsonl", "title", "C", "updatedAt", 400)),
                "removed", new JSONArray().put("a.jsonl"));

        JSONObject merged = SessionCache.applyIndexDelta(base, delta);
        assertEquals(4, merged.optInt("revision"));
        assertEquals(1, merged.optJSONArray("projects").length());
        JSONArray sessions = merged.optJSONArray("sessions");
        assertEquals(2, sessions.length());
        assertEquals("b.jsonl", sessions.optJSONObject(0).optString("file"));
        assertEquals("B-updated", sessions.optJSONObject(0).optString("title"));
        assertEquals("c.jsonl", sessions.optJSONObject(1).optString("file"));
    }

    @Test public void incrementalMarkdownBlocksAndGfmTableExtraction() {
        String md = "Intro line\n\n"
                + "| Col A | Col B |\n"
                + "| --- | :---: |\n"
                + "| 1 | 2 |\n\n"
                + "```java\nint x = 1;\n```\n\n"
                + "Outro paragraph";
        List<MarkdownBlocks.Block> direct = MarkdownBlocks.splitForDisplay(md);
        assertEquals(4, direct.size());
        assertFalse(direct.get(0).code());
        assertFalse(direct.get(0).table());
        assertTrue(direct.get(1).table());
        assertTrue(direct.get(2).code());
        assertEquals("java", direct.get(2).language());
        assertEquals("Outro paragraph", direct.get(3).text());

        // Stream in 7-char chunks using Incremental and verify exact parity + monotonic consumedOffset.
        MarkdownBlocks.Incremental inc = new MarkdownBlocks.Incremental();
        List<MarkdownBlocks.Block> last = List.of();
        for (int end = 7; end <= md.length() + 6; end += 7) {
            last = inc.update(md.substring(0, Math.min(md.length(), end)));
        }
        assertEquals(direct, last);
        assertTrue("consumedOffset should advance past finalized table and code block", inc.consumedOffset() > 30);

        // Single pipe line without separator row remains normal prose (never misclassified as table).
        List<MarkdownBlocks.Block> pipeProse = MarkdownBlocks.splitForDisplay("plain | pipe | line");
        assertEquals(1, pipeProse.size());
        assertFalse(pipeProse.get(0).table());
    }

    @Test public void startPageCachesAcpMetadataWithoutFullAccess() {
        Conversation page = Conversation.pending("/repo");
        page.snapshot(obj("bundle", obj(
                "state", obj("backend", "antigravity-acp",
                        "model", obj("provider", "antigravity-acp", "id", "gemini-3-pro", "name", "Gemini 3 Pro"),
                        "acpMode", "accept-edits",
                        "acpModes", new JSONArray().put(obj("id", "default", "name", "Default")).put(obj("id", "accept-edits", "name", "Auto")),
                        "fullAccess", true,
                        "kernels", obj("google", obj("installed", true, "connected", true))),
                "thinkingLevels", new JSONArray().put("low").put("high"),
                "providerNames", obj("openai", "OpenAI"),
                "messages", new JSONArray().put(obj("role", "user", "content", "secret")))));

        JSONObject cached = StartPage.display(page, List.of("/repo"));
        assertFalse(cached.has("fullAccess"));
        assertFalse(cached.toString().contains("secret"));
        assertEquals("accept-edits", cached.optString("acpMode"));
        assertEquals(2, cached.optJSONArray("acpModes").length());
        assertTrue(cached.optJSONObject("kernels").optJSONObject("google").optBoolean("connected"));

        Conversation cold = Conversation.pending("/repo");
        StartPage.preview(cold, cached);
        assertEquals("antigravity-acp", cold.backend);
        assertEquals("accept-edits", cold.permission);
        assertEquals(2, cold.acpModes.length());
        assertEquals("Gemini 3 Pro", cold.modelLabel());
        assertEquals("OpenAI", cold.providers.optString("openai"));
        assertTrue(cold.kernels.optJSONObject("google").optBoolean("connected"));
        assertFalse(cold.fullAccess);
    }

    @Test public void retryQueuedUpdatesClientMsgIdAndSteerFlag() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.snapshot(obj("bundle", obj("state", obj("isStreaming", true, "backend", "antigravity-acp"),
                "messages", new JSONArray())));
        Conversation.Row row = c.enqueueMessage("继续", Collections.emptyList(), Collections.emptyList(), "cid-old", true);
        c.queue.fail(row, "超时");

        // Retrying when turn is now idle must switch steer=false and update clientMsgId to cid-new!
        c.queue.retry(row, 10, "cid-new", false);
        c.queue.accept(row, false);
        assertEquals(MessageQueue.State.WAITING, c.queue.items().get(0).state());
        assertEquals("cid-new", c.queue.items().get(0).clientMsgId());
        assertFalse(c.queue.items().get(0).steer());

        c.event(obj("type", "message_start", "clientMsgId", "cid-new",
                "message", obj("role", "user", "content", "继续", "timestamp", 50)));
        assertTrue(c.queue.isEmpty());
    }

    @Test public void sessionReadyHandlesErrorInteractionsPartialNullModelAndDeltaCompleteError() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.snapshot(obj("preview", true, "bundle", obj(
                "state", obj("backend", "antigravity-acp",
                        "model", obj("provider", "antigravity-acp", "id", "gemini-3", "name", "Gemini 3"),
                        "planMode", true),
                "messages", new JSONArray())));

        // Mount error in session_ready must keep previewOnly=true and set issue.
        c.sessionReady(obj("file", "agy.jsonl", "error", "ACP 启动失败"));
        assertTrue(c.previewOnly);
        assertEquals("ACP 启动失败", c.issue);

        // Successful session_ready clears error, clears previewOnly, and restores pending interactions.
        c.sessionReady(obj("file", "agy.jsonl",
                "settings", obj("model", JSONObject.NULL, "acpMode", "plan"),
                "interactions", new JSONArray().put(obj("id", "ask-1", "method", "confirm", "title", "Run?"))));
        assertFalse(c.previewOnly);
        assertEquals("", c.issue);
        assertEquals("Gemini 3", c.modelLabel()); // partial model: null must NOT wipe model!
        assertEquals("plan", c.permission);
        assertEquals(1, c.approvals.size());

        // deltaComplete=true with empty content + errorMessage must preserve streamed text AND append error!
        c.event(obj("type", "message_start", "message", obj("role", "assistant", "content", new JSONArray())));
        c.event(obj("type", "message_update", "assistantMessageEvent", obj("type", "text_delta", "delta", "部分回答")));
        c.event(obj("type", "message_end", "deltaComplete", true,
                "message", obj("role", "assistant", "content", "", "errorMessage", "上游超时", "timestamp", 99)));
        assertEquals(1, c.rows.size());
        assertTrue(c.rows.get(0).error);
        assertEquals("部分回答\n上游超时", c.rows.get(0).text);
    }

    @Test public void streamingGfmTableDoesNotFreezeBeforeTrailingNewline() {
        MarkdownBlocks.Incremental inc = new MarkdownBlocks.Incremental();
        String partial = "| A | B |\n| --- | --- |\n| 1 | 2 |\npartial_no_pipe_yet";
        List<MarkdownBlocks.Block> mid = inc.update(partial);
        assertEquals(0, inc.consumedOffset());
        assertTrue(mid.get(0).table());

        // Once the line actually completes as a table row with '|', table includes it!
        List<MarkdownBlocks.Block> next = inc.update(partial + " | val |\n\nAfter");
        assertEquals(2, next.size());
        assertTrue(next.get(0).table());
        assertTrue(next.get(0).text().contains("partial_no_pipe_yet | val |"));
        assertEquals("After", next.get(1).text());
        assertTrue(inc.consumedOffset() > 0);
    }

    @Test public void mergedMultiSteerWithLastClientMsgIdClearsAllEarlierSteers() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.snapshot(obj("bundle", obj("state", obj("isStreaming", true, "backend", "antigravity-acp"),
                "messages", new JSONArray())));
        Conversation.Row s1 = c.enqueueMessage("先改接口", Collections.emptyList(), Collections.emptyList(), "cid-1", true);
        c.queue.accept(s1, true);
        Conversation.Row s2 = c.enqueueMessage("再补测试", Collections.emptyList(), Collections.emptyList(), "cid-2", true);
        c.queue.accept(s2, true);
        assertEquals(2, c.queue.items().size());

        // ACP _resumeSteer merges both steers into one user message carrying only the last clientMsgId ("cid-2").
        c.event(obj("type", "message_start", "clientMsgId", "cid-2",
                "message", obj("role", "user", "content", "先改接口\n再补测试", "timestamp", 400)));
        assertTrue("Both merged steers must be cleared, not just cid-2", c.queue.isEmpty());
    }

    @Test public void hydratesLiveTurnMidStreamAndCompletesWithoutTruncation() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        JSONObject liveTurn = obj(
                "phase", "tool",
                "assistantMessage", obj("role", "assistant", "timestamp", 200,
                        "content", "<think>内部草稿</think>已开始分析<dcp-id>d1</dcp-id>"),
                "activeTools", new JSONArray()
                        .put(obj("toolCallId", "tc-1", "toolName", "run_command",
                                "args", obj("CommandLine", "npm test")))
                        .put(obj("toolCallId", "tc-2", "toolName", "swarm",
                                "title", "蜂群调度 · verifier")),
                "plan", new JSONArray()
                        .put(obj("content", "解析 liveTurn", "status", "completed", "priority", "high"))
                        .put(obj("content", "验证单测", "status", "in_progress", "priority", "medium"))
        );
        c.snapshot(obj("bundle", obj(
                "state", obj("isStreaming", true, "backend", "antigravity-acp"),
                "messages", new JSONArray().put(obj("role", "user", "content", "修同步", "timestamp", 100)),
                "liveTurn", liveTurn)));

        assertTrue(c.running);
        assertEquals(2, c.rows.size());
        assertEquals("已开始分析", c.rows.get(1).text);
        assertEquals(2, c.activeTools().size());
        assertEquals(1, c.swarmSteps.size());
        assertEquals("tc-2", c.swarmSteps.get(0).toolCallId());
        assertEquals(2, c.planSteps().size());
        assertTrue(c.planSteps().get(0).completed());
        assertTrue(c.planSteps().get(1).inProgress());

        // Subsequent text_delta appends cleanly onto the hydrated prefix.
        c.event(obj("type", "message_update", "assistantMessageEvent",
                obj("type", "text_delta", "contentIndex", 0, "delta", "，继续输出")));
        assertEquals("已开始分析，继续输出", c.rows.get(1).text);

        // Full content on message_end replaces cleanly without duplication or truncation.
        c.event(obj("type", "message_end", "message",
                obj("role", "assistant", "content", "<think>hidden</think>已开始分析，继续输出，完整结束。", "timestamp", 250)));
        assertEquals(2, c.rows.size());
        assertEquals("已开始分析，继续输出，完整结束。", c.rows.get(1).text);

        // session_ready respects isStreaming=true (and false).
        c.sessionReady(obj("file", "agy.jsonl", "isStreaming", true));
        assertTrue(c.running);
        c.sessionReady(obj("file", "agy.jsonl", "isStreaming", false));
        assertFalse(c.running);
    }

    @Test public void streamingConversationFiltersInlineThinkingAndDcpAcrossChunks() {
        Conversation c = new Conversation(obj("file", "pi.jsonl", "backend", "pi"));
        c.event(obj("type", "agent_start"));
        c.event(obj("type", "turn_phase", "phase", "thinking"));
        c.event(obj("type", "message_start", "message", obj("role", "assistant", "content", new JSONArray())));

        String raw = "<think>私有推理</think>公开结果<dcp-system-reminder>sys</dcp-system-reminder>！";
        for (int i = 0; i < raw.length(); i += 3) {
            String chunk = raw.substring(i, Math.min(raw.length(), i + 3));
            c.event(obj("type", "message_update", "assistantMessageEvent",
                    obj("type", "text_delta", "contentIndex", 0, "delta", chunk)));
            if (!c.rows.isEmpty()) {
                assertFalse(c.rows.get(0).text.contains("私有推理"));
                assertFalse(c.rows.get(0).text.contains("<think"));
                assertFalse(c.rows.get(0).text.contains("<dcp-"));
            }
        }
        assertEquals(1, c.rows.size());
        assertEquals("公开结果！", c.rows.get(0).text);
        assertEquals("", c.turnPhase);

        // User messages strip DCP tags but keep literal <think> text intact.
        c.snapshot(obj("bundle", obj("state", obj("backend", "pi"), "messages", new JSONArray()
                .put(obj("role", "user", "content", "为什么有 <think> 标签<dcp-id>u1</dcp-id>", "timestamp", 10))
                .put(obj("role", "assistant", "content", "<reasoning>secret</reasoning>解释如下<dcp-id>a1</dcp-id>", "timestamp", 20)))));
        assertEquals(2, c.rows.size());
        assertEquals("为什么有 <think> 标签", c.rows.get(0).text);
        assertEquals("解释如下", c.rows.get(1).text);
    }

    @Test public void concurrentToolsByToolCallIdPlanUpdatesPermissionMetaAndToolLabelParity() {
        Conversation c = new Conversation(obj("file", "agy.jsonl", "backend", "antigravity-acp"));
        c.event(obj("type", "agent_start"));

        // ACP connecting / loading_session / ready phases
        c.event(obj("type", "turn_phase", "phase", "connecting"));
        assertEquals("正在连接 Antigravity…", c.phaseLabel);
        c.event(obj("type", "turn_phase", "phase", "loading_session"));
        assertEquals("正在加载会话…", c.phaseLabel);
        c.event(obj("type", "turn_phase", "phase", "ready"));
        assertEquals("", c.phaseLabel);

        // Start two concurrent tools by toolCallId; ending the first must NOT clear the second!
        c.event(obj("type", "tool_execution_start", "toolCallId", "id-1", "toolName", "view_file",
                "args", obj("TargetFile", "Conversation.java")));
        c.event(obj("type", "tool_execution_start", "toolCallId", "id-2", "toolName", "swarm",
                "title", "蜂群调度 · desktop-sync"));
        assertEquals(2, c.activeTools().size());
        assertEquals("蜂群调度 · desktop-sync", c.phaseLabel);

        // tool_execution_update updates swarm step in place by toolCallId.
        c.event(obj("type", "tool_execution_update", "toolCallId", "id-2", "toolName", "swarm",
                "title", "蜂群调度 · desktop-sync (running)"));
        assertEquals(1, c.swarmSteps.size());
        assertEquals("蜂群调度 · desktop-sync (running)", c.swarmSteps.get(0).label());

        // Ending id-2 leaves id-1 active!
        c.event(obj("type", "tool_execution_end", "toolCallId", "id-2", "toolName", "swarm", "isError", false));
        assertFalse(c.swarmSteps.get(0).running());
        assertEquals(1, c.activeTools().size());
        assertEquals("tool", c.turnPhase);
        assertEquals("正在查阅文件 · Conversation.java", c.phaseLabel);

        // Ending id-1 clears active tools and tool phase.
        c.event(obj("type", "tool_execution_end", "toolCallId", "id-1", "toolName", "view_file"));
        assertTrue(c.activeTools().isEmpty());
        assertEquals("", c.turnPhase);
        assertEquals("", c.phaseLabel);

        // acp_plan_update populates immutable planSteps.
        c.event(obj("type", "acp_plan_update", "entries", new JSONArray()
                .put(obj("content", "步骤一", "status", "completed", "priority", "high"))
                .put(obj("content", "步骤二", "status", "in_progress", "priority", "low"))));
        assertEquals(2, c.planSteps().size());
        assertEquals("步骤一", c.planSteps().get(0).content());
        assertEquals("high", c.planSteps().get(0).priority());
        assertTrue(c.planSteps().get(1).inProgress());

        // session_meta_update forwards permissionMode (both nested & flat).
        c.metaUpdate(obj("settings", obj("permissionMode", "danger-full-access")));
        assertEquals("danger-full-access", c.permission);
        c.metaUpdate(obj("permissionMode", "read-only"));
        assertEquals("read-only", c.permission);

        // Tool label & PascalCase arg extraction parity with tool-icons.js.
        assertEquals("正在查询数据库", Conversation.toolLabel("mcp__pi-desktop__database", "", "", ""));
        assertEquals("正在执行远程操作", Conversation.toolLabel("mcp_ops.ssh_exec", "", "", ""));
        assertEquals("正在查阅文件", Conversation.toolLabel("mcp__fs__read_file", "", "", ""));
        assertEquals("正在运行工作流", Conversation.toolLabel("run_workflow", "", "", ""));
        assertEquals("正在管理后台任务", Conversation.toolLabel("manage_task", "", "", ""));
        assertEquals("正在设置定时任务", Conversation.toolLabel("schedule", "", "", ""));
        assertEquals("正在生成图片", Conversation.toolLabel("generate_image", "", "", ""));
        assertEquals("正在识别图片", Conversation.toolLabel("describe_image", "", "", ""));
        assertEquals("正在访问记忆", Conversation.toolLabel("memory", "", "", ""));
        assertEquals("src/App.java", Conversation.toolTargetFromArgs(obj("TargetFile", "src/App.java"), "view_file"));
        assertEquals("/repo/src", Conversation.toolTargetFromArgs(obj("DirectoryPath", "/repo/src"), "list_dir"));
        assertEquals("gradle test", Conversation.toolTargetFromArgs(obj("CommandLine", "gradle test"), "run_command"));
        assertEquals("prod · query · users", Conversation.toolTargetFromArgs(
                obj("source", "prod", "action", "query", "table", "users"), "database"));
        assertEquals("", Conversation.toolTargetFromArgs(obj("CommandLine", "echo api_key=12345"), "run_command"));
    }

    @Test public void relaySyncTrackerHandlesResyncRequiredCatchupSeqOverflowAndGaps() {
        final int[] refreshes = {0};
        final int[] gaps = {0};
        final long[] lastGapSince = {-1};
        final java.util.List<String> delivered = new java.util.ArrayList<>();

        Relay.SyncTracker tracker = new Relay.SyncTracker("dev-1", new Relay.SyncTracker.Sink() {
            @Override public void onOnline(JSONObject readyPayload, JSONObject caps, boolean pipelined, boolean sameEpoch) {}
            @Override public void onRejected() {}
            @Override public void onDeliver(JSONObject payload) { delivered.add(payload.optString("type") + ":" + payload.optLong("seq")); }
            @Override public void onScheduleGap(long sinceSeq, boolean desktopResync) { gaps[0]++; lastGapSince[0] = sinceSeq; }
            @Override public void onRefreshNow() { refreshes[0]++; }
            @Override public void onSetCompressDeflate(boolean enabled) {}
        });

        // 1. resync_required arriving BEFORE device_ready must NOT be dropped; triggers refresh on device_ready.
        tracker.onResyncRequired();
        assertTrue(tracker.hasPendingResyncRequired());
        assertEquals(0, refreshes[0]);
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-1", "protocol", 3,
                "epoch", "e1", "seq", 10, "capabilities", obj("resync", true)));
        assertEquals(1, refreshes[0]);
        assertFalse(tracker.hasPendingResyncRequired());
        assertEquals(10L, tracker.lastSeq());

        // 2. command_result in catchup records seq so next seq (12) does NOT trigger a false gap!
        tracker.resetConnection();
        tracker.onCatchupMessage(obj("type", "command_result", "epoch", "e1", "seq", 11, "localId", "cmd-1"));
        assertEquals(11L, tracker.lastSeq());
        assertTrue(delivered.contains("command_result:11"));
        tracker.onCatchupMessage(obj("type", "events", "epoch", "e1", "seq", 12));
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-1", "protocol", 3,
                "epoch", "e1", "seq", 13, "capabilities", obj("resync", true)));
        assertEquals("Contiguous catchup command_result + events + device_ready must not trigger gap", 0, gaps[0]);
        assertEquals(1, refreshes[0]);
        assertEquals(13L, tracker.lastSeq());

        // 3. Sequence gap on device_ready (missed seq 14) triggers gap resync from lastSeq=13!
        tracker.resetConnection();
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-1", "protocol", 3,
                "epoch", "e1", "seq", 15, "capabilities", obj("resync", true)));
        assertEquals(1, gaps[0]);
        assertEquals(13L, lastGapSince[0]);
        assertEquals(15L, tracker.lastSeq());

        // 4. Dropped non-replayable catchup frame (session_snapshot) triggers full refresh on device_ready.
        tracker.resetConnection();
        tracker.onCatchupMessage(obj("type", "session_snapshot", "epoch", "e1", "seq", 16));
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-1", "protocol", 3,
                "epoch", "e1", "seq", 17, "capabilities", obj("resync", true)));
        assertEquals(2, refreshes[0]);

        // 5. pendingCatchup overflow (>64) triggers full refresh on device_ready.
        tracker.resetConnection();
        for (int i = 0; i < 66; i++) {
            tracker.onCatchupMessage(obj("type", "events", "epoch", "e1", "seq", 18 + i));
        }
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-1", "protocol", 3,
                "epoch", "e1", "seq", 84, "capabilities", obj("resync", true)));
        assertEquals(3, refreshes[0]);
    }

    @Test public void sessionCachePreservesErrorAttachmentsClientMsgIdAndActiveFile() {
        Conversation c = new Conversation(obj("file", "pi.jsonl", "backend", "pi"));
        c.snapshot(obj("forkSupported", true, "bundle", obj(
                "state", obj("backend", "pi", "fullAccess", true),
                "messages", new JSONArray()
                        .put(obj("role", "user",
                                "content", "看文件\n\n我附加了以下文件（可用工具直接读取）：\n- \"/tmp/remote-attachments/12345678-1234-1234-1234-123456789abc/1-report.pdf\"",
                                "timestamp", 10, "clientMsgId", "cid-attach",
                                "__historyEntryId", "entry-7",
                                "remoteSelector", obj("entryId", "entry-7", "rawText", "原始文本")))
                        .put(obj("role", "assistant", "content", "", "errorMessage", "上游限流", "timestamp", 20)))));

        assertEquals(2, c.rows.size());
        assertEquals(List.of("report.pdf"), c.rows.get(0).attachments);
        assertEquals("cid-attach", c.rows.get(0).clientMsgId);
        assertEquals("entry-7", c.rows.get(0).entryId);
        assertEquals("原始文本", c.rows.get(0).rawText);
        assertTrue(c.rows.get(1).error);
        assertEquals("上游限流", c.rows.get(1).text);

        // Round-trip through SessionCache.compactSnapshot preserves error, attachments, clientMsgId, entryId, fullAccess!
        JSONObject cached = SessionCache.compactSnapshot(c);
        Conversation restored = new Conversation(obj("file", "pi.jsonl"));
        restored.snapshot(cached);
        assertEquals(2, restored.rows.size());
        assertEquals(List.of("report.pdf"), restored.rows.get(0).attachments);
        assertEquals("cid-attach", restored.rows.get(0).clientMsgId);
        assertEquals("entry-7", restored.rows.get(0).entryId);
        assertTrue(restored.rows.get(1).error);
        assertEquals("上游限流", restored.rows.get(1).text);
        assertTrue(restored.fullAccess);
        assertTrue(restored.forkSupported);

        // Relay.editMessageCommand builds exact desktop edit_message payload.
        JSONObject editCmd = Relay.editMessageCommand("pi.jsonl", c.rows.get(0).entryId, c.rows.get(0).rawText, "修改后的问题");
        assertEquals("edit_message", editCmd.optString("type"));
        assertEquals("pi.jsonl", editCmd.optString("file"));
        assertEquals("entry-7", editCmd.optString("entryId"));
        assertEquals("原始文本", editCmd.optString("rawText"));
        assertEquals("修改后的问题", editCmd.optString("message"));

        // applyIndexDelta preserves activeFile from delta or base, and drops removed activeFile.
        JSONObject baseIdx = obj("revision", 1, "activeFile", "a.jsonl",
                "projects", new JSONArray(),
                "sessions", new JSONArray().put(obj("file", "a.jsonl")).put(obj("file", "b.jsonl")));
        JSONObject kept = SessionCache.applyIndexDelta(baseIdx, obj("revision", 2, "upserts", new JSONArray()));
        assertEquals("a.jsonl", kept.optString("activeFile"));
        JSONObject updated = SessionCache.applyIndexDelta(kept, obj("revision", 3, "activeFile", "b.jsonl"));
        assertEquals("b.jsonl", updated.optString("activeFile"));
        JSONObject removedActive = SessionCache.applyIndexDelta(updated, obj("revision", 4, "removed", new JSONArray().put("b.jsonl")));
        assertEquals("", removedActive.optString("activeFile"));
    }

    @Test public void happyEyeballsPlansLanAndCellularAndPipelinedHelloDevice() throws Exception {
        String lan1 = "ws://192.168.1.42:8787/pi-desktop/remote-ws";
        String lan2 = "ws://10.0.0.8:8787/pi-desktop/remote-ws";
        String pub = "wss://sub.superlower.bond/pi-desktop/remote-ws";
        List<String> relays = List.of(lan1, lan2, pub);

        assertTrue(Wire.Host.isLanRelayUrl(lan1));
        assertTrue(Wire.Host.isLanRelayUrl("ws://127.0.0.1:8787/ws"));
        assertFalse(Wire.Host.isLanRelayUrl(pub));
        assertFalse(Wire.Host.isLanRelayUrl("ws://example.invalid/ws"));

        // Wi-Fi/LAN allowed: primary is LAN, stagger fallback is public wss://.
        List<String> wifiPlan = Relay.planEndpoints(relays, true, "");
        assertEquals(List.of(lan1, lan2, pub), wifiPlan);
        assertEquals(pub, Relay.staggerPublicFallback(wifiPlan));

        // Remembered public winner moves first and does not stagger another public fallback.
        List<String> rememberedPub = Relay.planEndpoints(relays, true, pub);
        assertEquals(pub, rememberedPub.get(0));
        assertNull(Relay.staggerPublicFallback(rememberedPub));

        // Cellular-only: skips private LAN ws:// candidates immediately (zero 8s blackhole).
        List<String> cellPlan = Relay.planEndpoints(relays, false, lan1);
        assertEquals(List.of(pub), cellPlan);
        assertNull(Relay.staggerPublicFallback(cellPlan));

        // LAN-only pairing on cellular still falls back to the only configured endpoints.
        List<String> lanOnlyPlan = Relay.planEndpoints(List.of(lan1), false, "");
        assertEquals(List.of(lan1), lanOnlyPlan);

        // Pipelined hello_device merges startup hints cleanly.
        JSONObject hints = obj("wantIndex", true, "indexRevision", 7, "lastEpoch", "ep-1",
                "subscribeFile", "chat-1.jsonl", "lastSeq", 42L);
        JSONObject hello = Relay.buildHelloDevice(hints, "Pixel 9", "15");
        assertEquals("hello_device", hello.getString("type"));
        assertEquals(3, hello.getInt("protocol"));
        assertEquals(7, hello.getInt("indexRevision"));
        assertEquals("ep-1", hello.getString("lastEpoch"));
        assertEquals("chat-1.jsonl", hello.getString("subscribeFile"));
        assertEquals(42L, hello.getLong("lastSeq"));
        assertEquals("deflate", hello.getJSONObject("capabilities").getString("compress"));
        assertEquals("Android 15", hello.getString("platform"));
    }

    @Test public void relaySeqIgnoresEphemeralAndOmittedSeqAndHandlesChunkedCatchup() {
        assertEquals(10L, Relay.nextRelaySeq(10L, obj("type", "data", "ephemeral", true, "relaySeq", 99)));
        assertEquals(10L, Relay.nextRelaySeq(10L, obj("type", "data")));
        assertEquals(10L, Relay.nextRelaySeq(10L, obj("type", "data", "relaySeq", 0)));
        assertEquals(10L, Relay.nextRelaySeq(10L, obj("type", "data", "relaySeq", 5)));
        assertEquals(11L, Relay.nextRelaySeq(10L, obj("type", "data", "relaySeq", 11)));

        // Multiple chunked catchup frames before device_ready deliver in order with zero gaps.
        final int[] gaps = {0};
        final int[] refreshes = {0};
        final java.util.List<Long> delivered = new java.util.ArrayList<>();
        Relay.SyncTracker tracker = new Relay.SyncTracker("dev-chunk", new Relay.SyncTracker.Sink() {
            @Override public void onOnline(JSONObject readyPayload, JSONObject caps, boolean pipelined, boolean sameEpoch) {}
            @Override public void onRejected() {}
            @Override public void onDeliver(JSONObject payload) { delivered.add(payload.optLong("seq")); }
            @Override public void onScheduleGap(long sinceSeq, boolean desktopResync) { gaps[0]++; }
            @Override public void onRefreshNow() { refreshes[0]++; }
            @Override public void onSetCompressDeflate(boolean enabled) {}
        });
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-chunk", "protocol", 3,
                "epoch", "e2", "seq", 1, "capabilities", obj("resync", true)));
        tracker.resetConnection();
        // Chunk 1 (seq 2..31) + Chunk 2 (seq 32..61) -> 60 items across 2 catchup chunks.
        for (long s = 2; s <= 61; s++) {
            tracker.onCatchupMessage(obj("type", "events", "epoch", "e2", "seq", s));
        }
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-chunk", "protocol", 3,
                "epoch", "e2", "seq", 62, "capabilities", obj("resync", true)));
        assertEquals(0, gaps[0]);
        assertEquals(0, refreshes[0]);
        assertEquals(60, delivered.size());
        assertEquals(Long.valueOf(2L), delivered.get(0));
        assertEquals(Long.valueOf(61L), delivered.get(59));
    }

    @Test public void wirePooledDeflateAndInflateHandlesRepeatedFramesEdgeSizesAndCorruption() throws Exception {
        Wire sender = makeWire();
        Wire receiver = makeWire();
        sender.setCompressDeflate(true);

        // Repeated v2 encrypt/decrypt exercises ThreadLocal Deflater/Inflater reset across varying sizes.
        for (int i = 0; i < 40; i++) {
            String body = ("line-" + i + ": compressible payload content for deflate level 1 pool test\n").repeat(20 + i);
            JSONObject env = sender.encrypt(obj("type", "session_snapshot", "iter", i, "text", body));
            assertEquals(2, env.getInt("v"));
            assertEquals(1, env.getInt("z"));
            JSONObject dec = receiver.decrypt(env);
            assertNotNull(dec);
            assertEquals(i, dec.getInt("iter"));
            assertEquals(body, dec.getString("text"));
        }

        // Empty and tiny raw deflate/inflate round-trip via pooled Deflater/Inflater.
        byte[] empty = new byte[0];
        assertArrayEquals(empty, Wire.inflateRaw(Wire.deflateRaw(empty)));
        byte[] small = Wire.utf8("a");
        assertArrayEquals(small, Wire.inflateRaw(Wire.deflateRaw(small)));

        // Truncated/corrupted compressed bytes throw GeneralSecurityException and leave pooled Inflater usable!
        byte[] good = Wire.deflateRaw(Wire.utf8("valid payload after error ".repeat(80)));
        byte[] truncated = Arrays.copyOf(good, Math.max(1, good.length / 2));
        assertThrows(GeneralSecurityException.class, () -> Wire.inflateRaw(truncated));
        assertEquals("valid payload after error ".repeat(80), Wire.string(Wire.inflateRaw(good)));
    }

    @Test public void commandUpdatesAndStopActivitiesUseDirtyTrackingWithoutBumpingHistoryVersion() {
        Conversation c = new Conversation(obj("file", "a"));
        c.snapshot(obj("bundle", obj("state", obj("backend", "pi"), "messages", new JSONArray())));
        int baseVer = c.historyVersion;
        c.event(obj("type", "tool_execution_start", "command",
                obj("label", "编译", "ref", "job-1", "running", true, "revision", 0)));
        c.event(obj("type", "message_end", "message", obj("role", "assistant", "content", "继续输出")));
        // Updating non-tail command row records dirtyCommandRows without forcing historyVersion++ full DiffUtil.
        c.event(obj("type", "tool_execution_update", "command",
                obj("label", "编译", "ref", "job-1", "running", true, "revision", 1)));
        assertEquals(baseVer, c.historyVersion);
        assertTrue(c.dirtyCommandRows.contains(0));

        c.dirtyCommandRows.clear();
        c.event(obj("type", "agent_settled", "aborted", true));
        assertEquals(baseVer, c.historyVersion);
        assertTrue(c.dirtyCommandRows.contains(0));
        assertTrue(c.rows.get(0).commands.steps().get(0).stopped());
    }

    @Test public void resumePolicyAndUrlAwareProbeTimeouts() {
        assertEquals(Relay.PROBE_LAN_MS, Relay.probeTimeoutMs("ws://192.168.1.10:8787/pi-desktop/remote-ws"));
        assertEquals(Relay.PROBE_LAN_MS, Relay.probeTimeoutMs("ws://127.0.0.1:8787/ws"));
        assertEquals(Relay.PROBE_WAN_MS, Relay.probeTimeoutMs("wss://sub.superlower.bond/pi-desktop/remote-ws"));
        assertEquals(Relay.PROBE_WAN_MS, Relay.probeTimeoutMs(""));

        // Offline network -> OFFLINE
        assertEquals(Relay.ResumeAction.OFFLINE,
                Relay.decideResume(false, false, true, false, 1000, 1000));
        // Network switched while backgrounded -> immediate RECONNECT_SWITCHED (0ms probe stall)
        assertEquals(Relay.ResumeAction.RECONNECT_SWITCHED,
                Relay.decideResume(true, true, true, false, 1000, 1000));
        // Online + same network + brief background (<5s) + recent inbound (<10s) -> KEEP_ALIVE (skip probe)
        assertEquals(Relay.ResumeAction.KEEP_ALIVE,
                Relay.decideResume(true, false, true, false, 2000, 4000));
        // Online + same network + longer background (>=5s) -> PROBE
        assertEquals(Relay.ResumeAction.PROBE,
                Relay.decideResume(true, false, true, false, 5000, 4000));
        // Online + same network + stale inbound (>=10s) -> PROBE
        assertEquals(Relay.ResumeAction.PROBE,
                Relay.decideResume(true, false, true, false, 1500, 10_000));
        // Not online + already connecting on same network -> WAIT_IN_FLIGHT (do not cancel handshake)
        assertEquals(Relay.ResumeAction.WAIT_IN_FLIGHT,
                Relay.decideResume(true, false, false, true, 12_000, 15_000));
        // Not online + not connecting -> RESTART
        assertEquals(Relay.ResumeAction.RESTART,
                Relay.decideResume(true, false, false, false, 60_000, 60_000));
    }

    @Test public void syncTrackerAvoidsRedundantResyncCancelsClosedGapsAndHandlesEphemeralFrames() {
        final int[] refreshes = {0};
        final int[] gaps = {0};
        final int[] gapCancels = {0};
        final List<String> delivered = new java.util.ArrayList<>();

        Relay.SyncTracker tracker = new Relay.SyncTracker("dev-fast", new Relay.SyncTracker.Sink() {
            @Override public void onOnline(JSONObject readyPayload, JSONObject caps, boolean pipelined, boolean sameEpoch) {}
            @Override public void onRejected() {}
            @Override public void onDeliver(JSONObject payload) { delivered.add(payload.optString("type")); }
            @Override public void onScheduleGap(long sinceSeq, boolean desktopResync) { gaps[0]++; }
            @Override public void onCancelGap() { gapCancels[0]++; }
            @Override public void onRefreshNow() { refreshes[0]++; }
            @Override public void onSetCompressDeflate(boolean enabled) {}
        });

        // 1. Ephemeral device_ready (no seq, with headSeq=10) sets baseline without triggering gap/refresh.
        tracker.setHelloPipelined(true);
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-fast", "protocol", 3,
                "epoch", "e1", "headSeq", 10, "capabilities", obj("resync", true, "compress", "deflate")));
        assertEquals(10L, tracker.lastSeq());
        assertEquals(0, gaps[0]);
        assertEquals(0, refreshes[0]);

        // Ephemeral screen_state without seq is delivered cleanly and never triggers gaps.
        tracker.onPayload(obj("type", "screen_state", "screen", obj("supported", true, "enabled", true)));
        assertTrue(delivered.contains("screen_state"));
        assertEquals(0, gaps[0]);

        // 2. Out-of-order seq 13 schedules a gap; receiving missing 11 and 12 cancels the pending gap timer!
        tracker.onPayload(obj("type", "events", "epoch", "e1", "seq", 13));
        assertEquals(1, gaps[0]);
        assertTrue(tracker.hasOpenGap());
        assertEquals(0, gapCancels[0]);
        tracker.onPayload(obj("type", "events", "epoch", "e1", "seq", 11));
        assertTrue(tracker.hasOpenGap());
        assertEquals(0, gapCancels[0]);
        tracker.onPayload(obj("type", "events", "epoch", "e1", "seq", 12));
        assertFalse(tracker.hasOpenGap());
        assertEquals(1, gapCancels[0]);

        // 3. screen_state / session_index / session_index_delta / session_index_unchanged in catchup do NOT set pendingResyncRequired.
        tracker.resetConnection();
        tracker.onCatchupMessage(obj("type", "screen_state", "screen", obj("supported", true)));
        tracker.onCatchupMessage(obj("type", "session_index", "index", obj("sessions", new JSONArray())));
        tracker.onCatchupMessage(obj("type", "session_index_unchanged", "revision", 5));
        tracker.onCatchupMessage(obj("type", "session_index_delta", "epoch", "e1", "seq", 14));
        assertFalse("Routine catchup frames must not force full resync", tracker.hasPendingResyncRequired());

        // 4. Even when resync_required arrives before device_ready, pipelined v3 hello_device suppresses duplicate refresh().
        tracker.onResyncRequired();
        assertTrue(tracker.hasPendingResyncRequired());
        tracker.setHelloPipelined(true);
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-fast", "protocol", 3,
                "epoch", "e1", "capabilities", obj("resync", true)));
        assertFalse(tracker.hasPendingResyncRequired());
        assertEquals("Pipelined v3 hello_device must suppress duplicate refresh()", 0, refreshes[0]);

        // 5. Same-epoch device_ready with syncHead=true + headSeq advances lastSeq so next event causes zero false gap.
        tracker.resetConnection();
        tracker.setHelloPipelined(true);
        tracker.onPayload(obj("type", "device_ready", "deviceId", "dev-fast", "protocol", 3,
                "epoch", "e1", "syncHead", true, "headSeq", 20, "capabilities", obj("resync", true)));
        assertEquals(20L, tracker.lastSeq());
        tracker.onPayload(obj("type", "events", "epoch", "e1", "seq", 21));
        assertEquals(1, gaps[0]); // unchanged from step 2

        // 6. Ephemeral session_snapshot with headSeq advances lastSeq and cancels covered open gap (and ignores stale epoch).
        tracker.onPayload(obj("type", "events", "epoch", "e1", "seq", 25)); // missing 22..24 -> gaps[0] == 2
        assertEquals(2, gaps[0]);
        assertTrue(tracker.hasOpenGap());
        tracker.onPayload(obj("type", "session_snapshot", "epoch", "other-epoch", "headSeq", 99));
        assertEquals(25L, tracker.lastSeq());
        assertTrue(tracker.hasOpenGap());
        tracker.onPayload(obj("type", "session_snapshot", "epoch", "e1", "headSeq", 25));
        assertFalse(tracker.hasOpenGap());
        assertEquals(2, gapCancels[0]);
        tracker.onPayload(obj("type", "session_snapshot", "ephemeral", true, "epoch", "e1", "headSeq", 30));
        assertEquals(30L, tracker.lastSeq());
        tracker.onPayload(obj("type", "events", "epoch", "e1", "seq", 31));
        assertEquals(2, gaps[0]);
    }

    @Test public void identicalReconnectSnapshotDoesNotBumpHistoryVersionAndComposerOverrideWorks() throws Exception {
        JSONObject snap = obj("file", "chat.jsonl", "bundle", obj(
                "state", obj("backend", "antigravity-acp", "isStreaming", false),
                "messages", new JSONArray()
                        .put(obj("role", "user", "content", "你好", "timestamp", 100, "clientMsgId", "c1",
                                "remoteSelector", obj("entryId", "e1", "rawText", "原始你好")))
                        .put(obj("role", "assistant", "content", "你好！有什么需要帮忙？", "timestamp", 200))));
        Conversation c = new Conversation(obj("file", "chat.jsonl", "backend", "antigravity-acp"));
        c.snapshot(snap);
        int ver1 = c.historyVersion;
        Conversation.Row firstRowRef = c.rows.get(0);
        Conversation.Row secondRowRef = c.rows.get(1);

        // Identical snapshot on reconnect keeps historyVersion and Row object identity intact (0ms DiffUtil).
        c.snapshot(snap);
        assertEquals(ver1, c.historyVersion);
        assertSame(firstRowRef, c.rows.get(0));
        assertSame(secondRowRef, c.rows.get(1));

        // Pending dirtyCommandRows must force historyVersion++ even if rebuilt rows match prevRows.
        c.dirtyCommandRows.add(0);
        c.snapshot(snap);
        assertEquals(ver1 + 1, c.historyVersion);
        assertTrue(c.dirtyCommandRows.isEmpty());

        // Changing remoteSelector.rawText must NOT be swallowed by Row.sameContent().
        JSONObject rawTextSnap = obj("file", "chat.jsonl", "bundle", obj(
                "state", obj("backend", "antigravity-acp", "isStreaming", false),
                "messages", new JSONArray()
                        .put(obj("role", "user", "content", "你好", "timestamp", 100, "clientMsgId", "c1",
                                "remoteSelector", obj("entryId", "e1", "rawText", "更新后的原始文本")))
                        .put(obj("role", "assistant", "content", "你好！有什么需要帮忙？", "timestamp", 200))));
        c.snapshot(rawTextSnap);
        assertEquals(ver1 + 2, c.historyVersion);
        assertEquals("更新后的原始文本", c.rows.get(0).rawText);

        // Snapshot with a new message bumps historyVersion normally.
        JSONObject updatedSnap = obj("file", "chat.jsonl", "bundle", obj(
                "state", obj("backend", "antigravity-acp", "isStreaming", false),
                "messages", new JSONArray()
                        .put(obj("role", "user", "content", "你好", "timestamp", 100, "clientMsgId", "c1",
                                "remoteSelector", obj("entryId", "e1", "rawText", "更新后的原始文本")))
                        .put(obj("role", "assistant", "content", "你好！有什么需要帮忙？", "timestamp", 200))
                        .put(obj("role", "user", "content", "继续", "timestamp", 300))));
        c.snapshot(updatedSnap);
        assertEquals(ver1 + 3, c.historyVersion);
        assertEquals(3, c.rows.size());

        // Same-epoch reconnect hints can override composer=false.
        JSONObject hello = Relay.buildHelloDevice(obj("wantIndex", true, "composer", false, "lastSeq", 0L), "Pixel", "15");
        assertFalse(hello.getBoolean("composer"));
        assertEquals(0L, hello.getLong("lastSeq"));
    }
}
