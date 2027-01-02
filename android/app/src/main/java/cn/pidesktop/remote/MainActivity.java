package cn.pidesktop.remote;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.res.Configuration;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputFilter;
import android.text.InputType;
import android.text.method.PasswordTransformationMethod;
import android.util.TypedValue;
import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

import androidx.activity.ComponentActivity;
import androidx.activity.OnBackPressedCallback;
import androidx.activity.result.ActivityResultLauncher;
import androidx.activity.result.contract.ActivityResultContracts;
import androidx.core.content.FileProvider;
import androidx.core.view.ViewCompat;
import androidx.core.view.WindowCompat;
import androidx.core.view.WindowInsetsCompat;

import com.journeyapps.barcodescanner.ScanContract;
import com.journeyapps.barcodescanner.ScanOptions;

import io.noties.markwon.AbstractMarkwonPlugin;
import io.noties.markwon.Markwon;
import io.noties.markwon.MarkwonConfiguration;
import io.noties.markwon.core.MarkwonTheme;
import io.noties.markwon.ext.tables.TableAwareMovementMethod;
import io.noties.markwon.ext.tables.TablePlugin;
import io.noties.markwon.ext.tables.TableTheme;
import io.noties.markwon.movement.MovementMethodPlugin;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.File;
import java.net.URI;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;
import static cn.pidesktop.remote.Wire.obj;

/** Hosts one paired connection, LRU session cache, encrypted cold-start cache, and network-aware relay. */
public final class MainActivity extends ComponentActivity implements Relay.Listener {
    private static final int TIMEOUT_RECHECK_MS = 5000;
    private static final int SESSION_LRU_CAPACITY = 10;
    private static final long SUSPEND_DELAY_MS = 180_000L;
    private static final long SUSPEND_DEFER_ACTIVE_MS = 60_000L;

    final Handler main = new Handler(Looper.getMainLooper());
    private record Request(String file, JSONObject command, Consumer<JSONObject> callback, Runnable timeout,
                           boolean inlineRead, boolean retriedMissing) {}
    private record CachedSession(Conversation data, LinkedHashMap<String, JSONObject> commandDetails) {}

    private final Map<String, Request> waiting = new LinkedHashMap<>();
    private final LinkedHashMap<String, CachedSession> sessionLru = new LinkedHashMap<>(16, 0.75f, true) {
        @Override protected boolean removeEldestEntry(Map.Entry<String, CachedSession> eldest) {
            return size() > SESSION_LRU_CAPACITY;
        }
    };
    private final Set<String> unreadCompleted = new HashSet<>();
    private final Map<String, Boolean> knownRunning = new HashMap<>();

    private Consumer<Uri> saveResult;
    private final Drafts drafts = new Drafts();
    private Drafts.Draft pickerSession;
    private Wire.Host notificationHost;
    private TextView deviceStatus;
    private File capture;
    private HostStore store;
    private SessionCache sessionCache;
    private Navigator nav;
    private LinearLayout root;
    private Relay relay;
    private Inbox inbox;
    private Chat chat;
    private JSONObject serverCaps = new JSONObject();
    private int indexRevision;
    private String cachedIndexEpoch = "";
    private String lastReadyEpoch = "";
    private ConnectivityManager connectivityManager;
    private ConnectivityManager.NetworkCallback networkCallback;
    private boolean networkRegistered;
    private volatile boolean currentNetworkLan = true;
    private Network lastActiveNetwork;
    private long stoppedAtMs;
    private boolean currentSessionSeenInIndex;
    private String previewDemoMode = "";
    final MarkwonPool markwonPool = new MarkwonPool();
    private Markwon sharedMarkwon;
    private boolean sharedMarkwonDark;

    final RemoteTools tools = new RemoteTools(this);
    final AppUpdates updates = new AppUpdates(this);
    final ActivityResultLauncher<Intent> installAccess = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), result -> updates.permissionReturned());
    private boolean stopped, foreground, resumeTyping, storeLoaded;
    final ComposerStartup startup = new ComposerStartup(this);
    private final Link link = new Link();
    private final Runnable recoveryTimeout = this::recoveryTimeout;
    private final Runnable suspend = this::suspendIfNeeded;

    private void suspendIfNeeded() {
        if (!foreground && relay != null) {
            if (MessageService.active()) {
                main.postDelayed(suspend, SUSPEND_DELAY_MS);
                return;
            }
            if ((chat != null && chat.data.running) || !waiting.isEmpty()) {
                main.postDelayed(suspend, SUSPEND_DEFER_ACTIVE_MS);
                return;
            }
            relay.pause();
            startup.suspend(chat);
            interrupted("已暂停");
        }
    }

    private final ActivityResultLauncher<String> requestNotifications = registerForActivityResult(
            new ActivityResultContracts.RequestPermission(), this::notificationPermission);
    private final ActivityResultLauncher<ScanOptions> scan = registerForActivityResult(new ScanContract(), result -> {
        if (result.getContents() != null) acceptLink(result.getContents());
    });
    private final ActivityResultLauncher<String> choosePhoto = registerForActivityResult(
            new ActivityResultContracts.GetMultipleContents(), uris -> picked(uris, true, null));
    private final ActivityResultLauncher<String[]> chooseFiles = registerForActivityResult(
            new ActivityResultContracts.OpenMultipleDocuments(), uris -> picked(uris, false, null));
    private final ActivityResultLauncher<Uri> camera = registerForActivityResult(
            new ActivityResultContracts.TakePicture(), ok -> {
                File photo = capture;
                capture = null;
                if (photo != null) picked(ok ? java.util.Collections.singletonList(captureUri(photo))
                        : java.util.Collections.emptyList(), true, photo);
            });
    private final ActivityResultLauncher<String> cameraAccess = registerForActivityResult(
            new ActivityResultContracts.RequestPermission(), granted -> {
                if (granted) takePhoto();
                else { pickerSession = null; this.ui.toast("未开启相机权限，仍可选择已有照片"); }
            });
    private final ActivityResultLauncher<Intent> saveDocument = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), result -> {
                Intent intent = result.getData();
                finishSave(result.getResultCode() == RESULT_OK && intent != null ? intent.getData() : null);
            });

    Ui ui;
    Wire.Host selected;
    private String connection = "未连接";
    String project = "", query = "";
    JSONObject index;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        WindowCompat.setDecorFitsSystemWindows(getWindow(), false);
        nav = new Navigator(this);
        root = nav.page;
        setContentView(nav.layout);
        theme();
        getOnBackPressedDispatcher().addCallback(this, new OnBackPressedCallback(true) {
            @Override public void handleOnBackPressed() {
                if (chat != null && chat.menuBack()) { /* handled */ }
                else if (nav.close()) { /* handled */ }
                else if (closeSearch()) dismissKeyboard();
                else moveTaskToBack(true);
            }
        });
        // Load AndroidKeyStore + encrypted roster + active SessionCache in one background pass.
        if (maybeLaunchPreviewDemo(getIntent())) return;
        HostStore.loadWithCacheAsync(this, main, cold -> {
            if (isDestroyed()) return;
            store = cold.store();
            sessionCache = cold.cache();
            storeLoaded = true;
            if (store.active != null) use(store.active, cold.activeSnapshot());
            else welcome();
        });
    }

    @Override protected void onStart() {
        super.onStart();
        foreground = true;
        main.removeCallbacks(suspend);
        if (relay != null) relay.setForeground(true);
        boolean wasStopped = stopped;
        stopped = false;
        NetworkSync net = registerNetworkMonitor(wasStopped);
        updates.start();
        if (wasStopped) resumeConnection(net.available(), net.switched());
    }

    private record NetworkSync(boolean available, boolean switched) {}

    private boolean networkAllowsLan(Network network) {
        if (connectivityManager == null || network == null) return true;
        try {
            NetworkCapabilities caps = connectivityManager.getNetworkCapabilities(network);
            if (caps == null) return true;
            if (caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                    || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)) return true;
            return !caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
        } catch (Exception ignored) {
            return true;
        }
    }

    private NetworkSync registerNetworkMonitor(boolean resuming) {
        if (networkRegistered) return new NetworkSync(true, false);
        try {
            connectivityManager = getSystemService(ConnectivityManager.class);
            if (connectivityManager == null) return new NetworkSync(true, false);
            final Network initialActive = connectivityManager.getActiveNetwork();
            boolean switched = resuming && !Objects.equals(lastActiveNetwork, initialActive);
            lastActiveNetwork = initialActive;
            currentNetworkLan = networkAllowsLan(initialActive);
            if (relay != null) {
                if (resuming) {
                    // Sync state cleanly without firing a duplicate connect before resumeConnection() runs.
                    relay.syncNetworkState(initialActive != null, currentNetworkLan);
                } else {
                    relay.setLanAllowed(currentNetworkLan);
                    if (initialActive != null && relay.isNetworkOffline()) {
                        relay.networkChanged(true, false, currentNetworkLan);
                    }
                }
            }
            networkCallback = new ConnectivityManager.NetworkCallback() {
                private final Set<Network> active = new HashSet<>();
                private Network current = initialActive;
                private boolean hadLoss = initialActive == null;
                @Override public void onAvailable(Network network) {
                    active.add(network);
                    boolean netSwitched = current != null && !current.equals(network);
                    current = network;
                    boolean lan = networkAllowsLan(network);
                    currentNetworkLan = lan;
                    boolean notify = hadLoss || netSwitched || (relay != null && relay.isNetworkOffline());
                    hadLoss = false;
                    main.post(() -> {
                        lastActiveNetwork = network;
                        if (relay != null) {
                            if (notify) relay.networkChanged(true, netSwitched, lan);
                            else relay.setLanAllowed(lan);
                        }
                    });
                }
                @Override public void onCapabilitiesChanged(Network network, NetworkCapabilities caps) {
                    if (network.equals(current)) {
                        boolean lan = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                                || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
                                || !caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR);
                        currentNetworkLan = lan;
                        main.post(() -> { if (relay != null) relay.setLanAllowed(lan); });
                    }
                }
                @Override public void onLost(Network network) {
                    active.remove(network);
                    boolean any = !active.isEmpty();
                    if (!any) {
                        current = null;
                        hadLoss = true;
                        main.post(() -> {
                            lastActiveNetwork = null;
                            if (relay != null) relay.networkChanged(false, false, false);
                        });
                    } else if (network.equals(current)) {
                        Network next = active.iterator().next();
                        current = next;
                        boolean lan = networkAllowsLan(next);
                        currentNetworkLan = lan;
                        main.post(() -> {
                            lastActiveNetwork = next;
                            if (relay != null) relay.networkChanged(true, true, lan);
                        });
                    }
                }
            };
            connectivityManager.registerDefaultNetworkCallback(networkCallback);
            networkRegistered = true;
            return new NetworkSync(initialActive != null, switched);
        } catch (Exception ignored) {
            return new NetworkSync(true, false);
        }
    }

    private void unregisterNetworkMonitor() {
        if (!networkRegistered || connectivityManager == null || networkCallback == null) return;
        try { connectivityManager.unregisterNetworkCallback(networkCallback); } catch (Exception ignored) {}
        networkRegistered = false;
    }

    private void resumeConnection(boolean networkAvailable, boolean networkSwitched) {
        if (selected == null || relay == null) return;
        long now = SystemClock.elapsedRealtime();
        long bgMs = stoppedAtMs > 0 ? Math.max(0L, now - stoppedAtMs) : Long.MAX_VALUE;
        long lastIn = relay.lastInboundAtMs();
        long inboundAgeMs = lastIn > 0 ? Math.max(0L, now - lastIn) : Long.MAX_VALUE;
        Relay.ResumeAction action = Relay.decideResume(
                networkAvailable, networkSwitched, link.online(), relay.connecting(), bgMs, inboundAgeMs);
        switch (action) {
            case OFFLINE -> relay.networkChanged(false, false, false);
            case RECONNECT_SWITCHED -> {
                interrupted(connection);
                relay.networkChanged(true, true, currentNetworkLan);
            }
            case KEEP_ALIVE -> {
                // Socket is online, network unchanged, brief background & recent inbound -> instant resume.
                if (link.recovering()) settle();
                return;
            }
            case PROBE -> {
                link.verify();
                relay.probe();
            }
            case WAIT_IN_FLIGHT -> {
                // Already opening/authenticating on the same network; let the in-flight handshake finish.
            }
            case RESTART -> {
                interrupted(connection);
                relay.restart();
            }
        }
        if (link.recovering()) watchRecovery();
        renderConnection();
    }

    @Override protected void onResume() {
        super.onResume();
        MessageService.takeFile();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        if (maybeLaunchPreviewDemo(intent)) return;
        if (!"cn.pidesktop.remote.SHOW_REQUEST".equals(intent.getAction())) return;
        String file = intent.getStringExtra(MessageService.EXTRA_FILE);
        String taken = MessageService.takeFile();
        if (file == null || file.isEmpty()) file = taken;
        if (file == null || file.isEmpty() || selected == null || !canLeave() || chat != null && file.equals(chat.data.file)) return;
        JSONArray entries = Conversation.array(index, "sessions");
        for (int i = 0; i < entries.length(); i++) {
            JSONObject item = entries.optJSONObject(i);
            if (item != null && file.equals(item.optString("file"))) {
                open(item);
                return;
            }
        }
        nav.open();
    }

    @Override protected void onStop() {
        foreground = false;
        stopped = true;
        stoppedAtMs = SystemClock.elapsedRealtime();
        if (relay != null) relay.setForeground(false);
        unregisterNetworkMonitor();
        main.removeCallbacks(recoveryTimeout);
        updates.stop(!hasPendingInput() && waiting.isEmpty() && link.idle() && saveResult == null);
        if (sessionCache != null && selected != null && index != null) {
            sessionCache.scheduleSave(selected, index, indexRevision, currentEpochForCache(), () -> chat != null ? chat.data : null);
        }
        main.postDelayed(suspend, SUSPEND_DELAY_MS);
        super.onStop();
    }

    @Override protected void onDestroy() {
        unregisterNetworkMonitor();
        tools.close();
        finishSave(null);
        MessageService.stop(this);
        main.removeCallbacksAndMessages(null);
        if (relay != null) relay.close();
        if (chat != null) chat.dispose();
        markwonPool.evictAll();
        sharedMarkwon = null;
        sessionLru.clear();
        drafts.clear();
        super.onDestroy();
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        boolean before = ui.dark;
        theme();
        if (before != ui.dark && !previewDemoMode.isEmpty()) {
            maybeLaunchPreviewDemo(new Intent().putExtra("preview_demo", previewDemoMode));
            return;
        }
        if (before != ui.dark && storeLoaded && (chat == null || !chat.busy())) {
            if (chat != null) {
                Conversation data = chat.data;
                LinkedHashMap<String, JSONObject> cmdCache = chat.commandDetailsCache();
                leaveChat(false);
                if (data.start != null) data.start.reset(data.start.chosen());
                chat = new Chat(this, data, drafts.forSession(selected, data.draftKey()), cmdCache);
                replace(chat.layout);
                chat.render(true);
                sidebar();
                if (data.start != null) startup.prepare(chat);
            } else welcome();
        } else {
            nav.arrange(config);
            if (chat != null) chat.resize(config);
        }
    }

    private void theme() {
        boolean hadUi = ui != null;
        boolean prevDark = hadUi && ui.dark;
        ui = new Ui(this);
        if (!hadUi || prevDark != ui.dark) {
            sharedMarkwon = null;
            if (hadUi) markwonPool.evictAll();
        }
        root.setBackgroundColor(ui.bg);
        if (nav != null) nav.refreshTheme();
        WindowCompat.getInsetsController(getWindow(), root).setAppearanceLightStatusBars(!ui.dark);
        WindowCompat.getInsetsController(getWindow(), root).setAppearanceLightNavigationBars(!ui.dark);
    }

    /** Shared theme-scoped Markwon parser reused across session switches to avoid re-initializing plugins. */
    Markwon sharedMarkwon() {
        if (sharedMarkwon != null && sharedMarkwonDark == ui.dark) return sharedMarkwon;
        final int inlineCodeSize = Math.round(TypedValue.applyDimension(
                TypedValue.COMPLEX_UNIT_SP, 13.5f, getResources().getDisplayMetrics()));
        final int quoteColor = ui.dark ? 0xFF4A4A4A : 0xFFD0D0D0;
        sharedMarkwonDark = ui.dark;
        sharedMarkwon = Markwon.builder(this)
                .usePlugin(new AbstractMarkwonPlugin() {
                    @Override public void configureConfiguration(MarkwonConfiguration.Builder builder) {
                        builder.linkResolver((view, link) -> {
                            Chat activeChat = currentChat();
                            if (activeChat != null) activeChat.link(link);
                        });
                    }
                    @Override public void configureTheme(MarkwonTheme.Builder builder) {
                        builder.headingBreakHeight(0)
                                .headingTextSizeMultipliers(new float[]{1.24f, 1.07f, 1.02f, 1.0f, 0.92f, 0.85f})
                                .headingTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD))
                                .codeBackgroundColor(ui.codeHeaderBg)
                                .codeTextColor(ui.ink)
                                .codeTypeface(Typeface.MONOSPACE)
                                .codeTextSize(inlineCodeSize)
                                .blockQuoteWidth(ui.dp(3))
                                .blockQuoteColor(quoteColor)
                                .blockMargin(ui.dp(12))
                                .bulletWidth(ui.dp(5))
                                .listItemColor(ui.textSecondary)
                                .thematicBreakColor(ui.divider)
                                .thematicBreakHeight(ui.dp(1))
                                .linkColor(ui.accent);
                    }
                })
                .usePlugin(TablePlugin.create(TableTheme.buildWithDefaults(this)
                        .tableBorderColor(ui.hairline)
                        .tableBorderWidth(ui.dp(1))
                        .tableCellPadding(ui.dp(10))
                        .tableHeaderRowBackgroundColor(ui.tableHeaderBg)
                        .tableOddRowBackgroundColor(0)
                        .tableEvenRowBackgroundColor(0)
                        .build()))
                .usePlugin(MovementMethodPlugin.create(TableAwareMovementMethod.create()))
                .build();
        return sharedMarkwon;
    }

    void onUpdateStateChanged() {
        if (inbox != null) inbox.refreshUpdateBadge();
        if (chat != null) chat.badge();
    }

    private boolean maybeLaunchPreviewDemo(Intent intent) {
        if (!BuildConfig.APPLICATION_ID.endsWith(".preview") || intent == null) return false;
        String mode = intent.getStringExtra("preview_demo");
        if (mode == null || mode.isEmpty()) return false;
        try {
            Class<?> demo = Class.forName("cn.pidesktop.remote.PreviewDemo");
            demo.getMethod("launch", MainActivity.class, String.class).invoke(null, this, mode);
            return true;
        } catch (Exception ignored) {
            return false;
        }
    }

    void enterPreviewWelcome(String mode) {
        previewDemoMode = mode;
        storeLoaded = true;
        selected = null;
        index = null;
        leaveChat(false);
        welcome();
    }

    void enterPreviewDemo(String mode, Wire.Host demoHost, JSONObject demoIndex, Conversation demoConv,
                          LinkedHashMap<String, JSONObject> demoCommandDetails,
                          boolean openDrawer, ComposerMenu.Kind openSheet) {
        previewDemoMode = mode;
        storeLoaded = true;
        selected = demoHost;
        index = demoIndex;
        connection = "在线";
        leaveChat(false);
        currentSessionSeenInIndex = !demoConv.isPending();
        sidebar();
        LinkedHashMap<String, JSONObject> cmdCache = demoCommandDetails != null ? demoCommandDetails : new LinkedHashMap<>();
        chat = new Chat(this, demoConv, drafts.forSession(selected, demoConv.draftKey()), cmdCache);
        replace(chat.layout);
        chat.render(true);
        if (inbox != null) inbox.render();
        if (openDrawer) nav.openImmediate();
        else nav.close();
        if (openSheet != null) {
            Chat target = chat;
            main.postDelayed(() -> {
                if (chat == target && !isFinishing() && !isDestroyed()) {
                    if (openSheet == ComposerMenu.Kind.MODEL) target.openModelSheet();
                    else if (openSheet == ComposerMenu.Kind.ADD) target.openPlusSheet();
                    else target.toggleMenu(openSheet);
                }
            }, 140);
        }
    }

    void dismissKeyboard() {
        ((InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE)).hideSoftInputFromWindow(root.getWindowToken(), 0);
    }

    private void replace(View v) {
        dismissKeyboard();
        root.removeAllViews();
        if (chat == null) updates.addBanner(root, 0);
        ui.add(root, v, M, 0, 1);
    }

    boolean hasPendingInput() {
        return pickerSession != null || drafts.pending() || chat != null && chat.busy();
    }

    boolean pinnedSidebar() { return nav.pinned(); }
    boolean isSidebarOpen() { return nav != null && nav.isOpen(); }
    void onSidebarOpening() { if (inbox != null) inbox.flushPendingRender(); }
    void openSidebar() { nav.open(); }
    boolean closeSearch() { return inbox != null && inbox.closeSearch(); }

    private boolean canLeave() {
        if (pickerSession == null && (chat == null || !chat.busy())) return true;
        ui.toast("请先等待操作完成，正在上传的附件可点击取消");
        return false;
    }

    private void sidebar() {
        inbox = new Inbox(this);
        nav.sidebar(inbox.layout);
        inbox.render();
    }

    private void welcome() {
        inbox = null;
        nav.sidebar(null);
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        LinearLayout page = ui.col();
        page.setGravity(Gravity.CENTER_HORIZONTAL);
        ui.pad(page, 24, 20, 24, 24);
        scroll.addView(page, new ScrollView.LayoutParams(M, W));

        LinearLayout brand = ui.add(page, ui.row(), W, W);
        brand.setGravity(Gravity.CENTER);
        android.widget.FrameLayout emblem = new android.widget.FrameLayout(this);
        emblem.setBackground(ui.circle(ui.surface, ui.hairline));
        emblem.addView(ui.icon("pi_brand", ui.ink, 22),
                new android.widget.FrameLayout.LayoutParams(ui.dp(24), ui.dp(24), Gravity.CENTER));
        View dot = new View(this);
        dot.setBackground(ui.circle(ui.ok, 0));
        android.widget.FrameLayout.LayoutParams dlp = new android.widget.FrameLayout.LayoutParams(
                ui.dp(6), ui.dp(6), Gravity.BOTTOM | Gravity.END);
        dlp.setMargins(0, 0, ui.dp(7), ui.dp(7));
        emblem.addView(dot, dlp);
        brand.addView(emblem, new LinearLayout.LayoutParams(ui.dp(38), ui.dp(38)));
        ui.gap(brand, 10);
        ui.add(brand, ui.label("PI Remote", 19, ui.ink, true), W, 38);

        ui.stretch(page);
        ui.gap(page, 14);
        ui.add(page, ui.illustration(), M, 204);
        ui.gap(page, 18);
        TextView title = ui.add(page, ui.text("连接你的电脑", 26, ui.ink, true), M, W);
        title.setGravity(Gravity.CENTER);
        title.setLetterSpacing(-.02f);
        ui.gap(page, 10);
        TextView subtitle = ui.add(page, ui.text("在手机上接着对话、查看进度和处理审批。\n任务会在你的电脑上运行。", 15, ui.textSecondary, false), M, W);
        subtitle.setGravity(Gravity.CENTER);
        subtitle.setLineSpacing(ui.dp(5), 1.05f);
        ui.stretch(page);
        ui.gap(page, 24);
        if (store != null && store.needsReset()) {
            TextView error = ui.add(page, ui.text("无法解锁本机保存的配对信息。清除本机记录后可以重新扫码。", 14, ui.danger, false), M, W);
            ui.pad(error, 2, 12);
            ui.add(page, ui.button("清除本机配对记录", true, () -> {
                try { store.reset(); welcome(); } catch (Exception e) { ui.toast("清除失败，请检查系统密钥存储"); }
            }), M, W);
        } else {
            if (store != null && !store.hosts.isEmpty()) {
                ui.add(page, ui.button("我的电脑", true, this::devices), M, W);
                ui.gap(page, 10);
            }
            ui.add(page, ui.button("扫描二维码", true, this::scan), M, W);
            ui.gap(page, 10);
            ui.add(page, ui.button("粘贴配对链接", false, this::paste), M, W);
            ui.gap(page, 6);
            LinearLayout links = ui.add(page, ui.row(), W, 46);
            TextView help = ui.add(links, ui.label("在哪里找到二维码？", 13.5f, ui.textSecondary, false), W, M);
            help.setGravity(Gravity.CENTER);
            help.setOnClickListener(v -> help());
            ui.add(links, ui.label("   ·   ", 13.5f, ui.muted, false), W, M);
            TextView upd = ui.add(links, ui.label("应用更新", 13.5f, ui.textSecondary, false), W, M);
            upd.setGravity(Gravity.CENTER);
            upd.setOnClickListener(v -> updates.show());
        }
        replace(scroll);
    }

    void help() {
        Ui.Sheet sheet = ui.new Sheet("连接 PI Desktop");
        sheet.detail("1   在电脑上打开 PI Desktop，进入设置里的「远程连接」。");
        sheet.detail("2   选择「PI 手机端」，生成配对二维码。确保电脑保持开机、联网并运行 PI Desktop。");
        sheet.detail("3   在这里扫码，或粘贴电脑端复制的配对链接。请勿转发二维码和链接。");
        sheet.detail("PI Remote 仅识别 PI Desktop 的配对码。Codex 官方连接请在相应客户端使用。");
        sheet.detail("PI Remote  " + BuildConfig.VERSION_NAME + "  ·  Android");
        sheet.show();
    }

    private void scan() {
        scan.launch(new ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                .setPrompt("扫描 PI Desktop 的配对二维码")
                .setOrientationLocked(false).setBeepEnabled(false).setBarcodeImageEnabled(false));
    }

    private void paste() {
        Ui.Sheet sheet = ui.new Sheet("粘贴配对链接");
        sheet.dialog.getWindow().addFlags(WindowManager.LayoutParams.FLAG_SECURE);
        sheet.detail("在电脑的「PI 手机端」复制链接。链接内含配对密钥，请妥善保管。");
        LinearLayout field = ui.add(sheet.body, ui.row(), M, 56);
        field.setBackground(ui.shape(ui.soft, 16, 0));
        ui.margin(field, 8, 6, 8, 16);
        EditText box = ui.add(field, ui.input("https://…/#pair=…"), 0, M, 1);
        box.setSingleLine(true);
        box.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
        box.setTransformationMethod(PasswordTransformationMethod.getInstance());
        box.setImeOptions(EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING | EditorInfo.IME_ACTION_DONE);
        box.setFilters(new InputFilter[]{new InputFilter.LengthFilter(8192)});
        ui.pad(box, 14, 0, 4, 0);
        TextView paste = ui.add(field, ui.label("粘贴", 15, ui.accent, true), 68, M);
        paste.setGravity(Gravity.CENTER);
        paste.setBackground(ui.ripple(0, 16, 0));
        paste.setOnClickListener(v -> {
            box.requestFocus();
            box.selectAll();
            if (!box.onTextContextMenuItem(android.R.id.pasteAsPlainText) || box.length() == 0)
                box.setError("请先复制电脑端的配对链接");
        });
        sheet.dialog.setOnDismissListener(d -> box.setText(""));
        Runnable submit = () -> {
            Wire.Host host;
            try { host = Wire.Host.fromLink(box.getText().toString()); }
            catch (Exception invalid) {
                box.setError("链接无效，请复制完整的 PI 手机端配对链接");
                box.requestFocus();
                box.selectAll();
                return;
            }
            sheet.dialog.dismiss();
            confirmHost(host);
        };
        box.setOnEditorActionListener((v, actionId, event) -> {
            if (actionId != EditorInfo.IME_ACTION_DONE) return false;
            submit.run();
            return true;
        });
        TextView action = ui.add(sheet.body, ui.button("连接电脑", true, submit), M, W);
        ui.margin(action, 8, 0, 8, 0);
        sheet.show();
    }

    private void acceptLink(String link) {
        Wire.Host host;
        try { host = Wire.Host.fromLink(link); }
        catch (Exception invalid) {
            ui.toast("请使用 PI Desktop 生成的 HTTPS 配对链接和 WSS 中继");
            return;
        }
        confirmHost(host);
    }

    private void confirmHost(Wire.Host host) {
        Ui.Sheet sheet = ui.new Sheet("连接「" + host.name + "」？");
        sheet.detail("中继  " + URI.create(host.relay).getHost() + "\n\n配对后，这部手机可以访问电脑上的项目和会话。仅连接你信任的电脑。");
        ui.add(sheet.body, ui.button("确认配对", true, () -> {
            sheet.dialog.dismiss();
            select(host);
        }), M, W);
        sheet.show();
    }

    private void select(Wire.Host host) {
        if (!canLeave() || store == null) return;
        try {
            Wire.Host saved = store.select(host);
            if (saved != selected) use(saved);
            else if (!link.online()) connect();
        }
        catch (Exception e) { ui.toast("无法保存配对信息，请检查系统密钥存储"); }
    }

    private void use(Wire.Host host) {
        use(host, null);
    }

    private void use(Wire.Host host, SessionCache.Snapshot preloaded) {
        tools.reset();
        if (selected != null && host != selected) {
            notificationHost = null;
            MessageService.takeFile();
            MessageService.stop(this);
        }
        leaveChat(true);
        if (relay != null) relay.close();
        relay = null;
        for (Request request : waiting.values()) main.removeCallbacks(request.timeout());
        waiting.clear();
        sessionLru.clear();
        unreadCompleted.clear();
        knownRunning.clear();
        serverCaps = new JSONObject();
        indexRevision = 0;
        cachedIndexEpoch = "";
        lastReadyEpoch = "";
        pickerSession = null;
        query = "";
        project = "";
        index = null;
        link.reset();
        main.removeCallbacks(recoveryTimeout);
        connection = "未连接";
        selected = host;
        startup.select(host);
        if (host == null) { welcome(); return; }
        nav.close();
        if (preloaded != null) {
            hydrateFromCache(preloaded);
        }
        sidebar();
        String restoreFile = preloaded != null ? preloaded.lastFile() : "";
        CachedSession restored = !restoreFile.isEmpty() ? sessionLru.get(restoreFile) : null;
        if (restored != null) {
            currentSessionSeenInIndex = true;
            show(restored.data(), restored.commandDetails());
        } else {
            newChat();
        }
        connect();
        // When switching hosts without preloaded cache, hydrate disk cache asynchronously.
        if (preloaded == null && sessionCache != null) {
            sessionCache.load(host, cached -> {
                if (isDestroyed() || selected != host || cached == null) return;
                hydrateFromCache(cached);
                if (inbox != null) inbox.render();
            });
        }
    }

    private void hydrateFromCache(SessionCache.Snapshot cached) {
        if (cached == null) return;
        if (index == null && cached.index() != null) {
            index = cached.index();
            indexRevision = cached.revision();
            cachedIndexEpoch = cached.epoch();
        }
        if (cached.snapshots() != null) {
            for (Map.Entry<String, JSONObject> entry : cached.snapshots().entrySet()) {
                String file = entry.getKey();
                JSONObject snap = entry.getValue();
                if (file == null || file.isEmpty() || snap == null || sessionLru.containsKey(file)) continue;
                JSONObject summary = findSummary(index, file);
                if (summary == null) summary = obj("file", file);
                Conversation c = new Conversation(summary);
                c.snapshot(snap);
                sessionLru.put(file, new CachedSession(c, new LinkedHashMap<>()));
            }
        }
        if (cached.lastSnapshot() != null && !cached.lastFile().isEmpty()
                && !sessionLru.containsKey(cached.lastFile())) {
            JSONObject summary = findSummary(index, cached.lastFile());
            if (summary == null) summary = obj("file", cached.lastFile());
            Conversation c = new Conversation(summary);
            c.snapshot(cached.lastSnapshot());
            sessionLru.put(cached.lastFile(), new CachedSession(c, new LinkedHashMap<>()));
        }
    }

    private static JSONObject findSummary(JSONObject idx, String file) {
        if (idx == null || file == null || file.isEmpty()) return null;
        JSONArray sessions = Conversation.array(idx, "sessions");
        for (int i = 0; i < sessions.length(); i++) {
            JSONObject s = sessions.optJSONObject(i);
            if (s != null && file.equals(s.optString("file"))) return s;
        }
        return null;
    }

    void devices() {
        if (store == null) {
            if (!previewDemoMode.isEmpty() && selected != null) {
                Ui.Sheet sheet = ui.new Sheet("我的电脑");
                sheet.item("laptop", selected.name, "在线 · 预览模式", true, () -> {});
                sheet.item("usage", "用量统计", "查看电脑端 Token 用量", false, tools::usage);
                sheet.item("update", "应用更新", "当前版本 " + BuildConfig.VERSION_NAME, false, updates::show);
                sheet.show();
            }
            return;
        }
        Ui.Sheet sheet = ui.new Sheet("我的电脑");
        for (Wire.Host host : store.hosts) {
            boolean current = host == selected;
            LinearLayout row = ui.add(sheet.body, ui.row(), M, W);
            uMargin(row, 0, 2, 0, 2);
            if (current) row.setBackground(ui.card(ui.rowSelected, 14, 0));
            LinearLayout button = ui.add(row, ui.row(), 0, W, 1);
            button.setBackground(ui.ripple(0, 14, 0));
            ui.pad(button, 12, 11, 4, 11);
            ui.add(button, ui.icon("laptop", current ? ui.accent : ui.textSecondary, 20), 26, 36);
            ui.gap(button, 12);
            LinearLayout labels = ui.add(button, ui.col(), 0, W, 1);
            ui.add(labels, ui.label(host.name, 15, ui.ink, true), M, W);
            boolean duplicate = store.hosts.stream().anyMatch(other -> host != other && host.name.equals(other.name));
            String detail = duplicate && !host.original.isEmpty() ? host.original : host.note;
            String status = current ? connectionLabel() : host.lastConnected <= 0 ? "已配对" :
                    "上次连接 " + android.text.format.DateUtils.getRelativeTimeSpanString(host.lastConnected);
            TextView state = ui.add(labels, ui.label(status, 12.5f, ui.textSecondary, false), M, W);
            if (!detail.isEmpty()) ui.add(labels, ui.label(detail, 12.5f, ui.muted, false), M, W);
            if (current) {
                deviceStatus = state;
                android.widget.ImageView check = ui.add(button, ui.icon("check", android.graphics.Color.WHITE, 12), 20, 20);
                check.setBackground(ui.circle(ui.ok, 0));
                ui.margin(check, 6, 0, 2, 0);
            }
            button.setOnClickListener(v -> {
                ui.hapticTap(v);
                sheet.dialog.dismiss();
                if (!current) select(host);
            });
            ui.add(row, ui.action("more", "管理 " + host.name, () -> {
                sheet.dialog.dismiss();
                deviceDetails(host);
            }), 44, 44);
        }
        sheet.dialog.setOnDismissListener(d -> deviceStatus = null);
        View sep = ui.add(sheet.body, ui.dividerView(), M, 1);
        ui.margin(sep, 4, 10, 4, 6);
        sheet.item("add", "添加电脑", "扫码或粘贴配对链接", false, this::addComputer);
        if (selected != null) {
            sheet.item("usage", "用量统计", "查看电脑端 Token 与费用", false, tools::usage);
            sheet.item("laptop", tools.powerLabel(), "熄屏在线与防休眠控制", false, tools::power);
            sheet.item("settings", MessageService.active() ? "停止后台同步" : "后台同步与提醒",
                    MessageService.active() ? "正在后台保持连接" : "切出应用后继续接收审批与完成通知",
                    MessageService.active(), this::toggleBackground);
            sheet.item("refresh", "重新连接", "重置当前电脑中继通道", false, this::connect);
        }
        sheet.item("more", "连接帮助", "查看配对步骤与说明", false, this::help);
        sheet.item("update", "应用更新", "当前版本 " + BuildConfig.VERSION_NAME, false, updates::show);
        sheet.show();
    }

    private void uMargin(View v, int l, int t, int r, int b) { ui.margin(v, l, t, r, b); }

    private void toggleBackground() {
        if (MessageService.active()) {
            MessageService.stop(this);
            ui.toast("已停止后台同步");
            return;
        }
        Ui.Sheet sheet = ui.new Sheet("后台同步和提醒");
        sheet.detail("切换到其他应用时继续接收当前电脑的会话消息。有审批请求或任务结束时，通知栏会提醒你，通知中不会显示会话正文。");
        sheet.detail("保持连接会增加耗电量。可以在通知栏停止同步，切换电脑或划掉应用也会停止。");
        ui.add(sheet.body, ui.button("开启后台同步", true, () -> {
            sheet.dialog.dismiss();
            if (android.os.Build.VERSION.SDK_INT >= 33 && !MessageService.allowed(this)) {
                notificationHost = selected;
                requestNotifications.launch(android.Manifest.permission.POST_NOTIFICATIONS);
            } else startBackground();
        }), M, W);
        sheet.show();
    }

    private void notificationPermission(boolean granted) {
        if (notificationHost == null || notificationHost != selected) return;
        notificationHost = null;
        if (granted) startBackground();
        else ui.toast("未开启通知，离开应用后会暂停连接");
    }

    private void startBackground() {
        if (!MessageService.allowed(this)) {
            ui.toast("请先在系统设置中允许 PI Remote 通知");
            return;
        }
        if (!link.online()) { ui.toast("请先连上电脑"); return; }
        MessageService.start(this);
        ui.toast("后台同步已开启");
    }

    private void addComputer() {
        Ui.Sheet sheet = ui.new Sheet("添加电脑");
        sheet.item("扫描二维码", false, this::scan);
        sheet.item("粘贴配对链接", false, this::paste);
        sheet.show();
    }

    private String identity(Wire.Host host) {
        return (host.original.isEmpty() ? "" : "配对时名称   " + host.original + "\n")
                + "中继域名   " + URI.create(host.relay).getHost();
    }

    private void deviceDetails(Wire.Host host) {
        Ui.Sheet sheet = ui.new Sheet("电脑详情");
        sheet.detail(host.name + "\n" + (host.note.isEmpty() ? "" : host.note + "\n") + identity(host));
        sheet.item("编辑信息与重命名", false, () -> editHost(host));
        if (host != selected) sheet.item("切换到这台电脑", false, () -> select(host));
        sheet.item("从本机移除", false, () -> forget(host)).setTextColor(ui.danger);
        sheet.item("返回我的电脑", false, this::devices);
        sheet.dialog.setOnCancelListener(d -> devices());
        sheet.show();
    }

    private EditText hostField(Ui.Sheet sheet, String label, String value, int limit) {
        sheet.detail(label);
        EditText box = ui.add(sheet.body, ui.input(label), M, 52);
        box.setSingleLine();
        box.setFilters(new InputFilter[]{new InputFilter.LengthFilter(limit)});
        box.setText(value);
        box.setBackground(ui.shape(ui.soft, 14, 0));
        ui.pad(box, 14, 0);
        return box;
    }

    private void editHost(Wire.Host host) {
        Ui.Sheet sheet = ui.new Sheet("编辑电脑信息");
        EditText name = hostField(sheet, "显示名称", host.name, 48);
        EditText note = hostField(sheet, "备注", host.note, 120);
        sheet.detail("仅在这部手机上显示。\n" + identity(host));
        if (!host.original.isEmpty()) {
            ui.add(sheet.body, ui.button("使用配对时的名称", false, () -> name.setText(host.original)), M, W);
            ui.gap(sheet.body, 8);
        }
        ui.add(sheet.body, ui.button("保存", true, () -> {
            String text = Wire.Host.clean(name.getText().toString(), 48);
            if (text.isEmpty()) { name.setError("请输入名称"); return; }
            try { store.edit(host, text, note.getText().toString()); }
            catch (Exception e) { ui.toast("保存失败，请重试"); return; }
            sheet.dialog.dismiss();
            if (inbox != null) inbox.render();
            if (chat != null) chat.render(false);
            devices();
        }), M, W);
        sheet.item("取消", false, () -> deviceDetails(host));
        sheet.dialog.setOnCancelListener(d -> deviceDetails(host));
        sheet.show();
    }

    private void forget(Wire.Host host) {
        Ui.Sheet sheet = ui.new Sheet("移除「" + host.name + "」？");
        sheet.detail(identity(host) + (host.note.isEmpty() ? "" : "\n备注   " + host.note));
        sheet.detail("将删除这部手机上该电脑的配对和未发送的草稿。电脑上的会话和任务会保留。需要撤销访问时，请在电脑端停止配对。");
        ui.add(sheet.body, ui.button("确认移除", true, () -> {
            if (host == selected && !canLeave()) return;
            try { store.remove(host); }
            catch (Exception e) { ui.toast("清除配对失败，请重试"); return; }
            sheet.dialog.dismiss();
            if (sessionCache != null) sessionCache.discard(host);
            if (host == selected) use(null);
            drafts.discard(host);
            if (!store.hosts.isEmpty()) devices();
        }), M, W);
        sheet.item("取消", false, () -> deviceDetails(host));
        sheet.dialog.setOnCancelListener(d -> deviceDetails(host));
        sheet.show();
    }

    void connect() {
        if (selected == null) return;
        link.lost();
        if (relay == null) relay = new Relay(selected, this);
        relay.setForeground(foreground);
        relay.setLanAllowed(currentNetworkLan);
        relay.restart();
    }

    boolean usable() { return !previewDemoMode.isEmpty() || link.usable(); }
    boolean connecting() { return previewDemoMode.isEmpty() && (relay == null || relay.connecting()); }
    String connectionLabel() { return !previewDemoMode.isEmpty() ? "在线" : link.recovering() ? "已连接" : connection; }

    @Override public void interrupted(String label) {
        boolean wasOnline = link.online();
        connection = label;
        if (!link.interrupted()) {
            status(label, false);
            return;
        }
        MessageService.connection(false);
        if (wasOnline && foreground) watchRecovery();
    }

    @Override public void alive() {
        if (link.online()) settle();
    }

    @Override public boolean awaitingResults() { return !waiting.isEmpty(); }

    private String currentEpochForCache() {
        String e = relay != null ? relay.currentEpoch() : "";
        return !e.isEmpty() ? e : cachedIndexEpoch;
    }

    @Override public JSONObject helloHints() {
        JSONObject hints = obj("wantIndex", true);
        try {
            String hintEpoch = currentEpochForCache();
            if (indexRevision > 0 && !hintEpoch.isEmpty()) {
                hints.put("indexRevision", indexRevision);
                hints.put("lastEpoch", hintEpoch);
            }
            if (chat != null && !chat.data.isPending()) hints.put("subscribeFile", chat.data.file);
            if (selected != null) {
                JSONObject prefModel = selected.preferredModelJson();
                if (prefModel != null) hints.put("preferredModel", prefModel);
                if (!selected.preferredThinking.isEmpty()) hints.put("preferredThinking", selected.preferredThinking);
            }
            if (relay != null && !relay.currentEpoch().isEmpty() && relay.currentLastSeq() >= 0) {
                hints.put("lastEpoch", relay.currentEpoch());
                hints.put("lastSeq", relay.currentLastSeq());
            }
            if (startup.hasLiveComposer() && relay != null && !relay.currentEpoch().isEmpty()) {
                hints.put("composer", false);
            }
        } catch (JSONException ignored) {}
        return hints;
    }

    @Override public void onConnected(JSONObject capabilities, boolean pipelined, String pipelinedFile, boolean sameEpoch) {
        serverCaps = capabilities != null ? capabilities : new JSONObject();
        if (relay != null && !relay.currentEpoch().isEmpty()) cachedIndexEpoch = relay.currentEpoch();
        if (!pipelined) {
            refresh();
            return;
        }
        // Protocol v3 desktop already pushes index (or unchanged) + subscribe/resync from hello_device.
        if (chat != null && !chat.data.isPending() && !chat.data.file.equals(pipelinedFile)) {
            subscription(chat.data.file, true);
        } else if (link.recovering() && (chat == null || chat.data.isPending()
                || (sameEpoch && chat.data.ready && chat.data.file.equals(pipelinedFile)))) {
            // Fast-resync on the same epoch replays deltas without a fresh session_snapshot, so settle now.
            settle();
        }
    }

    private void watchRecovery() {
        main.removeCallbacks(recoveryTimeout);
        main.postDelayed(recoveryTimeout, Link.RECOVERY_MS);
    }

    private void recoveryTimeout() {
        if (link.online()) settle();
        else status(connection, false);
    }

    private void settle() {
        main.removeCallbacks(recoveryTimeout);
        link.settle();
        renderConnection();
    }

    @Override public void status(String label, boolean ready) {
        if (ready && !link.online() && selected != null && store != null) {
            selected.lastConnected = System.currentTimeMillis();
            store.saveMetadata(main);
        }
        connection = label;
        if (ready) link.connected();
        else {
            main.removeCallbacks(recoveryTimeout);
            link.lost();
            tools.reset();
            // Keep cached rows readable while disconnected; only mark non-ready if never hydrated.
            startup.disconnected(chat);
        }
        MessageService.connection(ready);
        renderConnection();
    }

    private void renderConnection() {
        if (deviceStatus != null) deviceStatus.setText(connectionLabel());
        if (inbox != null) inbox.render();
        if (chat != null) chat.render(false);
    }

    @Override public void refresh() { refresh(false); }

    void forceRefresh() { refresh(true); }

    private void refresh(boolean forceFullIndex) {
        if (relay == null || !link.online()) return;
        JSONObject req = obj("type", "request_index");
        String epoch = currentEpochForCache();
        if (!forceFullIndex && index != null && indexRevision > 0 && !epoch.isEmpty()) {
            try {
                req.put("indexRevision", indexRevision);
                req.put("lastEpoch", epoch);
            } catch (JSONException ignored) {}
        }
        relay.send(req);
        if (chat != null && !chat.data.isPending()) relay.send(obj("type", "subscribe", "file", chat.data.file));
        else if (link.recovering()) settle();
    }

    private void syncIndexUpdate(JSONObject nextIndex) {
        if (nextIndex == null) return;
        JSONArray sessions = Conversation.array(nextIndex, "sessions");
        for (int i = 0; i < sessions.length(); i++) {
            JSONObject v = sessions.optJSONObject(i);
            if (v == null) continue;
            String f = v.optString("file");
            if (f.isEmpty()) continue;
            boolean nowRunning = v.optBoolean("running");
            Boolean wasRunning = knownRunning.put(f, nowRunning);
            if (Boolean.TRUE.equals(wasRunning) && !nowRunning && !isOpen(f)) {
                unreadCompleted.add(f);
            }
        }
        index = nextIndex;
        if (inbox != null) inbox.render();
        startup.index(index);
        if (sessionCache != null && selected != null) {
            sessionCache.scheduleSave(selected, index, indexRevision, currentEpochForCache(), () -> chat != null ? chat.data : null);
        }
        if (chat != null) {
            chat.badge();
            if (chat.data.start != null || chat.data.isPending()) return;
            boolean found = false;
            for (int i = 0; i < sessions.length(); i++) {
                JSONObject v = sessions.optJSONObject(i);
                if (v == null || !v.optString("file").equals(chat.data.file)) continue;
                found = true;
                currentSessionSeenInIndex = true;
                String title = v.optString("title");
                boolean running = v.optBoolean("running", chat.data.running);
                if (running != chat.data.running || (!title.isEmpty() && !title.equals(chat.data.title))) {
                    if (!title.isEmpty()) chat.data.title = title;
                    chat.data.running = running;
                    chat.render(false);
                }
                break;
            }
            if (!found && currentSessionSeenInIndex) {
                String deletedFile = chat.data.file;
                sessionLru.remove(deletedFile);
                unreadCompleted.remove(deletedFile);
                knownRunning.remove(deletedFile);
                currentSessionSeenInIndex = false;
                if (!chat.busy() && pickerSession == null) {
                    ui.toast("当前会话已在电脑端删除，已切换到新会话");
                    newChat();
                } else {
                    chat.data.issue = "当前会话已在电脑端删除";
                    chat.render(false);
                    ui.toast("当前会话已在电脑端删除");
                }
            }
        }
    }

    @Override public void receive(JSONObject payload) {
        String file = payload.optString("file");
        switch (payload.optString("type")) {
            case "device_ready" -> {
                String readyEpoch = payload.optString("epoch");
                boolean sameEpoch = !readyEpoch.isEmpty() && readyEpoch.equals(lastReadyEpoch);
                if (!readyEpoch.isEmpty()) lastReadyEpoch = readyEpoch;
                tools.update(payload.optJSONObject("screen"));
                startup.connected(payload.optJSONObject("composer"), sameEpoch);
            }
            case "screen_state" -> tools.update(payload.optJSONObject("screen"));
            case "agent_status", "automation_result" -> {
                String notice = payload.optString("alert", payload.optString("title") + " " + payload.optString("status"));
                if (!file.isEmpty() && !isOpen(file)) {
                    unreadCompleted.add(file);
                    if (chat != null) chat.badge();
                    if (inbox != null) inbox.render();
                }
                if (!notice.trim().isEmpty()) {
                    if (foreground) ui.toast(notice);
                    else MessageService.notifyUser("settled", file);
                }
            }
            case "phone_notice" -> {
                String kind = payload.optString("kind");
                if ("settled".equals(kind) && !file.isEmpty() && !isOpen(file)) {
                    unreadCompleted.add(file);
                    if (chat != null) chat.badge();
                    if (inbox != null) inbox.render();
                }
                if (!foreground) MessageService.notifyUser(kind, file);
            }
            case "session_index" -> {
                JSONObject idx = payload.optJSONObject("index");
                indexRevision = payload.optInt("revision", idx != null ? idx.optInt("revision", indexRevision) : indexRevision);
                syncIndexUpdate(idx);
            }
            case "session_index_unchanged" -> {
                indexRevision = payload.optInt("revision", indexRevision);
                if (index != null) startup.index(index);
            }
            case "session_index_delta" -> {
                if (index == null) {
                    if (relay != null && link.online()) relay.send(obj("type", "request_index"));
                    break;
                }
                indexRevision = payload.optInt("revision", indexRevision);
                syncIndexUpdate(SessionCache.applyIndexDelta(index, payload));
            }
            case "session_snapshot" -> {
                if (chat != null && chat.data.file.equals(file)) {
                    if (payload.optJSONObject("bundle") == null && Conversation.isMissingSession(payload)) {
                        sessionLru.remove(file);
                        if (chat.data.isEmptyDraft() && !chat.data.recoveredMissing) {
                            chat.data.recoveredMissing = true;
                            startup.recoverMissing(chat, null, null);
                            if (link.recovering()) settle();
                            break;
                        }
                        if (relay != null && link.online()) relay.send(obj("type", "request_index"));
                    }
                    chat.snapshot(payload);
                    if (link.recovering()) settle();
                    if (sessionCache != null && selected != null && index != null && chat.data.ready) {
                        sessionCache.scheduleSave(selected, index, indexRevision, currentEpochForCache(), () -> chat != null ? chat.data : null);
                    }
                }
            }
            case "session_ready" -> {
                if (chat != null && chat.data.file.equals(file)) {
                    chat.sessionReady(payload);
                    if (link.recovering()) settle();
                }
            }
            case "session_settings" -> {
                if (chat != null && chat.data.file.equals(file)) {
                    chat.data.applySettings(payload.optJSONObject("settings"));
                    chat.render(false);
                }
            }
            case "session_meta_update" -> {
                String nextTitle = payload.optString("title");
                if (!nextTitle.isEmpty() && index != null && !file.isEmpty()) {
                    JSONObject summary = findSummary(index, file);
                    if (summary != null) {
                        try {
                            JSONObject updated = new JSONObject(summary.toString());
                            updated.put("title", nextTitle);
                            index = SessionCache.applyIndexDelta(index, obj("upserts", new JSONArray().put(updated)));
                            if (inbox != null) inbox.render();
                        } catch (JSONException ignored) {}
                    }
                }
                if (chat != null && chat.data.file.equals(file)) {
                    chat.metaUpdate(payload);
                }
            }
            case "events" -> {
                if (chat != null && chat.data.file.equals(file)) chat.events(Conversation.array(payload, "events"));
            }
            case "command_result" -> {
                complete(payload.optString("localId"), payload.optJSONObject("response"), false);
            }
        }
    }

    @Override public void sendFailed(String id) { complete(id, null, true); }

    private void expire(String id) {
        Request request = waiting.get(id);
        if (request == null) return;
        if (!foreground || link.recovering()) main.postDelayed(request.timeout(), TIMEOUT_RECHECK_MS);
        else sendFailed(id);
    }

    private void complete(String id, JSONObject result, boolean timeout) {
        Request request = waiting.remove(id);
        if (request == null) return;
        main.removeCallbacks(request.timeout());
        if (request.inlineRead() || result != null && result.optBoolean("success")) {
            request.callback().accept(result);
            return;
        }
        if (!timeout && !request.retriedMissing() && result != null && Conversation.isMissingSession(result)
                && chat != null && !request.file().isEmpty() && chat.data.isEmptyDraft()
                && (chat.data.file.equals(request.file()) || request.file().equals(chat.data.recoveredFromFile))) {
            sessionLru.remove(request.file());
            boolean canReplay = request.command() != null && !request.command().has("uploadId");
            if (chat.data.ready && !chat.data.isPending() && !chat.data.file.equals(request.file())) {
                if (canReplay) {
                    claim(chat.data);
                    sendCommand(chat.data.file, request.command(), request.callback(), false, true);
                    return;
                }
            } else if (!chat.data.recoveredMissing) {
                chat.data.recoveredMissing = true;
                if (canReplay) {
                    Chat targetChat = chat;
                    startup.recoverMissing(targetChat,
                            () -> {
                                if (chat != targetChat) { request.callback().accept(null); return; }
                                claim(targetChat.data);
                                sendCommand(targetChat.data.file, request.command(), request.callback(), false, true);
                            },
                            () -> request.callback().accept(null));
                    return;
                }
                startup.recoverMissing(chat, null, null);
                ui.toast("会话已重新准备，请重试发送附件");
                request.callback().accept(null);
                return;
            } else if (canReplay && chat.data.isPending() && chat.data.start != null && !chat.data.start.waiting()) {
                Chat targetChat = chat;
                targetChat.data.start.enqueue(
                        () -> {
                            if (chat != targetChat) { request.callback().accept(null); return; }
                            claim(targetChat.data);
                            sendCommand(targetChat.data.file, request.command(), request.callback(), false, true);
                        },
                        () -> request.callback().accept(null));
                return;
            }
        }
        ui.toast(timeout ? "未收到电脑确认，请先刷新会话再决定是否重发"
                : result == null ? "电脑未返回结果" : result.optString("error", "操作没有完成"));
        request.callback().accept(null);
        if (timeout) refresh();
    }

    void command(String file, JSONObject command, Consumer<JSONObject> callback) {
        sendCommand(file, command, callback, false);
    }

    void queryUsage(String range, Consumer<JSONObject> callback) {
        sendCommand("", obj("type", "usage_summary", "range", range), callback, true);
    }

    void fileCommand(JSONObject command, Consumer<JSONObject> callback) {
        sendCommand("", command, callback, true);
    }

    void composerTools(String file, Consumer<JSONObject> callback) {
        sendCommand(file, obj("type", "composer_tools"), callback, true);
    }

    void commandDetails(String file, JSONArray refs, Consumer<JSONObject> callback) {
        sendCommand(file, obj("type", "command_details", "refs", refs), callback, true);
    }

    void uploadCommand(String file, JSONObject command, Consumer<JSONObject> callback) {
        sendCommand(file, command, callback, true);
    }

    private void sendCommand(String file, JSONObject command, Consumer<JSONObject> callback, boolean inlineRead) {
        sendCommand(file, command, callback, inlineRead, false);
    }

    private void sendCommand(String file, JSONObject command, Consumer<JSONObject> callback, boolean inlineRead, boolean retriedMissing) {
        if (link.recovering()) {
            link.defer(() -> sendCommand(file, command, callback, inlineRead, retriedMissing));
            return;
        }
        String id = UUID.randomUUID().toString();
        if (!link.online() || relay == null || !relay.send(obj("type", "command", "file", file,
                "command", command, "localId", id))) {
            if (!inlineRead) ui.toast("请等待电脑重新连接");
            callback.accept(null);
            return;
        }
        Runnable timeout = () -> expire(id);
        waiting.put(id, new Request(file, command, callback, timeout, inlineRead, retriedMissing));
        String type = command.optString("type");
        main.postDelayed(timeout, "command_details".equals(type) || "set_screen_mode".equals(type) ? 12000 : 45000);
    }

    private String leaveChat(boolean unsubscribe) {
        if (chat == null) return "";
        tools.close();
        waiting.values().removeIf(request -> {
            if (request.inlineRead()) main.removeCallbacks(request.timeout());
            return request.inlineRead();
        });
        String file = chat.data.file;
        // Save real conversations into the in-memory LRU cache for 0ms A -> B -> A switching!
        if (!chat.data.isPending() && chat.data.ready) {
            sessionLru.put(file, new CachedSession(chat.data, chat.commandDetailsCache()));
        }
        drafts.prune(selected, chat.data.draftKey());
        if (unsubscribe && !chat.data.isPending()) subscription(file, false);
        chat.dispose();
        chat = null;
        currentSessionSeenInIndex = false;
        return file;
    }

    private void newChat() {
        if (chat != null && chat.data.start != null) return;
        if (!canLeave()) return;
        Conversation data = startup.page();
        leaveChat(true);
        drafts.resume(selected, data.file);
        show(data, null);
    }

    void newChatFromHere() {
        nav.close();
        newChat();
        if (chat != null) {
            startup.prepare(chat);
            chat.inputFocus();
        }
    }

    List<String> projects() { return startup.projects(); }
    Chat currentChat() { return chat; }

    void cacheComposer(JSONObject value) {
        if (selected == null) return;
        selected.composer = value;
        if (store != null) store.saveMetadata(main);
    }

    void saveHostMetadata() {
        if (selected != null && store != null) store.saveMetadata(main);
    }

    void migrateDraft(String fromKey, String toKey) {
        if (selected != null) drafts.move(selected, fromKey, toKey);
    }

    void rememberModelPreference(String provider, String modelId, String thinkingLevel, Conversation source) {
        if (selected == null) return;
        if (provider != null && !provider.isEmpty() && modelId != null && !modelId.isEmpty()) {
            selected.preferredProvider = Wire.Host.clean(provider, 120);
            selected.preferredModelId = Wire.Host.clean(modelId, 160);
        }
        if (thinkingLevel != null && !thinkingLevel.isEmpty()) {
            selected.preferredThinking = Wire.Host.clean(thinkingLevel, 64);
        }
        startup.rememberPreference(selected, source);
    }

    void claim(Conversation data) {
        if (data.start == null) return;
        drafts.move(selected, data.draftKey(), data.file);
        data.start = null;
    }

    void retarget(Conversation data, JSONObject summary) {
        String oldFile = data.file;
        String nextFile = summary.optString("file");
        drafts.move(selected, oldFile, nextFile);
        data.created(summary);
        JSONObject snapshot = summary.optJSONObject("snapshot");
        if (snapshot != null && data.file.equals(snapshot.optString("file"))) {
            subscription(oldFile, false);
            chat.snapshot(snapshot);
            if (inbox != null) inbox.render();
            return;
        }
        data.ready = false;
        chat.watchLoad();
        switchWatch(oldFile, data.file);
        chat.render(false);
        if (inbox != null) inbox.render();
    }

    void subscription(String file, boolean subscribe) {
        if (relay != null && file != null && !file.isEmpty())
            relay.send(obj("type", subscribe ? "subscribe" : "unsubscribe", "file", file));
    }

    private void switchWatch(String fromFile, String toFile) {
        if (relay == null) return;
        boolean hasFrom = fromFile != null && !fromFile.isEmpty() && !Conversation.isPending(fromFile);
        if (hasFrom && serverCaps.optBoolean("switchWatch")) {
            relay.send(obj("type", "switch_watch", "fromFile", fromFile, "toFile", toFile));
        } else {
            if (hasFrom) subscription(fromFile, false);
            subscription(toFile, true);
        }
    }

    boolean isUnread(String file) { return file != null && unreadCompleted.contains(file); }

    boolean badge() {
        if (updates.announced() || !unreadCompleted.isEmpty()) return true;
        JSONArray sessions = Conversation.array(index, "sessions");
        for (int i = 0; i < sessions.length(); i++) {
            JSONObject item = sessions.optJSONObject(i);
            if (item != null && item.optBoolean("attention") && !isOpen(item.optString("file"))) return true;
        }
        return false;
    }

    String openFile() { return chat == null ? "" : chat.data.file; }
    boolean isOpen(String file) { return openFile().equals(file); }

    void open(JSONObject summary) {
        String targetFile = summary == null ? "" : summary.optString("file");
        if (!targetFile.isEmpty() && isOpen(targetFile)) { nav.close(); return; }
        if (!canLeave()) return;
        if (targetFile.isEmpty()) { ui.toast("未找到会话"); return; }
        nav.close();
        unreadCompleted.remove(targetFile);
        boolean atomic = serverCaps.optBoolean("switchWatch");
        String prevFile = leaveChat(!atomic);
        currentSessionSeenInIndex = true;
        CachedSession cached = sessionLru.get(targetFile);
        Conversation data;
        LinkedHashMap<String, JSONObject> cmdCache = null;
        if (cached != null) {
            data = cached.data();
            cmdCache = cached.commandDetails();
            String latestTitle = summary.optString("title");
            if (!latestTitle.isEmpty()) data.title = latestTitle;
            if (summary.has("running")) data.running = summary.optBoolean("running", data.running);
        } else {
            data = new Conversation(summary);
        }
        show(data, cmdCache);
        JSONObject snapshot = summary.optJSONObject("snapshot");
        if (snapshot != null && data.file.equals(snapshot.optString("file"))) {
            if (atomic && !prevFile.isEmpty() && !Conversation.isPending(prevFile)) subscription(prevFile, false);
            chat.snapshot(snapshot);
        } else {
            if (atomic) switchWatch(prevFile, data.file);
            else subscription(data.file, true);
        }
    }

    private void show(Conversation data, LinkedHashMap<String, JSONObject> cmdCache) {
        if (chat != null) leaveChat(true);
        chat = new Chat(this, data, drafts.forSession(selected, data.draftKey()), cmdCache);
        replace(chat.layout);
        chat.render(true);
        if (inbox != null) inbox.render();
    }

    boolean current(Chat page) { return chat == page; }

    void filterProject() {
        Ui.Sheet sheet = ui.new Sheet("筛选项目");
        List<String> entries = projects();
        entries.add(0, "");
        for (String path : entries) {
            sheet.item(path.isEmpty() ? "全部项目" : basename(path) + "\n" + path, path.equals(project), () -> {
                project = path;
                inbox.render();
            });
        }
        sheet.show();
    }

    void pickAttachments(String kind) {
        if (chat == null) return;
        pickerSession = chat.draftState;
        try {
            switch (kind) {
                case "camera" -> cameraAccess.launch(android.Manifest.permission.CAMERA);
                case "photos" -> choosePhoto.launch("image/*");
                default -> chooseFiles.launch(new String[]{"*/*"});
            }
            WindowInsetsCompat insets = ViewCompat.getRootWindowInsets(root);
            resumeTyping = insets != null && insets.isVisible(WindowInsetsCompat.Type.ime());
        } catch (ActivityNotFoundException error) {
            pickerSession = null;
            ui.toast("系统没有可用的文件选择器");
        }
    }

    private Uri captureUri(File photo) {
        return FileProvider.getUriForFile(this, getPackageName() + ".captures", photo);
    }

    private void takePhoto() {
        try {
            File dir = new File(getCacheDir(), "captures");
            dir.mkdirs();
            capture = File.createTempFile("photo-", ".jpg", dir);
            camera.launch(captureUri(capture));
        } catch (Exception error) {
            if (capture != null) capture.delete();
            capture = null;
            pickerSession = null;
            ui.toast("无法打开相机，请从照片中选择");
        }
    }

    @Override public void onWindowFocusChanged(boolean focused) {
        super.onWindowFocusChanged(focused);
        if (!focused || !resumeTyping || pickerSession != null) return;
        resumeTyping = false;
        if (chat != null) chat.inputFocus();
    }

    void saveAs(String name, String mediaType, Consumer<Uri> result) {
        saveResult = result;
        Intent create = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                .addCategory(Intent.CATEGORY_OPENABLE)
                .setType(mediaType.isEmpty() ? "application/octet-stream" : mediaType)
                .putExtra(Intent.EXTRA_TITLE, name);
        try { saveDocument.launch(create); }
        catch (ActivityNotFoundException e) {
            ui.toast("未找到系统文件选择器");
            finishSave(null);
        }
    }

    private void finishSave(Uri uri) {
        Consumer<Uri> callback = saveResult;
        saveResult = null;
        if (callback != null) callback.accept(uri);
    }

    private void picked(List<Uri> uris, boolean photos, File temporary) {
        if (chat != null && chat.draftState == pickerSession && !uris.isEmpty())
            chat.attach(uris, photos, temporary);
        else if (temporary != null) temporary.delete();
        pickerSession = null;
    }

    static String basename(String path) {
        String normalized = path.replace('\\', '/').replaceAll("/+$", "");
        return normalized.substring(normalized.lastIndexOf('/') + 1);
    }
}
