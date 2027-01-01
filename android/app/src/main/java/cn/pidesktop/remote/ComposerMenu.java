package cn.pidesktop.remote;

import android.graphics.Rect;
import android.graphics.Typeface;
import android.os.Build;
import android.os.SystemClock;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.PopupWindow;
import android.widget.ScrollView;
import android.widget.TextView;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;

/**
 * Composer menus and grouped Model/Kernel bottom sheet with Antigravity official login status.
 */
final class ComposerMenu {
    enum Kind { ADD, PROJECT, PERMISSION, MODEL, EFFORT }
    private static final int WIDTH = 232, WIDE = 272, MAX_HEIGHT = 300, MIN_HEIGHT = 108, REOPEN_GUARD_MS = 300;
    static final boolean BACK_CALLBACK = Build.VERSION.SDK_INT >= 36;
    private final MainActivity a;
    private final Chat chat;
    private final Ui ui;
    private final View anchor;
    private final PopupWindow popup;
    private final LinearLayout body;
    private final ScrollView scroll;
    final Kind kind;
    private Runnable previous;
    private long closedAt;
    private boolean homeIdle;
    private OnBackInvokedCallback backCallback;
    private final Runnable resize = this::position;
    private final View.OnLayoutChangeListener layout = (v, l, t, r, b, ol, ot, or, ob) -> position();

    ComposerMenu(MainActivity activity, Chat owner, View anchor, Kind kind) {
        this.kind = kind;
        a = activity;
        chat = owner;
        ui = a.ui;
        this.anchor = anchor;
        scroll = new ScrollView(a);
        scroll.setBackground(ui.shape(ui.bg, 20, ui.line));
        scroll.setClipToOutline(true);
        body = ui.col();
        ui.pad(body, 6, 6);
        scroll.addView(body, new ScrollView.LayoutParams(M, W));
        popup = new PopupWindow(scroll, W, W, false);
        popup.setBackgroundDrawable(new android.graphics.drawable.ColorDrawable(0));
        popup.setOutsideTouchable(true);
        popup.setElevation(ui.dp(14));
        popup.setOnDismissListener(() -> {
            closedAt = SystemClock.uptimeMillis();
            if (BACK_CALLBACK && backCallback != null)
                a.getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
            backCallback = null;
            chat.layout.removeOnLayoutChangeListener(layout);
            a.main.removeCallbacks(resize);
        });
    }

    /** Grouped kernel/model picker bottom sheet with Antigravity login badge and quick search. */
    static void openModelSheet(MainActivity a, Chat chat) {
        Ui ui = a.ui;
        Conversation data = chat.data;
        Ui.Sheet sheet = ui.new Sheet("选择模型");
        LinearLayout body = sheet.body;
        ui.pad(body, 6, 0);

        List<JSONObject> allModels = new ArrayList<>();
        Set<String> dedupe = new HashSet<>();
        boolean hasAgy = false, hasCodex = false, hasPi = false;
        for (int i = 0; i < data.models.length(); i++) {
            JSONObject m = data.models.optJSONObject(i);
            if (m == null || m.optString("id").isEmpty() || m.optString("provider").isEmpty()) continue;
            String key = m.optString("provider") + "/" + m.optString("id");
            if (!dedupe.add(key)) continue;
            allModels.add(m);
            String k = kernelBucket(m.optString("provider"));
            if ("agy".equals(k)) hasAgy = true;
            else if ("codex".equals(k)) hasCodex = true;
            else hasPi = true;
        }

        String activeProvider = data.model.optString("provider");
        String activeId = data.model.optString("id");
        String defaultBucket = kernelBucket(activeProvider);
        if (allModels.isEmpty() || ("agy".equals(defaultBucket) && !hasAgy)
                || ("codex".equals(defaultBucket) && !hasCodex) || ("pi".equals(defaultBucket) && !hasPi)) {
            defaultBucket = hasAgy ? "agy" : hasCodex ? "codex" : hasPi ? "pi" : "all";
        }
        final String[] selectedTab = new String[]{defaultBucket};
        final String[] filter = new String[]{""};

        // Antigravity official login status banner or selectionError warning
        JSONObject googleKernel = data.kernels != null ? data.kernels.optJSONObject("google") : null;
        if (!data.selectionError.isEmpty() || googleKernel != null) {
            boolean err = !data.selectionError.isEmpty()
                    || (googleKernel != null && !googleKernel.optString("error").isEmpty());
            boolean connected = googleKernel != null && googleKernel.optBoolean("connected");
            String msg = !data.selectionError.isEmpty() ? data.selectionError
                    : err ? "Antigravity 官方登录异常 · " + googleKernel.optString("error")
                    : connected ? "Antigravity 官方登录 · 已连接"
                    : (googleKernel != null && !googleKernel.optBoolean("installed", true))
                    ? "电脑未检测到 Antigravity CLI" : "Antigravity 官方登录 · 未登录";
            TextView banner = ui.add(body, ui.text(msg, 13, err ? ui.warn : connected ? ui.accent : ui.muted, true), M, W);
            banner.setBackground(ui.shape(err ? ui.warningSurface : connected ? ui.tint : ui.soft, 14, 0));
            ui.pad(banner, 12, 10);
            ui.margin(banner, 6, 2, 6, 10);
        }

        // Kernel segmented tabs when more than one kernel has models
        int kernelCount = (hasAgy ? 1 : 0) + (hasCodex ? 1 : 0) + (hasPi ? 1 : 0);
        LinearLayout tabBar = null;
        List<String> tabKeys = new ArrayList<>();
        List<String> tabLabels = new ArrayList<>();
        if (kernelCount > 1) {
            if (hasAgy) { tabKeys.add("agy"); tabLabels.add("Antigravity"); }
            if (hasCodex) { tabKeys.add("codex"); tabLabels.add("Codex"); }
            if (hasPi) { tabKeys.add("pi"); tabLabels.add("Pi"); }
            tabKeys.add("all"); tabLabels.add("全部");
            tabBar = ui.add(body, ui.row(), M, W);
            tabBar.setBackground(ui.shape(ui.soft, 16, 0));
            ui.pad(tabBar, 3, 3);
            ui.margin(tabBar, 6, 0, 6, 10);
        }

        // Optional quick search when model list is long
        if (allModels.size() > 8) {
            LinearLayout searchBox = ui.add(body, ui.row(), M, 42);
            searchBox.setBackground(ui.shape(ui.soft, 14, 0));
            ui.pad(searchBox, 12, 0);
            ui.margin(searchBox, 6, 0, 6, 10);
            ui.add(searchBox, ui.icon("search", ui.muted, 16), 18, 20);
            ui.gap(searchBox, 8);
            EditText query = ui.add(searchBox, ui.input("筛选模型"), 0, M, 1);
            query.setSingleLine(true);
            query.setTextSize(14);
            // Listener attached after list container is created below.
            searchBox.setTag(query);
        }

        LinearLayout listBox = ui.add(body, ui.col(), M, W);
        final LinearLayout finalTabBar = tabBar;
        Runnable renderList = () -> {
            listBox.removeAllViews();
            if (chat.isCodex() && ("codex".equals(selectedTab[0]) || "all".equals(selectedTab[0]))) {
                LinearLayout speed = ui.add(listBox, ui.row(), M, 46);
                ui.pad(speed, 12, 0);
                speed.setBackground(ui.ripple(data.fastMode ? ui.tint : ui.soft, 14, 0));
                ui.margin(speed, 6, 0, 6, 8);
                ui.add(speed, ui.icon("fast", data.fastMode ? ui.accent : ui.muted, 18), 22, 22);
                ui.gap(speed, 10);
                ui.add(speed, ui.label(chat.speedLabel(), 14, data.fastMode ? ui.accent : ui.ink, true), 0, W, 1);
                boolean fastOk = data.model.optBoolean("fastAvailable");
                ui.enable(speed, fastOk);
                speed.setOnClickListener(v -> {
                    sheet.dialog.dismiss();
                    if (a.current(chat)) chat.setFast(!data.fastMode);
                });
            }
            if (chat.isAcp() && data.swarmModeSupported && ("agy".equals(selectedTab[0]) || "all".equals(selectedTab[0]))) {
                LinearLayout swarmRow = ui.add(listBox, ui.row(), M, 48);
                ui.pad(swarmRow, 12, 0);
                swarmRow.setBackground(ui.ripple(data.swarmMode ? ui.tint : ui.soft, 14, data.swarmMode ? ui.accentLine : 0));
                ui.margin(swarmRow, 6, 0, 6, 8);
                ui.add(swarmRow, ui.icon("swarm", data.swarmMode ? ui.accent : ui.muted, 18), 22, 22);
                ui.gap(swarmRow, 10);
                ui.add(swarmRow, ui.label("蜂群模式", 14.5f, data.swarmMode ? ui.accent : ui.ink, true), 0, W, 1);
                TextView statusPill = ui.add(swarmRow, ui.label(data.swarmMode ? "已开启" : "关闭", 11.5f,
                        data.swarmMode ? ui.accent : ui.muted, true), W, W);
                statusPill.setBackground(ui.shape(data.swarmMode ? ui.tint : ui.neutralPill, 10,
                        data.swarmMode ? ui.accentLine : 0));
                ui.pad(statusPill, 8, 3);
                ui.enable(swarmRow, chat.available() || chat.unstarted());
                swarmRow.setOnClickListener(v -> {
                    sheet.dialog.dismiss();
                    if (a.current(chat)) chat.setSwarm(!data.swarmMode);
                });
            }
            String q = filter[0].toLowerCase(Locale.ROOT).trim();
            int shown = 0;
            for (boolean currentFirst : new boolean[]{true, false}) {
                for (JSONObject m : allModels) {
                    String provider = m.optString("provider"), id = m.optString("id");
                    String bucket = kernelBucket(provider);
                    if (!"all".equals(selectedTab[0]) && !selectedTab[0].equals(bucket)) continue;
                    boolean active = activeProvider.equals(provider) && activeId.equals(id);
                    if (active != currentFirst) continue;
                    String name = m.optString("displayName", m.optString("name", id));
                    String source = providerLabel(provider, data);
                    if (!q.isEmpty() && !(name + " " + id + " " + source).toLowerCase(Locale.ROOT).contains(q)) continue;
                    shown++;
                    LinearLayout row = ui.add(listBox, ui.row(), M, W);
                    ui.pad(row, 14, 10);
                    row.setMinimumHeight(ui.dp(50));
                    row.setBackground(ui.ripple(active ? ui.tint : 0, 14, 0));
                    LinearLayout labels = ui.add(row, ui.col(), 0, W, 1);
                    ui.add(labels, ui.text(name, 15, active ? ui.accent : ui.ink, active), M, W);
                    String sub = source + (!name.equals(id) ? "  ·  " + id : "");
                    ui.gap(labels, 2);
                    ui.add(labels, ui.label(sub, 12, ui.muted, false), M, W);
                    if (active) ui.add(row, ui.icon("check", ui.accent, 17), 22, 24);
                    row.setOnClickListener(v -> {
                        sheet.dialog.dismiss();
                        if (!active && a.current(chat))
                            chat.change(Wire.obj("type", "set_model", "provider", provider, "modelId", id));
                    });
                }
            }
            if (shown == 0) {
                String empty = !q.isEmpty() ? "没有匹配的模型"
                        : !data.issue.isEmpty() ? data.issue
                        : data.ready ? "请先在电脑端登录模型服务。" : a.connectionLabel();
                TextView h = ui.add(listBox, ui.text(empty, 13, ui.muted, false), M, W);
                ui.pad(h, 14, 12);
            } else {
                TextView note = ui.add(listBox, ui.text("切换到其他内核会在同一项目新建会话，原会话保留。", 12, ui.muted, false), M, W);
                ui.pad(note, 14, 10);
            }
        };

        if (finalTabBar != null) {
            for (int i = 0; i < tabKeys.size(); i++) {
                String key = tabKeys.get(i);
                TextView tab = ui.add(finalTabBar, ui.label(tabLabels.get(i), 13, ui.muted, false), 0, 38, 1);
                tab.setGravity(Gravity.CENTER);
                styleTab(ui, tab, key.equals(selectedTab[0]));
                tab.setOnClickListener(v -> {
                    selectedTab[0] = key;
                    for (int n = 0; n < finalTabBar.getChildCount(); n++) {
                        styleTab(ui, (TextView) finalTabBar.getChildAt(n), tabKeys.get(n).equals(key));
                    }
                    renderList.run();
                });
            }
        }

        for (int i = 0; i < body.getChildCount(); i++) {
            if (body.getChildAt(i).getTag() instanceof EditText query) {
                query.addTextChangedListener(new TextWatcher() {
                    @Override public void beforeTextChanged(CharSequence s, int st, int c, int af) {}
                    @Override public void onTextChanged(CharSequence s, int st, int b, int c) {}
                    @Override public void afterTextChanged(Editable s) { filter[0] = s.toString(); renderList.run(); }
                });
            }
        }

        renderList.run();
        sheet.show();
    }

    private static void styleTab(Ui ui, TextView tab, boolean active) {
        tab.setSelected(active);
        tab.setBackground(ui.ripple(active ? ui.bg : 0, 13, 0));
        tab.setTextColor(active ? ui.accent : ui.muted);
        tab.setTypeface(Typeface.create(active ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
    }

    private static String kernelBucket(String provider) {
        return switch (provider) {
            case "antigravity-acp" -> "agy";
            case "codex-app-server", "codex" -> "codex";
            default -> "pi";
        };
    }

    private static String providerLabel(String provider, Conversation data) {
        return switch (provider) {
            case "codex-app-server" -> "Codex";
            case "antigravity-acp" -> "Antigravity";
            default -> data.providers.optString(provider, provider);
        };
    }

    private void position() {
        if (!a.current(chat) || !anchor.isAttachedToWindow()) { close(); return; }
        Rect frame = new Rect();
        anchor.getWindowVisibleDisplayFrame(frame);
        int[] xy = new int[2];
        anchor.getLocationOnScreen(xy);
        int gap = ui.dp(8);
        int width = Math.min(ui.dp(kind == Kind.PERMISSION || kind == Kind.MODEL || kind == Kind.PROJECT ? WIDE : WIDTH), frame.width() - 2 * gap);
        int available = Math.max(ui.dp(MIN_HEIGHT), Math.min(ui.dp(MAX_HEIGHT), xy[1] - frame.top - 2 * gap));
        scroll.measure(View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
                View.MeasureSpec.makeMeasureSpec(available, View.MeasureSpec.AT_MOST));
        int height = scroll.getMeasuredHeight();
        int x = Math.max(frame.left + gap, Math.min(xy[0], frame.right - width - gap));
        int y = Math.max(frame.top + gap, xy[1] - height - gap);
        if (popup.isShowing()) popup.update(x, y, width, height);
        else {
            popup.setWidth(width);
            popup.setHeight(height);
            popup.showAtLocation(anchor, Gravity.TOP | Gravity.START, x, y);
        }
    }

    void close() { popup.dismiss(); }

    private LinearLayout row(String icon, String name, boolean active, boolean enabled, Runnable tap) {
        LinearLayout row = ui.add(body, ui.row(), M, 46);
        ui.pad(row, 12, 0);
        row.setBackground(ui.ripple(active ? ui.tint : 0, 14, 0));
        ui.add(row, ui.icon(icon, active ? ui.accent : ui.ink, 20), 24, 24);
        ui.gap(row, 12);
        ui.add(row, ui.label(name, 15, active ? ui.accent : ui.ink, active), 0, W, 1);
        if (active) ui.add(row, ui.icon("check", ui.accent, 16), 20, 24);
        row.setSelected(active);
        row.setOnClickListener(v -> tap.run());
        ui.enable(row, enabled);
        return row;
    }

    private void item(String icon, String name, boolean active, boolean enabled, Runnable tap) {
        row(icon, name, active, enabled, () -> {
            close();
            if (a.current(chat) && (chat.available() || chat.unstarted())) tap.run();
            else ui.toast("会话状态已变化，请稍后重试");
        });
    }

    void open() {
        chat.layout.addOnLayoutChangeListener(layout);
        showPage();
        if (BACK_CALLBACK && popup.isShowing()) {
            backCallback = this::back;
            a.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_OVERLAY, backCallback);
        }
    }

    void refresh() {
        if (kind == Kind.ADD && previous != null) tools();
        else if (previous == null) showPage();
    }

    private void showPage() {
        switch (kind) {
            case PERMISSION -> permissions();
            case MODEL -> { close(); openModelSheet(a, chat); }
            case EFFORT -> levels();
            case PROJECT -> projects();
            default -> home();
        }
    }

    boolean showing() { return popup.isShowing(); }
    boolean justClosed() { return SystemClock.uptimeMillis() - closedAt < REOPEN_GUARD_MS; }

    void back() {
        if (previous != null) previous.run();
        else close();
    }

    private void page(Runnable back) {
        previous = back;
        body.removeAllViews();
        scroll.scrollTo(0, 0);
    }

    private void permissions() {
        page(null);
        Conversation data = chat.data;
        boolean hasCachedAcp = chat.isAcp() && data.acpModes.length() > 0;
        if (!data.ready && !hasCachedAcp) {
            hint(data.issue.isEmpty() ? "会话权限由电脑确认" : data.issue);
            position();
            return;
        }
        if (data.fullAccess) {
            hint("完全权限已开启，对这台电脑的所有项目生效。");
            if (data.fullAccessSupported)
                choice("关闭完全权限", "恢复各会话原来的权限", false, ui.ink, () -> finish(() -> chat.fullAccess(false)));
            else hint("请在电脑的「设置 → 工作环境」中关闭。");
            position();
            return;
        }
        if (chat.isCodex()) {
            for (String mode : new String[]{"read-only", "workspace-write", "danger-full-access"}) mode(mode, mode);
        } else if (chat.isAcp()) {
            for (int i = 0; i < data.acpModes.length(); i++) {
                JSONObject row = data.acpModes.optJSONObject(i);
                if (row != null) mode(row.optString("id"), row.optString("name", row.optString("id")));
            }
        }
        if (data.fullAccessSupported)
            choice("完全权限", "所有项目生效，高危操作也不再确认", false, ui.danger, () -> confirm("开启完全权限？",
                    "「" + a.selected.name + "」上所有项目的 AI 都可直接执行命令、联网、读写项目外文件、调用工具和修改数据库，高危操作也不再询问。"
                            + "计划模式和数据源只读保护仍然有效，可随时关闭。",
                    "开启完全权限", () -> chat.fullAccess(true)));
        else if (data.ready) hint("更新电脑端 PI Desktop 后，可在这里开启完全权限。");
        position();
    }

    private void mode(String mode, String name) {
        String label = Conversation.permissionLabel(mode, name);
        boolean active = chat.data.permission.equals(mode);
        choice(label, Conversation.permissionHint(mode), active, active ? ui.accent : ui.ink, () -> {
            if (active) close();
            else if (Conversation.elevated(mode)) confirm("切换为「" + label + "」？", "这个模式可能允许直接修改文件、执行命令和联网。",
                    "确认切换", () -> chat.permission(mode));
            else finish(() -> chat.permission(mode));
        });
    }

    private void confirm(String title, String detail, String action, Runnable apply) {
        page(this::permissions);
        row("back", title, false, true, this::permissions);
        hint(detail);
        choice(action, "", false, ui.danger, () -> finish(apply));
        position();
    }

    private void finish(Runnable apply) {
        close();
        if (a.current(chat)) apply.run();
    }

    private void choice(String name, String detail, boolean active, int color, Runnable tap) {
        LinearLayout row = ui.add(body, ui.row(), M, W);
        ui.pad(row, 12, 8);
        row.setMinimumHeight(ui.dp(46));
        row.setBackground(ui.ripple(active ? ui.tint : 0, 14, 0));
        LinearLayout labels = ui.add(row, ui.col(), 0, W, 1);
        ui.add(labels, ui.text(name, 15, color, active), M, W);
        if (!detail.isEmpty()) {
            ui.gap(labels, 2);
            ui.add(labels, ui.text(detail, 12, ui.muted, false), M, W);
        }
        if (active) ui.add(row, ui.icon("check", ui.accent, 16), 20, 24);
        row.setSelected(active);
        row.setOnClickListener(v -> tap.run());
    }

    private void levels() {
        page(null);
        for (int i = 0; i < chat.data.levels.length(); i++) {
            String level = chat.data.levels.optString(i);
            boolean active = level.equals(chat.data.effort);
            choice(Chat.levelLabel(level), "", active, active ? ui.accent : ui.ink, () -> finish(() -> {
                if (!active) chat.change(Wire.obj("type", "set_thinking_level", "level", level));
            }));
        }
        position();
    }

    void sync() {
        if (kind == Kind.ADD && previous == null && canPick()) {
            if (homeIdle != chat.available()) home();
            return;
        }
        if (!chat.available()) close();
    }

    private boolean canPick() {
        return a.current(chat) && (chat.unstarted() || a.usable() && chat.data.ready && !chat.busy());
    }

    private void picker(String icon, String name, String source) {
        boolean enabled = canPick() && chat.draftState.attachments.size() < Attachment.MAX_COUNT
                && (!source.equals("files") || chat.unstarted() || chat.data.fileUploads);
        row(icon, name, false, enabled, () -> {
            close();
            if (canPick()) a.pickAttachments(source);
            else ui.toast("会话状态已变化，请稍后重试");
        });
    }

    private void home() {
        page(null);
        Conversation data = chat.data;
        boolean fresh = chat.unstarted();
        homeIdle = chat.available();
        if (!canPick()) hint("请等待电脑连接并同步会话");
        else if (chat.draftState.attachments.size() >= Attachment.MAX_COUNT) hint("附件已满 " + Attachment.MAX_COUNT + " 个");
        else if (data.running && !data.steerAttachments) hint("当前电脑端需等本轮结束后才能发送附件");
        else if (!fresh && (!data.fileUploads || !data.planSupported || !data.composerTools)) hint("部分功能需更新电脑端");
        picker("camera", "拍照", "camera");
        picker("photo", "照片", "photos");
        picker("document", "文件", "files");
        item("plan", "计划模式", data.planMode, fresh ? a.usable() : homeIdle && data.planSupported, () -> chat.whenReady(chat::togglePlan));
        if (chat.isAcp() && data.swarmModeSupported) {
            item("swarm", "蜂群模式", data.swarmMode, fresh ? a.usable() : homeIdle && data.swarmModeSupported, () -> chat.whenReady(chat::toggleSwarm));
        }
        LinearLayout more = row("plugin", "插件与技能", false, fresh ? a.usable() : homeIdle && data.composerTools, this::tools);
        ui.add(more, ui.icon("right", ui.muted, 16), 20, 24);
        position();
    }

    private void projects() {
        page(null);
        List<String> entries = a.projects();
        if (entries.isEmpty()) hint(a.usable() ? "请在电脑上打开项目" : a.connectionLabel());
        for (String path : entries) {
            boolean active = path.equals(chat.data.cwd);
            choice(MainActivity.basename(path), path, active, active ? ui.accent : ui.ink,
                    () -> finish(() -> a.startup.choose(chat, path)));
        }
        position();
    }

    private void tools() {
        page(this::home);
        row("back", "插件与技能", false, true, this::home);
        TextView state = hint(chat.data.issue.isEmpty() ? "正在读取…" : chat.data.issue);
        position();
        if (!chat.data.ready) return;
        chat.catalog(result -> {
            if (!popup.isShowing() || !state.isAttachedToWindow() || !a.current(chat)) return;
            JSONArray choices = Conversation.array(result == null ? null : result.optJSONObject("data"), "tools");
            if (result == null || !result.optBoolean("success")) state.setText("加载失败，请返回后重试");
            else if (choices.length() == 0) state.setText("当前会话没有可用插件或技能");
            else {
                body.removeView(state);
                for (int i = 0; i < choices.length(); i++) {
                    JSONObject choice = choices.optJSONObject(i);
                    if (choice == null) continue;
                    Drafts.Tool tool = new Drafts.Tool(choice.optString("id"), choice.optString("name"));
                    boolean selected = tool.equals(chat.draftState.tool);
                    item("plugin", tool.name(), selected, true, () -> chat.setTool(selected ? null : tool));
                }
            }
            a.main.post(resize);
        });
    }

    private TextView hint(String value) {
        TextView text = ui.add(body, ui.text(value, 13, ui.muted, false), M, W);
        ui.pad(text, 12, 8);
        return text;
    }
}
