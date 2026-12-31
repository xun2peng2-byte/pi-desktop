package cn.pidesktop.remote;

import android.content.Context;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.res.Configuration;
import android.net.Uri;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputFilter;
import android.text.InputType;
import android.text.method.PasswordTransformationMethod;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.view.inputmethod.EditorInfo;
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

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.net.URI;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;
import static cn.pidesktop.remote.Wire.obj;

public final class MainActivity extends ComponentActivity implements Relay.Listener {
    final Handler main = new Handler(Looper.getMainLooper());
    private record Request(Consumer<JSONObject> callback, Runnable timeout, boolean inlineRead) {}
    private final Map<String, Request> waiting = new LinkedHashMap<>();
    private Consumer<Uri> saveResult;
    private final Drafts drafts = new Drafts();
    private Drafts.Draft pickerSession;
    private Wire.Host notificationHost;
    private TextView deviceStatus;
    private File capture;
    private HostStore store;
    private Navigator nav;
    private LinearLayout root;
    private Relay relay;
    private Inbox inbox;
    private Chat chat;
    final RemoteTools tools = new RemoteTools(this);
    final AppUpdates updates = new AppUpdates(this);
    final ActivityResultLauncher<Intent> installAccess = registerForActivityResult(
            new ActivityResultContracts.StartActivityForResult(), result -> updates.permissionReturned());
    private static final int TIMEOUT_RECHECK_MS = 5000;
    private boolean stopped, foreground, creating, resumeTyping;
    private final Link link = new Link();
    private final Runnable recoveryTimeout = this::recoveryTimeout;
    private final Runnable suspend = this::suspendIfNeeded;
    private void suspendIfNeeded() {
        if (!foreground && relay != null) {
            if (MessageService.active()) {
                main.postDelayed(suspend, 45000);
                return;
            }
            relay.pause();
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
        store = new HostStore(this);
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
        if (store.active != null) use(store.active);
        else welcome();
    }

    @Override protected void onStart() {
        super.onStart();
        foreground = true;
        main.removeCallbacks(suspend);
        updates.start();
        if (stopped) resumeConnection();
        stopped = false;
    }

    private void resumeConnection() {
        if (selected == null || relay == null) return;
        if (link.online()) {
            link.verify();
            relay.probe();
        } else {
            interrupted(connection);
            relay.restart();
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
        if (!"cn.pidesktop.remote.SHOW_REQUEST".equals(intent.getAction())) return;
        String file = MessageService.takeFile();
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
        main.removeCallbacks(recoveryTimeout);
        updates.stop(!hasPendingInput() && waiting.isEmpty() && link.idle() && saveResult == null);
        main.postDelayed(suspend, 45000);
        super.onStop();
    }

    @Override protected void onDestroy() {
        tools.close();
        finishSave(null);
        MessageService.stop(this);
        main.removeCallbacksAndMessages(null);
        if (relay != null) relay.close();
        if (chat != null) chat.dispose();
        drafts.clear();
        super.onDestroy();
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        boolean before = ui.dark;
        theme();
        if (before != ui.dark && (chat == null || !chat.busy())) {
            if (chat != null) {
                Conversation data = chat.data;
                leaveChat();
                chat = new Chat(this, data, drafts.forSession(selected, data.file));
                replace(chat.layout);
                chat.render(true);
                sidebar();
                refresh();
            } else welcome();
        } else {
            nav.arrange(config);
            if (chat != null) chat.resize(config);
        }
    }

    private void theme() {
        ui = new Ui(this);
        root.setBackgroundColor(ui.bg);
        WindowCompat.getInsetsController(getWindow(), root).setAppearanceLightStatusBars(!ui.dark);
        WindowCompat.getInsetsController(getWindow(), root).setAppearanceLightNavigationBars(!ui.dark);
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
        ui.pad(page, 26, 18, 26, 22);
        scroll.addView(page, new ScrollView.LayoutParams(M, W));
        LinearLayout brand = ui.add(page, ui.row(), M, W);
        brand.setGravity(Gravity.CENTER);
        var logo = ui.add(brand, ui.icon("pi", ui.bg, 24), 34, 34);
        logo.setBackground(ui.shape(ui.ink, 10, 0));
        ui.gap(brand, 10);
        ui.add(brand, ui.label("PI Remote", 20, ui.ink, true), W, 38);
        ui.stretch(page);
        ui.gap(page, 14);
        ui.add(page, ui.illustration(), M, 210);
        ui.gap(page, 16);
        TextView title = ui.add(page, ui.text("连接你的电脑", 29, ui.ink, true), M, W);
        title.setGravity(Gravity.CENTER);
        title.setLetterSpacing(-.025f);
        ui.gap(page, 12);
        TextView subtitle = ui.add(page, ui.text("在手机上接着对话、查看进度和处理审批。\n任务会在你的电脑上运行。", 15, ui.muted, false), M, W);
        subtitle.setGravity(Gravity.CENTER);
        subtitle.setLineSpacing(ui.dp(5), 1);
        ui.stretch(page);
        ui.gap(page, 28);
        if (store.needsReset()) {
            TextView error = ui.add(page, ui.text("无法解锁本机保存的配对信息。清除本机记录后可以重新扫码。", 14, ui.danger, false), M, W);
            ui.pad(error, 2, 12);
            ui.add(page, ui.button("清除本机配对记录", true, () -> {
                try { store.reset(); welcome(); } catch (Exception e) { ui.toast("清除失败，请检查系统密钥存储"); }
            }), M, W);
        } else {
            if (!store.hosts.isEmpty()) {
                ui.add(page, ui.button("我的电脑", true, this::devices), M, W);
                ui.gap(page, 10);
            }
            ui.add(page, ui.button("扫描二维码", true, this::scan), M, W);
            ui.gap(page, 10);
            ui.add(page, ui.button("粘贴配对链接", false, this::paste), M, W);
            LinearLayout links = ui.add(page, ui.row(), W, 50);
            TextView help = ui.add(links, ui.label("在哪里找到二维码？", 14, ui.muted, false), W, M);
            help.setGravity(Gravity.CENTER);
            help.setOnClickListener(v -> help());
            ui.add(links, ui.label("   ·   ", 14, ui.muted, false), W, M);
            ui.add(links, ui.label("应用更新", 14, ui.muted, false), W, M).setOnClickListener(v -> updates.show());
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
        if (!canLeave()) return;
        try {
            Wire.Host saved = store.select(host);
            if (saved != selected) use(saved);
            else if (!link.online()) connect();
        }
        catch (Exception e) { ui.toast("无法保存配对信息，请检查系统密钥存储"); }
    }

    private void use(Wire.Host host) {
        tools.reset();
        if (selected != null && host != selected) {
            notificationHost = null;
            MessageService.takeFile();
            MessageService.stop(this);
        }
        leaveChat();
        if (relay != null) relay.close();
        relay = null;
        for (Request request : waiting.values()) main.removeCallbacks(request.timeout());
        waiting.clear();
        pickerSession = null;
        query = "";
        project = "";
        index = null;
        link.reset();
        main.removeCallbacks(recoveryTimeout);
        creating = false;
        connection = "未连接";
        selected = host;
        if (host == null) { welcome(); return; }
        nav.close();
        sidebar();
        newChat(host.project);
        connect();
    }

    void devices() {
        Ui.Sheet sheet = ui.new Sheet("我的电脑");
        for (Wire.Host host : store.hosts) {
            boolean current = host == selected;
            LinearLayout row = ui.add(sheet.body, ui.row(), M, W);
            if (current) row.setBackground(ui.shape(ui.tint, 18, 0));
            LinearLayout button = ui.add(row, ui.row(), 0, W, 1);
            button.setBackground(ui.ripple(0, 18, 0));
            ui.pad(button, 12, 12, 4, 12);
            ui.add(button, ui.icon("computer", current ? ui.accent : ui.muted, 22), 30, 38);
            ui.gap(button, 10);
            LinearLayout labels = ui.add(button, ui.col(), 0, W, 1);
            ui.add(labels, ui.label(host.name, 16, ui.ink, true), M, W);
            boolean duplicate = store.hosts.stream().anyMatch(other -> host != other && host.name.equals(other.name));
            String detail = duplicate && !host.original.isEmpty() ? host.original : host.note;
            String status = current ? connectionLabel() : host.lastConnected <= 0 ? "已配对" :
                    "上次连接 " + android.text.format.DateUtils.getRelativeTimeSpanString(host.lastConnected);
            TextView state = ui.add(labels, ui.label(status, 13, ui.muted, false), M, W);
            if (!detail.isEmpty()) ui.add(labels, ui.label(detail, 13, ui.muted, false), M, W);
            if (current) {
                deviceStatus = state;
                ui.add(button, ui.icon("check", ui.accent, 17), 22, 42);
            }
            button.setOnClickListener(v -> {
                sheet.dialog.dismiss();
                if (!current) select(host);
            });
            ui.add(row, ui.action("more", "管理 " + host.name, () -> {
                sheet.dialog.dismiss();
                deviceDetails(host);
            }), 48, 48);
        }
        sheet.dialog.setOnDismissListener(d -> deviceStatus = null);
        ui.gap(sheet.body, 6);
        sheet.item("添加电脑", false, this::addComputer);
        if (selected != null) {
            sheet.item("用量统计", false, tools::usage);
            sheet.item(tools.powerLabel(), false, tools::power);
            sheet.item(MessageService.active() ? "停止后台同步" : "开启后台同步和提醒", false, this::toggleBackground);
            sheet.item("重新连接", false, this::connect);
        }
        sheet.item("连接帮助", false, this::help);
        sheet.item("应用更新   ·   " + BuildConfig.VERSION_NAME, false, updates::show);
        sheet.show();
    }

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
        // Requested by the user, so show the progress.
        link.lost();
        if (relay == null) relay = new Relay(selected, this);
        relay.restart();
    }

    /** Usable includes a short automatic recovery, when commands wait instead of failing. */
    boolean usable() { return link.usable(); }

    String connectionLabel() { return link.recovering() ? "已连接" : connection; }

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
        if (ready && !link.online() && selected != null) {
            selected.lastConnected = System.currentTimeMillis();
            try { store.save(); } catch (Exception e) { ui.toast("无法保存上次连接时间"); }
        }
        connection = label;
        if (ready) link.connected();
        else {
            main.removeCallbacks(recoveryTimeout);
            link.lost();
            tools.reset();
            if (chat != null) chat.data.ready = false;
        }
        MessageService.connection(ready);
        renderConnection();
    }

    private void renderConnection() {
        if (deviceStatus != null) deviceStatus.setText(connectionLabel());
        if (inbox != null) inbox.render();
        if (chat != null) chat.render(false);
    }

    @Override public void refresh() {
        if (relay == null || !link.online()) return;
        relay.send(obj("type", "request_index"));
        if (chat != null && !chat.data.isPending()) relay.send(obj("type", "subscribe", "file", chat.data.file));
        // An open session accepts commands only once its snapshot confirms the subscription.
        else if (link.recovering()) settle();
    }

    @Override public void receive(JSONObject payload) {
        String file = payload.optString("file");
        switch (payload.optString("type")) {
            case "device_ready", "screen_state" -> tools.update(payload.optJSONObject("screen"));
            case "agent_status", "automation_result" -> {
                String notice = payload.optString("alert", payload.optString("title") + " " + payload.optString("status"));
                if (!notice.trim().isEmpty()) {
                    if (foreground) ui.toast(notice);
                    else MessageService.notifyUser("settled", file);
                }
            }
            case "phone_notice" -> {
                if (!foreground) MessageService.notifyUser(payload.optString("kind"), file);
            }
            case "session_index" -> {
                index = payload.optJSONObject("index");
                if (inbox != null) inbox.render();
                if (chat != null) {
                    if (chat.data.isPending() && !chat.data.creating && !listed(chat.data.cwd)) chat.data.cwd = "";
                    chat.badge();
                    if (chat.data.isPending()) { chat.render(false); return; }
                    JSONArray sessions = Conversation.array(index, "sessions");
                    for (int i = 0; i < sessions.length(); i++) {
                        JSONObject v = sessions.optJSONObject(i);
                        if (v == null || !v.optString("file").equals(chat.data.file)) continue;
                        String title = v.optString("title");
                        boolean running = v.optBoolean("running", chat.data.running);
                        if (running != chat.data.running || (!title.isEmpty() && !title.equals(chat.data.title))) {
                            if (!title.isEmpty()) chat.data.title = title;
                            chat.data.running = running;
                            chat.render(false);
                        }
                        break;
                    }
                }
            }
            case "session_snapshot" -> {
                if (chat != null && chat.data.file.equals(file)) {
                    chat.snapshot(payload);
                    if (link.recovering()) settle();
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

    @Override public void sendFailed(String id) {
        complete(id, null, true);
    }

    // Timers also run out while the app is frozen. The result may still arrive on return.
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
        // Background thumbnails report their own errors in place. A failed
        // read must not re-subscribe the chat or interrupt message delivery.
        if (request.inlineRead() || result != null && result.optBoolean("success")) {
            request.callback().accept(result);
            return;
        }
        ui.toast(timeout ? "未收到电脑确认，请先刷新会话再决定是否重发"
                : result == null ? "电脑未返回结果" : result.optString("error", "操作没有完成"));
        request.callback().accept(null);
        if (timeout) refresh();
    }

    void command(String file, JSONObject command, Consumer<JSONObject> callback) {
        sendCommand(file, command, callback, false);
    }

    /** Read aggregate usage for this computer. The panel handles errors without resubscribing the chat. */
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
        if (link.recovering()) {
            link.defer(() -> sendCommand(file, command, callback, inlineRead));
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
        waiting.put(id, new Request(callback, timeout, inlineRead));
        String type = command.optString("type");
        main.postDelayed(timeout, "command_details".equals(type) || "set_screen_mode".equals(type) ? 12000 : 45000);
    }

    private void leaveChat() {
        if (chat == null) return;
        tools.close();
        waiting.values().removeIf(request -> {
            if (request.inlineRead()) main.removeCallbacks(request.timeout());
            return request.inlineRead();
        });
        String file = chat.data.file;
        drafts.prune(selected, file);
        if (relay != null && !chat.data.isPending()) relay.send(obj("type", "unsubscribe", "file", file));
        chat.dispose();
        chat = null;
    }

    /** Starts on an empty page. Nothing is created on the computer yet. */
    void newChat(String cwd) {
        if (chat != null && chat.data.isPending() && !chat.data.creating) return;
        if (!canLeave()) return;
        Conversation data = Conversation.pending(listed(cwd) ? cwd : "");
        leaveChat();
        // Reuse input left behind on an earlier new page.
        drafts.resume(selected, data.file);
        show(data);
    }

    void newChatFromHere() {
        nav.close();
        newChat(chat == null ? selected.project : chat.data.cwd);
        if (chat != null) chat.inputFocus();
    }

    /** The computer only accepts projects from its own list. Unknown until the index arrives. */
    private boolean listed(String cwd) { return index == null || projects().contains(cwd); }

    List<String> projects() {
        JSONArray list = Conversation.array(index, "projects");
        ArrayList<String> entries = new ArrayList<>();
        for (int i = 0; i < list.length(); i++) {
            String path = list.optString(i);
            if (!path.isEmpty() && !entries.contains(path)) entries.add(path);
        }
        return entries;
    }

    void rememberProject(String cwd) {
        if (selected.project.equals(cwd)) return;
        selected.project = cwd;
        try { store.save(); } catch (Exception e) { android.util.Log.w("PI Remote", "Default project not saved", e); }
    }

    /** Something outside the open page is waiting for the user. */
    boolean badge() {
        if (updates.announced()) return true;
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
        if (summary != null && isOpen(summary.optString("file"))) { nav.close(); return; }
        if (!canLeave()) return;
        if (summary == null || summary.optString("file").isEmpty()) { ui.toast("未找到会话"); return; }
        nav.close();
        Conversation data = new Conversation(summary);
        show(data);
        if (relay != null) relay.send(obj("type", "subscribe", "file", data.file));
    }

    private void show(Conversation data) {
        leaveChat();
        if (!data.cwd.isEmpty()) rememberProject(data.cwd);
        chat = new Chat(this, data, drafts.forSession(selected, data.file));
        replace(chat.layout);
        chat.render(true);
        inbox.render();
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

    boolean createSession(Conversation data) {
        if (creating) { ui.toast("正在新建另一个会话，请稍候"); return false; }
        creating = data.creating = true;
        data.issue = "";
        command("", obj("type", "new_session", "cwd", data.cwd), result -> {
            creating = data.creating = false;
            JSONObject summary = result == null ? null : result.optJSONObject("data");
            if (summary == null || summary.optString("file").isEmpty()) {
                data.issue = "新建未完成，请重试\n如果侧栏中已出现新会话，请直接打开";
                if (showing(data)) chat.startFailed();
            } else sessionCreated(data, summary);
        });
        return true;
    }

    private boolean showing(Conversation data) { return chat != null && chat.data == data; }

    // Input entered while waiting follows the session, even if the user already left the page.
    private void sessionCreated(Conversation data, JSONObject summary) {
        String pending = data.file;
        data.created(summary);
        drafts.move(selected, pending, data.file);
        if (!showing(data)) return;
        chat.watchLoad();
        chat.render(false);
        // If offline, the reconnect refresh subscribes instead.
        if (relay != null) relay.send(obj("type", "subscribe", "file", data.file));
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

    // Coming back from the camera or a picker continues the input where it was left.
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
