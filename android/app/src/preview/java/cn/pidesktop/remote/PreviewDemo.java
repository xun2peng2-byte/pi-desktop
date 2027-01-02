package cn.pidesktop.remote;

import androidx.annotation.Keep;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.util.Arrays;
import java.util.Collections;
import java.util.LinkedHashMap;
import java.util.List;

import static cn.pidesktop.remote.Wire.obj;

/**
 * Preview-flavor-only visual verification fixture (NEVER compiled into release APKs).
 *
 * Launch modes via adb:
 *   adb shell am start -n cn.pidesktop.remote.preview/cn.pidesktop.remote.MainActivity --es preview_demo chat
 *   adb shell am start -n cn.pidesktop.remote.preview/cn.pidesktop.remote.MainActivity --es preview_demo start
 *   adb shell am start -n cn.pidesktop.remote.preview/cn.pidesktop.remote.MainActivity --es preview_demo drawer
 *   adb shell am start -n cn.pidesktop.remote.preview/cn.pidesktop.remote.MainActivity --es preview_demo model_sheet
 *   adb shell am start -n cn.pidesktop.remote.preview/cn.pidesktop.remote.MainActivity --es preview_demo plus_sheet
 *   adb shell am start -n cn.pidesktop.remote.preview/cn.pidesktop.remote.MainActivity --es preview_demo swarm
 *   adb shell am start -n cn.pidesktop.remote.preview/cn.pidesktop.remote.MainActivity --es preview_demo usage
 *   adb shell am start -n cn.pidesktop.remote.preview/cn.pidesktop.remote.MainActivity --es preview_demo welcome
 */
@Keep
public final class PreviewDemo {
    private static final String DEMO_SECRET = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
    private static final String DEMO_SESSION_ID = "preview-demo-session-00001";
    private static final String DEMO_RELAY = "wss://sub.superlower.bond/pi-desktop/remote-ws";
    private static final String PROJECT_PI = "/Users/dev/pi-desktop";
    private static final String PROJECT_RELAY = "/Users/dev/pi-remote-server";
    private static final String ACTIVE_FILE = "demo-session-android-ux.jsonl";

    private PreviewDemo() {}

    @Keep
    public static void launch(MainActivity a, String mode) {
        if (a == null || mode == null) return;
        String normalized = mode.trim().toLowerCase(java.util.Locale.ROOT);
        if ("welcome".equals(normalized)) {
            a.enterPreviewWelcome(normalized);
            return;
        }
        try {
            Wire.Host host = demoHost();
            JSONObject idx = demoIndex();
            LinkedHashMap<String, JSONObject> cmdDetails = demoCommandDetails();
            switch (normalized) {
                case "start" -> {
                    Conversation startConv = demoStartConversation();
                    a.enterPreviewDemo(normalized, host, idx, startConv, null, false, null);
                }
                case "drawer" -> {
                    Conversation conv = demoChatConversation(false);
                    a.enterPreviewDemo(normalized, host, idx, conv, cmdDetails, true, null);
                }
                case "model_sheet" -> {
                    Conversation conv = demoChatConversation(false);
                    a.enterPreviewDemo(normalized, host, idx, conv, cmdDetails, false, ComposerMenu.Kind.MODEL);
                }
                case "plus_sheet" -> {
                    Conversation conv = demoChatConversation(false);
                    a.enterPreviewDemo(normalized, host, idx, conv, cmdDetails, false, ComposerMenu.Kind.ADD);
                }
                case "swarm" -> {
                    Conversation conv = demoChatConversation(true);
                    a.enterPreviewDemo(normalized, host, idx, conv, cmdDetails, false, null);
                }
                case "usage" -> {
                    Conversation conv = demoChatConversation(false);
                    a.enterPreviewDemo(normalized, host, idx, conv, cmdDetails, false, null);
                    a.main.postDelayed(() -> {
                        if (!a.isFinishing() && !a.isDestroyed()) {
                            new UsagePanel(a.ui, host.name, PreviewDemo::demoUsageQuery).show(() -> {});
                        }
                    }, 160);
                }
                default -> {
                    Conversation conv = demoChatConversation(false);
                    a.enterPreviewDemo("chat", host, idx, conv, cmdDetails, false, null);
                }
            }
        } catch (Exception ignored) {
            // Keep preview launch resilient
        }
    }

    private static Wire.Host demoHost() throws JSONException {
        return new Wire.Host(obj(
                "sessionId", DEMO_SESSION_ID,
                "relayUrl", DEMO_RELAY,
                "secret", DEMO_SECRET,
                "hostName", "MacBook Pro"
        ), false);
    }

    private static JSONObject demoIndex() throws JSONException {
        long now = System.currentTimeMillis();
        long hour = 3600_000L;
        long day = 24 * hour;

        JSONArray sessions = new JSONArray();
        sessions.put(obj(
                "file", ACTIVE_FILE,
                "title", "Android UX Overhaul",
                "cwd", PROJECT_PI,
                "project", "pi-desktop",
                "backend", "antigravity-acp",
                "running", true,
                "active", true,
                "state", "running",
                "updatedAt", now - 60_000L,
                "preview", "Optimized DiffUtil.Callback payloads to cut p95 frame time"
        ));
        sessions.put(obj(
                "file", "demo-session-ws-reconnect.jsonl",
                "title", "Fix WebSocket Reconnect",
                "cwd", PROJECT_PI,
                "project", "pi-desktop",
                "backend", "codex-app-server",
                "running", false,
                "state", "idle",
                "updatedAt", now - 2 * hour,
                "preview", "Added exponential backoff and epoch resync"
        ));
        sessions.put(obj(
                "file", "demo-session-release.jsonl",
                "title", "PI Desktop Release Pipeline",
                "cwd", PROJECT_PI,
                "project", "pi-desktop",
                "backend", "antigravity-acp",
                "running", false,
                "state", "idle",
                "updatedAt", now - day - 2 * hour,
                "preview", "Verified OIDC signing and zipalign 16KB pages"
        ));
        sessions.put(obj(
                "file", "demo-session-sync-queue.jsonl",
                "title", "Refactor Relay Sync Queue",
                "cwd", PROJECT_PI,
                "project", "pi-desktop",
                "backend", "pi",
                "running", false,
                "state", "idle",
                "updatedAt", now - 3 * day,
                "preview", "Deduplicated optimistic prompts via clientMsgId"
        ));
        sessions.put(obj(
                "file", "demo-session-gradle-cache.jsonl",
                "title", "Gradle CI Build Cache",
                "cwd", PROJECT_PI,
                "project", "pi-desktop",
                "backend", "codex-app-server",
                "running", false,
                "state", "idle",
                "updatedAt", now - 4 * day,
                "preview", "Enabled configuration cache for Android builds"
        ));
        sessions.put(obj(
                "file", "demo-session-tls-renew.jsonl",
                "title", "Relay TLS Cert Auto-Renew",
                "cwd", PROJECT_RELAY,
                "project", "pi-remote-server",
                "backend", "pi",
                "running", false,
                "state", "idle",
                "updatedAt", now - 5 * day,
                "preview", "Configured certbot hook for zero-downtime reload"
        ));

        JSONArray projects = new JSONArray();
        projects.put(PROJECT_PI);
        projects.put(PROJECT_RELAY);

        return obj(
                "sessions", sessions,
                "projects", projects,
                "activeFile", ACTIVE_FILE,
                "revision", 1
        );
    }

    private static Conversation demoStartConversation() throws JSONException {
        Conversation conv = Conversation.pending(PROJECT_PI);
        populateCapabilities(conv);
        conv.ready = true;
        conv.running = false;
        return conv;
    }

    private static Conversation demoChatConversation(boolean showActiveSwarm) throws JSONException {
        Conversation conv = new Conversation(obj(
                "file", ACTIVE_FILE,
                "title", "Android UX Overhaul",
                "cwd", PROJECT_PI,
                "backend", "antigravity-acp",
                "running", showActiveSwarm
        ));
        populateCapabilities(conv);
        conv.ready = true;
        conv.running = showActiveSwarm;

        long now = System.currentTimeMillis();

        // Earlier turn so user can scroll up and test the floating scroll-to-bottom FAB
        conv.rows.add(new Conversation.Row(
                true, false,
                "Can we check where RecyclerView drops frames while streaming long markdown replies?",
                Collections.emptyList(), now - 180_000L
        ));
        conv.rows.add(new Conversation.Row(
                false, false,
                "Profiling `Transcript.java` shows two hot paths during streaming:\n\n"
                        + "- **Full ViewHolder rebinds** on every delta because `DiffUtil.Callback` returned `null` payloads.\n"
                        + "- **Repeated glyph allocation** inside `onBindViewHolder` for action icons and badges.",
                Collections.emptyList(), now - 150_000L
        ));

        // Primary showcase turn matching the ChatGPT design mockups
        conv.rows.add(new Conversation.Row(
                true, false,
                "Optimize RecyclerView diffing in Transcript.java and compare frame times",
                Collections.emptyList(), now - 60_000L
        ));

        List<Conversation.Step> steps = Arrays.asList(
                new Conversation.Step("demo-cmd-1", "读取文件", 1, false, false, false,
                        "Transcript.java (L120-L240)", "Transcript.java", 420L),
                new Conversation.Step("demo-cmd-2", "编辑代码", 1, false, false, false,
                        "Implement getChangePayload() in DiffUtil", "Transcript.java", 510L),
                new Conversation.Step("demo-cmd-3", "终端命令", 1, false, false, false,
                        "./gradlew :app:test", "gradlew :app:test", 870L)
        );
        conv.rows.add(new Conversation.Row(
                false, false, "", Collections.emptyList(), now - 45_000L,
                new Conversation.Commands(steps)
        ));

        String answer = "Implement `getChangePayload()` in your `DiffUtil.Callback` to avoid full ViewHolder rebinds during streaming updates.\n\n"
                + "```java\n"
                + "@Override\n"
                + "public Object getChangePayload(int oldPos, int newPos) {\n"
                + "    Transcript oldItem = oldList.get(oldPos);\n"
                + "    Transcript newItem = newList.get(newPos);\n"
                + "    Bundle diff = new Bundle();\n"
                + "    if (!oldItem.text.equals(newItem.text)) {\n"
                + "        diff.putString(\"KEY_TEXT\", newItem.text);\n"
                + "    }\n"
                + "    return diff.isEmpty() ? null : diff;\n"
                + "}\n"
                + "```\n\n"
                + "| Metric | Before | After |\n"
                + "| :--- | :--- | :--- |\n"
                + "| Frame p95 | 28.4 ms | 6.1 ms |\n"
                + "| Rebinds/s | 42 | 1 |\n";

        conv.rows.add(new Conversation.Row(
                false, false, answer, Collections.emptyList(), now - 30_000L
        ));

        if (showActiveSwarm) {
            conv.phaseLabel = "Swarm 协作中 · 3 个子任务并行执行";
            conv.turnPhase = "thinking";
            conv.swarmSteps.add(new Conversation.SwarmStep("shell-ui · 落地 Ui.java 调色板与底部弹层", false, false));
            conv.swarmSteps.add(new Conversation.SwarmStep("composer-ui · 升级悬浮胶囊输入框与模型面板", true, false));
            conv.swarmSteps.add(new Conversation.SwarmStep("transcript-ui · 优化 Markdown 代码块语法高亮", true, false));
        }

        return conv;
    }

    private static LinkedHashMap<String, JSONObject> demoCommandDetails() {
        LinkedHashMap<String, JSONObject> map = new LinkedHashMap<>();
        map.put("demo-cmd-1", obj(
                "ref", "demo-cmd-1",
                "revision", 1,
                "elapsed", 420L,
                "command", "read_file android/app/src/main/java/cn/pidesktop/remote/Transcript.java (L120-L240)",
                "output", "Read 121 lines from Transcript.java\n"
                        + "  - Found DiffUtil.ItemCallback without getChangePayload()\n"
                        + "  - Identified full ViewHolder rebind on streaming text deltas"
        ));
        map.put("demo-cmd-2", obj(
                "ref", "demo-cmd-2",
                "revision", 1,
                "elapsed", 510L,
                "command", "edit_file android/app/src/main/java/cn/pidesktop/remote/Transcript.java",
                "output", "Applied 1 hunk (+9/-1 lines) in Transcript.java:\n"
                        + "  + Added getChangePayload() returning delta payload\n"
                        + "  + Bound partial text updates in-place without re-inflating code/table cards"
        ));
        map.put("demo-cmd-3", obj(
                "ref", "demo-cmd-3",
                "revision", 1,
                "elapsed", 870L,
                "command", "./gradlew -p android :app:testDebugUnitTest",
                "output", "> Task :app:compileDebugJavaWithJavac\n"
                        + "> Task :app:testDebugUnitTest\n"
                        + "  MarkdownBlocksTest .......... PASSED (7/7)\n"
                        + "  ProtocolV3Test .............. PASSED (18/18)\n"
                        + "BUILD SUCCESSFUL in 0.87s"
        ));
        return map;
    }

    private static void populateCapabilities(Conversation conv) throws JSONException {
        conv.backend = "antigravity-acp";
        conv.model = obj(
                "provider", "antigravity-acp",
                "id", "claude-3-7-sonnet",
                "displayName", "Claude 3.7 Sonnet",
                "name", "Claude 3.7 Sonnet"
        );
        conv.models = new JSONArray()
                .put(obj("provider", "antigravity-acp", "id", "claude-3-7-sonnet",
                        "displayName", "Claude 3.7 Sonnet", "name", "Claude 3.7 Sonnet",
                        "kernel", "Antigravity", "description", "Best for coding & reasoning"))
                .put(obj("provider", "antigravity-acp", "id", "gemini-2-5-pro",
                        "displayName", "Gemini 2.5 Pro", "name", "Gemini 2.5 Pro",
                        "kernel", "Antigravity", "description", "Long context & multimodal"))
                .put(obj("provider", "antigravity-acp", "id", "gpt-4-1",
                        "displayName", "GPT-4.1", "name", "GPT-4.1",
                        "kernel", "Antigravity", "description", "Fast general assistant"))
                .put(obj("provider", "codex", "id", "gpt-5-codex",
                        "displayName", "GPT-5 Codex", "name", "GPT-5 Codex",
                        "kernel", "Codex", "description", "Deep autonomous coding"))
                .put(obj("provider", "pi", "id", "deepseek-r1",
                        "displayName", "DeepSeek R1", "name", "DeepSeek R1",
                        "kernel", "Pi", "description", "Open reasoning model"));
        conv.levels = new JSONArray().put("low").put("medium").put("high");
        conv.effort = "high";
        conv.swarmModeSupported = true;
        conv.swarmMode = true;
        conv.planSupported = true;
        conv.planMode = false;
        conv.fastMode = false;
        conv.fileUploads = true;
        conv.steerAttachments = true;
        conv.composerTools = true;
        conv.fullAccessSupported = true;
        conv.permission = "workspace-write";
        conv.providers = obj(
                "antigravity", obj("connected", true, "account", "dev@pidesktop.cn")
        );
        conv.kernels = obj(
                "antigravity", obj("available", true),
                "codex", obj("available", true),
                "pi", obj("available", true)
        );
    }

    private static void demoUsageQuery(String range, java.util.function.Consumer<JSONObject> callback) {
        try {
            long now = System.currentTimeMillis();
            double scale = switch (range) {
                case "today" -> 0.18;
                case "30d" -> 3.8;
                case "all" -> 9.4;
                default -> 1.0;
            };
            String period = switch (range) {
                case "today" -> "hour";
                case "all" -> "month";
                default -> "day";
            };
            long total = Math.round(42_800_000L * scale);
            long input = Math.round(5_200_000L * scale);
            long output = Math.round(1_800_000L * scale);
            long cacheRead = Math.round(31_600_000L * scale);
            long cacheWrite = Math.max(0L, total - input - output - cacheRead);
            long reqs = Math.max(1L, Math.round(342 * scale));
            double cost = Math.round(18.42 * scale * 100.0) / 100.0;
            long sessions = Math.max(1L, Math.round(28 * scale));
            int activeDays = switch (range) {
                case "today" -> 1;
                case "30d" -> 24;
                case "all" -> 68;
                default -> 7;
            };

            JSONObject summary = obj(
                    "total", total, "input", input, "output", output,
                    "cacheRead", cacheRead, "cacheWrite", cacheWrite,
                    "requests", reqs, "unpriced", 0, "cost", cost,
                    "successRate", 99.1, "cacheRate", 85.9,
                    "avgFirstTokenMs", 1240, "avgTotalDurationMs", 8600,
                    "avgTokensPerSecond", 41.2, "avgGenerationTokensPerSecond", 68.4,
                    "success", Math.max(1L, reqs - 3), "failed", Math.min(3L, reqs - 1),
                    "fastRequests", Math.round(reqs * 0.16), "fastTokens", Math.round(total * 0.15),
                    "fastCost", Math.round(cost * 0.12 * 100.0) / 100.0,
                    "sessions", sessions, "activeDays", activeDays,
                    "longestStreakDays", Math.min(activeDays, 12),
                    "avgTokensPerRequest", (double) total / reqs,
                    "avgOutputPerRequest", (double) output / reqs,
                    "avgCostPerRequest", cost / reqs,
                    "outputInputRatio", (double) output / Math.max(1L, input + cacheRead + cacheWrite),
                    "firstTokenSamples", reqs, "totalDurationSamples", reqs,
                    "tpsSamples", Math.max(1L, Math.round(reqs * 0.92)),
                    "tpsOutputTokens", output, "tpsDurationMs", output * 1000.0 / 68.4,
                    "medianGenerationTokensPerSecond", 64.2, "peakGenerationTokensPerSecond", 112.5,
                    "overallTpsSamples", reqs, "overallTpsOutputTokens", output,
                    "overallTpsDurationMs", output * 1000.0 / 41.2,
                    "medianTokensPerSecond", 38.5, "peakTokensPerSecond", 79.0,
                    "peakBucket", obj("label", "today".equals(range) ? "15:00" : "4/18",
                            "total", Math.round(8_400_000L * scale), "requests", Math.max(1L, Math.round(74 * scale)),
                            "cost", Math.round(3.62 * scale * 100.0) / 100.0),
                    "peakHour", obj("hour", 15, "label", "15:00",
                            "total", Math.round(6_200_000L * scale), "requests", Math.max(1L, Math.round(52 * scale)))
            );

            JSONArray models = new JSONArray()
                    .put(obj("name", "claude-sonnet-4-5", "total", Math.round(total * 0.575),
                            "requests", Math.max(1L, Math.round(reqs * 0.43)), "cost", Math.round(cost * 0.608 * 100.0) / 100.0,
                            "unpriced", 0, "input", Math.round(input * 0.54), "output", Math.round(output * 0.58),
                            "cacheRead", Math.round(cacheRead * 0.58), "cacheWrite", Math.round(cacheWrite * 0.57),
                            "cacheRate", 88.2, "successRate", 99.3, "share", 57.5, "costShare", 60.8,
                            "avgFirstTokenMs", 1180, "avgTotalDurationMs", 8200,
                            "avgTokensPerSecond", 43.0, "avgGenerationTokensPerSecond", 68.4,
                            "peakGenerationTokensPerSecond", 112.5))
                    .put(obj("name", "gpt-5.4", "total", Math.round(total * 0.276),
                            "requests", Math.max(1L, Math.round(reqs * 0.36)), "cost", Math.round(cost * 0.279 * 100.0) / 100.0,
                            "unpriced", 0, "input", Math.round(input * 0.30), "output", Math.round(output * 0.28),
                            "cacheRead", Math.round(cacheRead * 0.27), "cacheWrite", Math.round(cacheWrite * 0.28),
                            "cacheRate", 84.1, "successRate", 99.0, "share", 27.6, "costShare", 27.9,
                            "avgFirstTokenMs", 1090, "avgTotalDurationMs", 7600,
                            "avgTokensPerSecond", 46.5, "avgGenerationTokensPerSecond", 74.2,
                            "peakGenerationTokensPerSecond", 104.8))
                    .put(obj("name", "gemini-2.5-pro", "total", Math.round(total * 0.149),
                            "requests", Math.max(1L, Math.round(reqs * 0.21)), "cost", Math.round(cost * 0.113 * 100.0) / 100.0,
                            "unpriced", 0, "input", Math.round(input * 0.16), "output", Math.round(output * 0.14),
                            "cacheRead", Math.round(cacheRead * 0.15), "cacheWrite", Math.round(cacheWrite * 0.15),
                            "cacheRate", 79.4, "successRate", 98.6, "share", 14.9, "costShare", 11.3,
                            "avgFirstTokenMs", 1420, "avgTotalDurationMs", 9800,
                            "avgTokensPerSecond", 35.8, "avgGenerationTokensPerSecond", 58.9,
                            "peakGenerationTokensPerSecond", 89.2));

            JSONArray providers = new JSONArray()
                    .put(obj("name", "Anthropic", "total", Math.round(total * 0.575),
                            "requests", Math.max(1L, Math.round(reqs * 0.43)), "cost", Math.round(cost * 0.608 * 100.0) / 100.0,
                            "unpriced", 0, "cacheRate", 88.2, "share", 57.5, "avgGenerationTokensPerSecond", 68.4))
                    .put(obj("name", "OpenAI", "total", Math.round(total * 0.276),
                            "requests", Math.max(1L, Math.round(reqs * 0.36)), "cost", Math.round(cost * 0.279 * 100.0) / 100.0,
                            "unpriced", 0, "cacheRate", 84.1, "share", 27.6, "avgGenerationTokensPerSecond", 74.2))
                    .put(obj("name", "Google", "total", Math.round(total * 0.149),
                            "requests", Math.max(1L, Math.round(reqs * 0.21)), "cost", Math.round(cost * 0.113 * 100.0) / 100.0,
                            "unpriced", 0, "cacheRate", 79.4, "share", 14.9, "avgGenerationTokensPerSecond", 58.9));

            JSONArray agents = new JSONArray()
                    .put(obj("name", "Antigravity", "total", Math.round(total * 0.64),
                            "requests", Math.max(1L, Math.round(reqs * 0.58)), "cost", Math.round(cost * 0.62 * 100.0) / 100.0,
                            "unpriced", 0, "cacheRate", 87.0, "share", 64.0, "avgGenerationTokensPerSecond", 69.8))
                    .put(obj("name", "Codex", "total", Math.round(total * 0.36),
                            "requests", Math.max(1L, Math.round(reqs * 0.42)), "cost", Math.round(cost * 0.38 * 100.0) / 100.0,
                            "unpriced", 0, "cacheRate", 83.8, "share", 36.0, "avgGenerationTokensPerSecond", 66.1));

            JSONArray modes = new JSONArray()
                    .put(obj("mode", "standard", "total", Math.round(total * 0.85), "requests", Math.round(reqs * 0.84),
                            "cost", Math.round(cost * 0.88 * 100.0) / 100.0, "unpriced", 0, "share", 85.0))
                    .put(obj("mode", "fast", "total", Math.round(total * 0.15), "requests", Math.round(reqs * 0.16),
                            "cost", Math.round(cost * 0.12 * 100.0) / 100.0, "unpriced", 0, "share", 15.0));

            String[] labels = "today".equals(range)
                    ? new String[]{"09:00", "10:00", "11:00", "13:00", "14:00", "15:00", "16:00"}
                    : "all".equals(range)
                    ? new String[]{"26/07", "26/08", "26/09", "26/10", "26/11", "26/12", "27/01"}
                    : new String[]{"4/14", "4/15", "4/16", "4/17", "4/18", "4/19", "4/20"};
            double[] weights = {0.13, 0.11, 0.16, 0.12, 0.20, 0.15, 0.13};
            double[] tpsVals = {62.4, 65.1, 70.3, 66.8, 72.1, 69.5, 64.9};
            JSONArray trend = new JSONArray();
            for (int i = 0; i < labels.length; i++) {
                trend.put(obj(
                        "label", labels[i],
                        "total", Math.round(total * weights[i]),
                        "requests", Math.max(1L, Math.round(reqs * weights[i])),
                        "cost", Math.round(cost * weights[i] * 100.0) / 100.0,
                        "avgTokensPerSecond", tpsVals[i] * 0.62,
                        "avgGenerationTokensPerSecond", tpsVals[i]
                ));
            }

            JSONArray hourly = new JSONArray();
            double[] hWeights = {
                    0.01, 0.0, 0.0, 0.0, 0.0, 0.0, 0.01, 0.02,
                    0.04, 0.07, 0.09, 0.08, 0.05, 0.08, 0.11, 0.14,
                    0.10, 0.07, 0.04, 0.03, 0.02, 0.02, 0.01, 0.01
            };
            for (int h = 0; h < 24; h++) {
                hourly.put(obj("hour", h, "total", Math.round(total * hWeights[h]),
                        "requests", Math.round(reqs * hWeights[h]),
                        "cost", Math.round(cost * hWeights[h] * 100.0) / 100.0));
            }

            JSONObject data = obj(
                    "range", range, "period", period, "generatedAt", now,
                    "summary", summary, "models", models, "providers", providers,
                    "agents", agents, "modes", modes, "trend", trend, "hourly", hourly,
                    "sourceErrors", new JSONArray()
            );
            callback.accept(obj("success", true, "data", data));
        } catch (Exception e) {
            callback.accept(null);
        }
    }
}
