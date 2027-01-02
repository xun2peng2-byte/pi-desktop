package cn.pidesktop.remote;

import org.json.JSONArray;
import org.json.JSONObject;
import org.junit.Test;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.List;

import static cn.pidesktop.remote.Wire.obj;
import static org.junit.Assert.*;

/**
 * Reproducible JVM latency micro-benchmark for Android hot paths:
 * - Wire v1/v2 encrypt & decrypt (including raw deflate)
 * - ThinkingFilter.StreamFilter + MarkdownBlocks.Incremental + MarkdownBlocks.highlight on a 200-step growing stream (~20KB)
 * - Conversation.snapshot (200 msgs) & Conversation.event (500-event burst)
 */
public class LatencyBenchmarkTest {
    private static final int RUNS = 3;

    private static Wire makeWire(boolean compress) throws Exception {
        byte[] secret = new byte[32];
        Arrays.fill(secret, (byte) 7);
        String p = obj("sessionId", "abcdefghijklmnOP1234_567", "hostName", "BenchHost",
                "relayUrl", "wss://example.invalid/ws", "secret", Wire.encode(secret)).toString();
        Wire wire = new Wire(Wire.Host.fromLink("https://example.invalid/remote/#pair=" + Wire.encode(Wire.utf8(p))));
        wire.setCompressDeflate(compress);
        return wire;
    }

    private static double round3(double v) {
        return Math.round(v * 1000.0) / 1000.0;
    }

    private static double pct(double[] sorted, double p) {
        if (sorted.length == 0) return 0;
        int idx = Math.min(sorted.length - 1, Math.max(0, (int) Math.ceil((p / 100.0) * sorted.length) - 1));
        return sorted[idx];
    }

    private static JSONObject statsFromNanos(long[] nanos, double scaleDivisor) throws Exception {
        double[] vals = new double[nanos.length];
        double sum = 0;
        for (int i = 0; i < nanos.length; i++) {
            vals[i] = nanos[i] / scaleDivisor;
            sum += vals[i];
        }
        Arrays.sort(vals);
        return obj(
                "count", vals.length,
                "p50", round3(pct(vals, 50)),
                "p95", round3(pct(vals, 95)),
                "p99", round3(pct(vals, 99)),
                "max", round3(vals[vals.length - 1]),
                "mean", round3(sum / vals.length)
        );
    }

    private static double median(double[] vals) {
        double[] copy = Arrays.copyOf(vals, vals.length);
        Arrays.sort(copy);
        int mid = copy.length / 2;
        return copy.length % 2 == 1 ? copy[mid] : round3((copy[mid - 1] + copy[mid]) / 2.0);
    }

    private static JSONObject medianObjects(List<JSONObject> runs) throws Exception {
        JSONObject first = runs.get(0);
        JSONObject out = new JSONObject();
        for (java.util.Iterator<String> it = first.keys(); it.hasNext(); ) {
            String key = it.next();
            Object val = first.get(key);
            if (val instanceof Number) {
                double[] arr = new double[runs.size()];
                for (int i = 0; i < runs.size(); i++) arr[i] = runs.get(i).getDouble(key);
                out.put(key, round3(median(arr)));
            } else if (val instanceof JSONObject) {
                List<JSONObject> sub = new ArrayList<>(runs.size());
                for (JSONObject r : runs) sub.add(r.getJSONObject(key));
                out.put(key, medianObjects(sub));
            } else {
                out.put(key, val);
            }
        }
        return out;
    }

    private static final String[] VOCAB = {
            "stream", "latency", "socket", "relay", "decrypt", "deflate", "snapshot", "session",
            "channel", "bundle", "preview", "cursor", "offset", "buffer", "frame", "window",
            "throttle", "batch", "coalesce", "incremental", "markdown", "highlight", "token", "delta",
            "transport", "failover", "handshake", "revision", "epoch", "outbox", "backpressure", "pipeline",
            "adapter", "runtime", "storage", "metadata", "header", "index", "cache", "worker",
            "android", "desktop", "client", "server", "memory", "payload", "cipher", "nonce",
            "优化", "延迟", "吞吐", "压缩", "增量", "缓存", "会话", "快照", "加密", "解码", "渲染", "管线"
    };

    private static String realisticText(long seed, int targetChars) {
        long s = seed ^ 0x9E3779B97F4A7C15L;
        StringBuilder sb = new StringBuilder(targetChars + 64);
        int line = 1;
        while (sb.length() < targetChars) {
            s = s * 6364136223846793005L + 1442695040888963407L;
            int a = (int) ((s >>> 32) & 0x7fffffff) % VOCAB.length;
            s = s * 6364136223846793005L + 1442695040888963407L;
            int b = (int) ((s >>> 32) & 0x7fffffff) % VOCAB.length;
            s = s * 6364136223846793005L + 1442695040888963407L;
            int c = (int) ((s >>> 32) & 0x7fffffff) % VOCAB.length;
            int num = (int) ((s >>> 16) & 0x1fff);
            if (line % 4 == 0) {
                sb.append("    int ").append(VOCAB[a]).append('_').append(num)
                  .append(" = ").append(VOCAB[b]).append(".apply(").append(VOCAB[c]).append(", ").append(num).append(");\n");
            } else {
                sb.append("Step ").append(line).append(" [").append(Integer.toHexString(num)).append("]: ")
                  .append(VOCAB[a]).append(" -> ").append(VOCAB[b]).append(" (").append(VOCAB[c]).append(" #").append(num).append("). ");
            }
            line++;
        }
        return sb.substring(0, Math.min(targetChars, sb.length()));
    }

    private static JSONObject buildSnapshotPayload(int messageCount) throws Exception {
        JSONArray messages = new JSONArray();
        for (int i = 0; i < messageCount; i++) {
            boolean user = (i % 2 == 0);
            if (user) {
                messages.put(obj(
                        "role", "user",
                        "timestamp", 1764583200000L + i * 1000L,
                        "content", "Prompt #" + i + ": " + realisticText(1000L + i * 17L, 180)
                ));
            } else {
                String text = "<think>" + realisticText(2000L + i * 17L, 160) + "</think>"
                        + realisticText(3000L + i * 17L, 420) + "\n\n"
                        + "```java\n" + realisticText(4000L + i * 17L, 280) + "\n```\n\n"
                        + realisticText(5000L + i * 17L, 180);
                messages.put(obj(
                        "role", "assistant",
                        "timestamp", 1764583200000L + i * 1000L,
                        "content", new JSONArray().put(obj("type", "text", "text", text))
                ));
            }
        }
        return obj(
                "type", "session_snapshot",
                "file", "acp-bench.jsonl",
                "bundle", obj(
                        "cwd", "D:/bench-projects/proj-0",
                        "state", obj("sessionFile", "acp-bench.jsonl", "backend", "antigravity-acp", "isStreaming", false),
                        "messages", messages
                )
        );
    }

    private static List<String> build200StepStreamChunks() {
        List<String> chunks = new ArrayList<>(200);
        // Steps 0..19: inline <think> reasoning block (~1.8KB)
        chunks.add("<think>分析远端同步管线：");
        for (int i = 1; i < 19; i++) {
            chunks.add("检查第 " + i + " 阶段缓冲与加密开销，验证增量解析边界条件；");
        }
        chunks.add("推理结束。</think>");
        // Steps 20..59: prose + GFM table (~4KB)
        for (int i = 0; i < 20; i++) {
            chunks.add("核心发现 #" + i + "：端到端延迟由桌面批量窗口、中继转发拷贝以及移动端主线程渲染共同构成，需要逐层拆解优化。\n");
        }
        chunks.add("\n| Stage | Current | Target | Notes |\n| --- | --- | --- | --- |\n");
        for (int i = 0; i < 19; i++) {
            chunks.add("| stage-" + i + " | " + (20 + i) + "ms | " + (4 + i % 5) + "ms | incremental fast path |\n");
        }
        // Steps 60..199: large growing fenced Java code block (~14KB, exposing O(N^2) filter/split/highlight)
        chunks.add("\n```java\npublic final class StreamLatencyOptimizer {\n");
        for (int i = 0; i < 138; i++) {
            chunks.add("    public static int processFrame_" + i + "(String payload, int seq) { // step " + i
                    + "\n        return payload.length() > seq ? payload.hashCode() + " + (i * 13) + " : 0;\n    }\n");
        }
        chunks.add("}\n```\n完成总结。");
        assertEquals(200, chunks.size());
        return chunks;
    }

    private static JSONObject benchWireV1Once() throws Exception {
        Wire sender = makeWire(false);
        Wire receiver = makeWire(false);
        final int count = 500;
        JSONObject payload = obj(
                "type", "events",
                "file", "acp-bench.jsonl",
                "events", new JSONArray().put(obj(
                        "type", "message_update",
                        "assistantMessageEvent", obj("type", "text_delta", "contentIndex", 0,
                                "delta", "incremental stream token chunk payload text for benchmark v1 frame")
                ))
        );
        int plainBytes = payload.toString().getBytes(StandardCharsets.UTF_8).length;
        long[] encNs = new long[count];
        long[] decNs = new long[count];
        int wireBytes = 0;
        for (int i = 0; i < count; i++) {
            long t0 = System.nanoTime();
            JSONObject env = sender.encrypt(payload);
            encNs[i] = System.nanoTime() - t0;
            if (i == 0) wireBytes = env.toString().getBytes(StandardCharsets.UTF_8).length;
            long t1 = System.nanoTime();
            JSONObject dec = receiver.decrypt(env);
            decNs[i] = System.nanoTime() - t1;
            assertNotNull(dec);
            assertEquals("events", dec.getString("type"));
        }
        return obj(
                "plainBytes", plainBytes,
                "wireBytes", wireBytes,
                "encryptUs", statsFromNanos(encNs, 1_000.0),
                "decryptUs", statsFromNanos(decNs, 1_000.0)
        );
    }

    private static JSONObject benchWireV2Once() throws Exception {
        Wire sender = makeWire(true);
        Wire receiver = makeWire(true);
        final int count = 50;
        JSONObject payload = buildSnapshotPayload(140); // ~100KB UTF-8 JSON
        int plainBytes = payload.toString().getBytes(StandardCharsets.UTF_8).length;
        long[] encNs = new long[count];
        long[] decNs = new long[count];
        int wireBytes = 0;
        for (int i = 0; i < count; i++) {
            long t0 = System.nanoTime();
            JSONObject env = sender.encrypt(payload);
            encNs[i] = System.nanoTime() - t0;
            if (i == 0) {
                assertEquals(2, env.getInt("v"));
                wireBytes = env.toString().getBytes(StandardCharsets.UTF_8).length;
            }
            long t1 = System.nanoTime();
            JSONObject dec = receiver.decrypt(env);
            decNs[i] = System.nanoTime() - t1;
            assertNotNull(dec);
            assertEquals("session_snapshot", dec.getString("type"));
        }
        return obj(
                "plainBytes", plainBytes,
                "wireBytes", wireBytes,
                "ratio", round3((double) wireBytes / plainBytes),
                "encryptMs", statsFromNanos(encNs, 1_000_000.0),
                "decryptMs", statsFromNanos(decNs, 1_000_000.0)
        );
    }

    private static JSONObject benchStreamPipelineOnce(List<String> chunks) throws Exception {
        final int n = chunks.size();
        ThinkingFilter.StreamFilter filter = new ThinkingFilter.StreamFilter();
        MarkdownBlocks.Incremental inc = new MarkdownBlocks.Incremental();
        StringBuilder raw = new StringBuilder();

        long[] filterNs = new long[n];
        long[] splitNs = new long[n];
        long[] highlightNs = new long[n];
        long[] combinedNs = new long[n];
        int codeSteps = 0;
        String finalClean = "";
        int finalBlocks = 0;

        for (int i = 0; i < n; i++) {
            raw.append(chunks.get(i));
            String acc = raw.toString();

            long t0 = System.nanoTime();
            String clean = filter.process(acc);
            long t1 = System.nanoTime();
            List<MarkdownBlocks.Block> blocks = inc.update(clean);
            long t2 = System.nanoTime();
            long hNs = 0;
            for (int b = blocks.size() - 1; b >= 0; b--) {
                MarkdownBlocks.Block blk = blocks.get(b);
                if (blk.code()) {
                    long th0 = System.nanoTime();
                    List<MarkdownBlocks.SyntaxToken> toks = MarkdownBlocks.highlight(blk.language(), blk.text());
                    hNs = System.nanoTime() - th0;
                    assertNotNull(toks);
                    codeSteps++;
                    break;
                }
            }
            long t3 = System.nanoTime();

            filterNs[i] = t1 - t0;
            splitNs[i] = t2 - t1;
            highlightNs[i] = hNs;
            combinedNs[i] = t3 - t0;
            finalClean = clean;
            finalBlocks = blocks.size();
        }

        assertFalse("thinking block must be stripped", finalClean.contains("推理结束"));
        assertTrue("code block and prose must be split", finalBlocks >= 3);

        // Also compute late-50-step (steps 150..199) mean in us to make O(N^2) vs O(delta) unmistakable.
        double lateFilterUs = 0, lateSplitUs = 0, lateHighlightUs = 0, lateCombinedUs = 0;
        double totalFilterMs = 0, totalSplitMs = 0, totalHighlightMs = 0, totalCombinedMs = 0;
        for (int i = 0; i < n; i++) {
            totalFilterMs += filterNs[i] / 1_000_000.0;
            totalSplitMs += splitNs[i] / 1_000_000.0;
            totalHighlightMs += highlightNs[i] / 1_000_000.0;
            totalCombinedMs += combinedNs[i] / 1_000_000.0;
            if (i >= n - 50) {
                lateFilterUs += filterNs[i] / 1_000.0;
                lateSplitUs += splitNs[i] / 1_000.0;
                lateHighlightUs += highlightNs[i] / 1_000.0;
                lateCombinedUs += combinedNs[i] / 1_000.0;
            }
        }

        return obj(
                "steps", n,
                "finalRawChars", raw.length(),
                "finalCleanChars", finalClean.length(),
                "codeSteps", codeSteps,
                "thinkingFilterUs", statsFromNanos(filterNs, 1_000.0),
                "thinkingFilterTotalMs", round3(totalFilterMs),
                "thinkingFilterLate50MeanUs", round3(lateFilterUs / 50.0),
                "markdownIncrementalUs", statsFromNanos(splitNs, 1_000.0),
                "markdownIncrementalTotalMs", round3(totalSplitMs),
                "markdownIncrementalLate50MeanUs", round3(lateSplitUs / 50.0),
                "markdownHighlightUs", statsFromNanos(highlightNs, 1_000.0),
                "markdownHighlightTotalMs", round3(totalHighlightMs),
                "markdownHighlightLate50MeanUs", round3(lateHighlightUs / 50.0),
                "combinedStepUs", statsFromNanos(combinedNs, 1_000.0),
                "combinedTotalMs", round3(totalCombinedMs),
                "combinedLate50MeanUs", round3(lateCombinedUs / 50.0)
        );
    }

    private static JSONObject benchConversationSnapshotOnce() throws Exception {
        JSONObject snap = buildSnapshotPayload(200);
        final int iters = 30;
        long[] ns = new long[iters];
        int rowCount = 0;
        for (int i = 0; i < iters; i++) {
            Conversation c = new Conversation(obj("file", "acp-bench.jsonl", "backend", "antigravity-acp"));
            long t0 = System.nanoTime();
            c.snapshot(snap);
            ns[i] = System.nanoTime() - t0;
            rowCount = c.rows.size();
        }
        assertEquals(200, rowCount);
        return obj(
                "messages", 200,
                "rows", rowCount,
                "snapshotMs", statsFromNanos(ns, 1_000_000.0)
        );
    }

    private static JSONObject benchConversationEventBurstOnce() throws Exception {
        final int bursts = 10;
        final int deltaCount = 480;
        long[] burstMsNs = new long[bursts];
        long[] perEventNs = new long[deltaCount];
        StringBuilder expected = new StringBuilder();
        for (int i = 0; i < deltaCount; i++) expected.append("token_").append(i).append(' ');

        for (int b = 0; b < bursts; b++) {
            Conversation c = new Conversation(obj("file", "acp-bench.jsonl", "backend", "antigravity-acp"));
            long tb0 = System.nanoTime();
            c.event(obj("type", "agent_start"));
            c.event(obj("type", "message_start", "message", obj("role", "assistant", "content", new JSONArray())));
            for (int i = 0; i < deltaCount; i++) {
                if (i % 32 == 0) {
                    c.event(obj("type", "turn_phase", "phase", "tool", "toolName", "view_file", "target", "Chat.java"));
                }
                JSONObject ev = obj("type", "message_update",
                        "assistantMessageEvent", obj("type", "text_delta", "contentIndex", 0, "delta", "token_" + i + " "));
                long te0 = System.nanoTime();
                c.event(ev);
                long dt = System.nanoTime() - te0;
                if (b == bursts - 1) perEventNs[i] = dt;
            }
            c.event(obj("type", "message_end", "deltaComplete", true,
                    "message", obj("role", "assistant", "content", "", "timestamp", 2000L)));
            c.event(obj("type", "agent_settled"));
            burstMsNs[b] = System.nanoTime() - tb0;
            assertEquals(1, c.rows.size());
            assertEquals(expected.toString(), c.rows.get(0).text);
        }
        return obj(
                "eventsPerBurst", deltaCount + 19,
                "burstTotalMs", statsFromNanos(burstMsNs, 1_000_000.0),
                "deltaEventUs", statsFromNanos(perEventNs, 1_000.0)
        );
    }

    @Test
    public void runBaselineLatencyBenchmarks() throws Exception {
        List<String> chunks = build200StepStreamChunks();

        // Warmup JVM JIT before timed runs
        benchWireV1Once();
        benchWireV2Once();
        benchStreamPipelineOnce(chunks);
        benchConversationSnapshotOnce();
        benchConversationEventBurstOnce();

        List<JSONObject> wireV1Runs = new ArrayList<>();
        List<JSONObject> wireV2Runs = new ArrayList<>();
        List<JSONObject> streamRuns = new ArrayList<>();
        List<JSONObject> snapRuns = new ArrayList<>();
        List<JSONObject> eventRuns = new ArrayList<>();

        for (int r = 0; r < RUNS; r++) {
            wireV1Runs.add(benchWireV1Once());
            wireV2Runs.add(benchWireV2Once());
            streamRuns.add(benchStreamPipelineOnce(chunks));
            snapRuns.add(benchConversationSnapshotOnce());
            eventRuns.add(benchConversationEventBurstOnce());
        }

        JSONObject report = obj(
                "javaVersion", System.getProperty("java.version"),
                "runsPerScenario", RUNS,
                "wireV1_200B_500x", medianObjects(wireV1Runs),
                "wireV2_100KB_50x", medianObjects(wireV2Runs),
                "streamPipeline_200steps_20KB", medianObjects(streamRuns),
                "conversationSnapshot_200msgs", medianObjects(snapRuns),
                "conversationEventBurst_500events", medianObjects(eventRuns)
        );

        String outFile = System.getProperty("bench.out", "");
        if (!outFile.isEmpty()) {
            Path p = Path.of(outFile);
            if (p.getParent() != null) Files.createDirectories(p.getParent());
            Files.writeString(p, report.toString(2) + "\n", StandardCharsets.UTF_8);
        }
        System.out.println("BENCH_JSON_BEGIN" + report.toString() + "BENCH_JSON_END");
    }
}
