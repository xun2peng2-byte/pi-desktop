package cn.pidesktop.remote;

import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.net.Uri;
import android.os.Build;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;

import java.io.File;
import java.io.FileInputStream;
import java.lang.ref.WeakReference;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;

import static cn.pidesktop.remote.Ui.*;

/** Coordinates update checks and installation. Only background installs require idle input. */
final class AppUpdates {
    static final ExecutorService IO = Executors.newSingleThreadExecutor();
    private static final long STARTUP_CHECK_DELAY_MS = 6000L;
    private static WeakReference<MainActivity> active = new WeakReference<>(null);
    private static volatile boolean idle = true;
    private static volatile boolean readyLoaded;
    private static volatile boolean periodicJobScheduled;
    private static volatile UpdateFeed cachedReady;
    private final MainActivity a;
    private TextView banner, status, primary, permission;
    private static final boolean PREVIEW = "preview".equals(BuildConfig.BUILD_TYPE);
    private boolean busy, continueInstall;
    private String message = "";
    private final Runnable delayedAutoCheck = this::runDelayedAutoCheck;

    private void runDelayedAutoCheck() {
        if (visible() == a && automatic(a) && !busy && !continueInstall) run(false, false);
    }

    AppUpdates(MainActivity a) { this.a = a; }

    static MainActivity visible() { return active.get(); }

    static SharedPreferences prefs(Context context) {
        return context.getSharedPreferences("app_updates", Context.MODE_PRIVATE);
    }

    static File apk(Context context) { return new File(context.getCacheDir(), "pi-update.apk"); }

    static UpdateFeed ready(Context context) {
        if (PREVIEW) return null;
        if (readyLoaded) return cachedReady;
        return refreshReadyCache(context);
    }

    /** Fast non-blocking UI-thread read of the in-memory cached release state (zero prefs/JSON/stat I/O). */
    static UpdateFeed readyCached() {
        return PREVIEW ? null : cachedReady;
    }

    private static UpdateFeed refreshReadyCache(Context context) {
        if (PREVIEW) {
            cachedReady = null;
            readyLoaded = true;
            return null;
        }
        UpdateFeed result = null;
        String json = prefs(context).getString("ready", "");
        if (!json.isEmpty()) {
            try {
                UpdateFeed release = UpdateFeed.parse(json);
                if (release.newer(BuildConfig.VERSION_CODE, Build.VERSION.SDK_INT)
                        && apk(context).length() == release.size()) result = release;
            } catch (Exception ignored) { /* check again */ }
        }
        cachedReady = result;
        readyLoaded = true;
        return result;
    }

    private static void setReadyCache(UpdateFeed release) {
        cachedReady = release;
        readyLoaded = true;
    }

    static boolean automatic(Context context) { return !PREVIEW && prefs(context).getBoolean("automatic", true); }

    static boolean canInstallInBackground(Context context, UpdateFeed release) {
        return Build.VERSION.SDK_INT >= 31 && idle && automatic(context)
                && prefs(context).getInt("confirm", 0) != release.code()
                && context.getPackageManager().canRequestPackageInstalls();
    }

    // Serialized with installs and JobScheduler checks. Never trust cached metadata alone.
    static UpdateFeed check(Context context, boolean force) throws Exception {
        if (PREVIEW) return null;
        SharedPreferences prefs = prefs(context);
        File file = apk(context);
        UpdateFeed cached = ready(context);
        long age = System.currentTimeMillis() - prefs.getLong("last", 0);
        if (!force && prefs.getInt("installed", 0) == BuildConfig.VERSION_CODE
                && age >= 0 && age < TimeUnit.MINUTES.toMillis(30)
                && (cached != null || !prefs.contains("ready"))) return cached;
        if (cached == null) file.delete();
        String json = UpdateFeed.latest();
        UpdateFeed release = UpdateFeed.parse(json);
        SharedPreferences.Editor next = prefs.edit().putInt("installed", BuildConfig.VERSION_CODE)
                .putLong("last", System.currentTimeMillis());
        if (!release.newer(BuildConfig.VERSION_CODE, Build.VERSION.SDK_INT)) {
            next.remove("ready").apply();
            file.delete();
            setReadyCache(null);
            return null;
        }
        if (release.equals(cached)) {
            try (FileInputStream in = new FileInputStream(file)) {
                release.verify(in, null);
                UpdateInstaller.validate(context, file, release);
                next.apply();
                setReadyCache(release);
                return release;
            } catch (Exception damaged) { file.delete(); setReadyCache(null); }
        }
        File temp = new File(context.getCacheDir(), "pi-update-tmp.apk");
        try {
            release.download(temp);
            UpdateInstaller.validate(context, temp, release);
            java.nio.file.Files.move(temp.toPath(), file.toPath(), java.nio.file.StandardCopyOption.ATOMIC_MOVE);
            next.putString("ready", json).apply();
            setReadyCache(release);
            return release;
        } finally { temp.delete(); }
    }

    void start() {
        idle = false;
        active = new WeakReference<>(a);
        // Hydrate ready cache and schedule periodic JobScheduler off the UI thread (once per process).
        if (!PREVIEW && (!periodicJobScheduled || !readyLoaded)) {
            final Context app = a.getApplicationContext();
            final boolean needSchedule = !periodicJobScheduled;
            final boolean needReady = !readyLoaded;
            if (needSchedule) periodicJobScheduled = true;
            IO.execute(() -> {
                if (needSchedule) UpdateJob.schedule(app, false);
                if (needReady) {
                    refreshReadyCache(app);
                    a.main.post(() -> { if (!a.isDestroyed()) refresh(); });
                }
            });
        }
        if (readyLoaded || PREVIEW) refresh();
        // Delay automatic update check so cold-start HTTPS never competes with Relay WebSocket handshake.
        a.main.removeCallbacks(delayedAutoCheck);
        if (!PREVIEW) a.main.postDelayed(delayedAutoCheck, STARTUP_CHECK_DELAY_MS);
    }

    void stop(boolean safe) {
        if (visible() != a) return;
        a.main.removeCallbacks(delayedAutoCheck);
        active.clear();
        idle = safe && !MessageService.active() && !continueInstall;
        UpdateFeed release = readyCached();
        if (release != null && canInstallInBackground(a, release)) {
            final Context app = a.getApplicationContext();
            IO.execute(() -> UpdateJob.schedule(app, true));
        }
    }

    boolean hasUpdate() { return readyCached() != null; }

    boolean announced() { return hasUpdate() || (banner != null && banner.getVisibility() == View.VISIBLE); }

    void addBanner(LinearLayout root, int index) {
        banner = a.ui.label("", 13.5f, a.ui.accentChipText, true);
        root.addView(banner, index, new LinearLayout.LayoutParams(M, a.ui.dp(40)));
        banner.setGravity(Gravity.CENTER);
        banner.setBackground(a.ui.ripple(a.ui.accentTint, 14, a.ui.accentBorder));
        a.ui.margin(banner, 16, 6, 16, 4);
        banner.setOnClickListener(v -> show());
        refresh();
    }

    /** Opens the ChatGPT-styled update sheet and lets the user check or install updates. */
    void show() {
        Ui ui = a.ui;
        Ui.Sheet sheet = ui.new Sheet("应用更新");
        sheet.detail("PI Remote · 当前版本 " + BuildConfig.VERSION_NAME);
        if (PREVIEW) {
            sheet.detail("预览版与正式版可以同时安装，配对数据相互独立。此版本请手动安装新预览包。");
            sheet.show();
            return;
        }
        status = sheet.detail("");
        primary = ui.add(sheet.body, ui.button("", true, () -> {
            if (ready(a) == null) run(true, false);
            else if (!a.getPackageManager().canRequestPackageInstalls()) settings(true);
            else run(false, true);
        }), M, W);
        ui.gap(sheet.body, 14);

        // Styled pill toggle row matching the ChatGPT bottom-sheet toggle pattern
        boolean[] enabledState = {automatic(a)};
        LinearLayout toggleRow = ui.add(sheet.body, ui.row(), M, W);
        toggleRow.setMinimumHeight(ui.dp(52));
        toggleRow.setBackground(ui.ripple(0, 14, 0));
        ui.pad(toggleRow, 12, 8);
        LinearLayout textCol = ui.add(toggleRow, ui.col(), 0, W, 1);
        ui.add(textCol, ui.text("自动更新", 15, ui.ink, true), M, W);
        ui.gap(textCol, 2);
        ui.add(textCol, ui.text("后台自动检查并预下载新版本", 12.5f, ui.textSecondary, false), M, W);
        ui.gap(toggleRow, 12);

        FrameLayout track = new FrameLayout(a);
        View thumb = new View(a);
        thumb.setBackground(ui.circle(Color.WHITE, 0));
        thumb.setElevation(ui.dp(1));
        FrameLayout.LayoutParams tlp = new FrameLayout.LayoutParams(ui.dp(20), ui.dp(20), Gravity.CENTER_VERTICAL | Gravity.START);
        track.addView(thumb, tlp);
        toggleRow.addView(track, new LinearLayout.LayoutParams(ui.dp(44), ui.dp(24)));

        Runnable syncToggle = () -> {
            boolean on = enabledState[0];
            track.setBackground(ui.pill(on ? ui.ok : (ui.dark ? 0xFF4A4A4A : 0xFFD4D4D4), 0));
            thumb.animate().translationX(on ? ui.dp(22) : ui.dp(2)).setDuration(150).start();
        };
        track.setBackground(ui.pill(enabledState[0] ? ui.ok : (ui.dark ? 0xFF4A4A4A : 0xFFD4D4D4), 0));
        thumb.setTranslationX(enabledState[0] ? ui.dp(22) : ui.dp(2));
        toggleRow.setOnClickListener(v -> {
            ui.hapticTap(v);
            enabledState[0] = !enabledState[0];
            syncToggle.run();
            prefs(a).edit().putBoolean("automatic", enabledState[0]).apply();
            periodicJobScheduled = true;
            final Context app = a.getApplicationContext();
            IO.execute(() -> UpdateJob.schedule(app, false));
            if (enabledState[0]) run(true, false);
            refresh();
        });

        permission = sheet.item("允许 PI Remote 安装更新", false, () -> settings(false));
        sheet.detail(Build.VERSION.SDK_INT >= 31
                ? "自动检查并下载新版本。允许安装后，应用会在退到后台、没有草稿和同步任务时尝试更新。部分系统仍需确认。"
                : "自动检查并下载新版本。安装时请按系统提示确认，原有配对会保留。");
        sheet.dialog.setOnDismissListener(d -> status = primary = permission = null);
        refresh();
        sheet.show();
    }

    private void settings(boolean install) {
        continueInstall = install;
        try {
            a.installAccess.launch(new Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                    Uri.parse("package:" + a.getPackageName())));
        } catch (RuntimeException missing) {
            continueInstall = false;
            a.ui.toast("请在设置中允许 PI Remote 安装未知应用");
        }
    }

    void permissionReturned() {
        boolean install = continueInstall;
        continueInstall = false;
        if (install && a.getPackageManager().canRequestPackageInstalls()) run(false, true);
        else refresh();
    }

    private void run(boolean manual, boolean install) {
        if (busy) return;
        busy = true;
        message = install ? "正在验证并安装，完成后应用会关闭…" : "正在检查更新…";
        refresh();
        Context context = a.getApplicationContext();
        IO.execute(() -> {
            String result;
            try {
                if (install) {
                    UpdateFeed release = ready(context);
                    if (release == null) throw new java.io.IOException();
                    UpdateInstaller.install(context, apk(context), release, true);
                    result = "已提交安装，请按系统提示继续。";
                } else {
                    result = check(context, manual) == null ? "已是最新版本" : "";
                }
            } catch (Exception error) {
                if (install) {
                    prefs(context).edit().remove("ready").apply();
                    setReadyCache(null);
                }
                result = install ? "无法安装，请重新检查更新。" : manual ? "检查或验证失败，请检查网络后重试。" : "";
            }
            String text = result;
            a.main.post(() -> {
                if (a.isDestroyed()) return;
                busy = false;
                message = text;
                refresh();
                UpdateFeed release = readyCached();
                if (!install && release != null && canInstallInBackground(a, release)) UpdateJob.schedule(a, true);
            });
        });
    }

    void installStopped(String reason) {
        message = reason;
        a.ui.toast(reason);
        refresh();
    }

    void refresh() {
        UpdateFeed release = readyCached();
        if (banner != null) {
            banner.setVisibility(release == null ? View.GONE : View.VISIBLE);
            if (release != null) banner.setText(a.getString(R.string.update_ready, release.version()));
        }
        a.onUpdateStateChanged();
        if (status == null) return;
        boolean allowed = a.getPackageManager().canRequestPackageInstalls();
        boolean auto = automatic(a);
        String detail = release == null ? (message.isEmpty() ? "可随时检查新版本" : message)
                : "新版本 " + release.version() + " · " + (release.size() + 1023) / 1024 + " KB · 已验证\n"
                + release.notes() + "\n安装会关闭应用，未发送的内容会丢失，已有配对会保留。";
        status.setText(busy ? message : detail);
        primary.setText(release == null ? "检查更新" : allowed ? "立即更新" : "允许安装并更新");
        a.ui.enable(primary, !busy);
        permission.setVisibility(auto && !allowed && Build.VERSION.SDK_INT >= 31 ? View.VISIBLE : View.GONE);
    }
}
