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
}
