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
}
