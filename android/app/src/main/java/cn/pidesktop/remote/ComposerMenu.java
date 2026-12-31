package cn.pidesktop.remote;

import android.graphics.Rect;
import android.os.Build;
import android.os.SystemClock;
import android.view.Gravity;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.PopupWindow;
import android.widget.ScrollView;
import android.widget.TextView;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.List;
import java.util.Set;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;

/**
 * A small menu above the composer, leaving the text visible. It never takes window focus, so the keyboard, the cursor and
 * any text being composed stay as they are. Plugins and skills load on their own page.
 */
final class ComposerMenu {
    enum Kind { ADD, PROJECT, PERMISSION, MODEL, EFFORT }
    private static final int WIDTH = 232, WIDE = 272, MAX_HEIGHT = 300, MIN_HEIGHT = 108, REOPEN_GUARD_MS = 300;
    /** From Android 16 on, back arrives as a callback. Older versions send it as a key. */
    static final boolean BACK_CALLBACK = Build.VERSION.SDK_INT >= 36;
    private final MainActivity a;
    private final Chat chat;
    private final Ui ui;
    private final View anchor;
    private final PopupWindow popup;
    private final LinearLayout body;
    private final ScrollView scroll;
    final Kind kind;
    /** The page that back returns to, or null on the first page. */
    private Runnable previous;
    private long closedAt;
    private boolean homeIdle;
    private OnBackInvokedCallback backCallback;
    private final Runnable resize = this::position;
    private final View.OnLayoutChangeListener layout = (v,l,t,r,b,ol,ot,or,ob) -> position();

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

    private void position() {
        if (!a.current(chat) || !anchor.isAttachedToWindow()) { close(); return; }
        Rect frame = new Rect();
        anchor.getWindowVisibleDisplayFrame(frame);
        int[] xy = new int[2];
        anchor.getLocationOnScreen(xy);
        int gap = ui.dp(8);
        int width = Math.min(ui.dp(kind == Kind.PERMISSION || kind == Kind.MODEL || kind == Kind.PROJECT ? WIDE : WIDTH), frame.width() - 2 * gap);
        // In landscape the menu may cover the composer, but it never closes the keyboard.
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

    /** A row that finishes the menu. */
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
        // With gesture back, the keyboard would otherwise take the event before the menu.
        if (BACK_CALLBACK && popup.isShowing()) {
            backCallback = this::back;
            a.getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_OVERLAY, backCallback);
        }
    }

    /** Fill in first-paint menus without closing them or resetting a confirmation page. */
    void refresh() {
        if (kind == Kind.ADD && previous != null) tools();
        else if (previous == null) showPage();
    }

    private void showPage() {
        switch (kind) {
            case PERMISSION -> permissions();
            case MODEL -> models();
            case EFFORT -> levels();
            case PROJECT -> projects();
            default -> home();
        }
    }

    boolean showing() { return popup.isShowing(); }

    /** The outside touch that closed the menu also clicks the button, which must not reopen it. */
    boolean justClosed() { return SystemClock.uptimeMillis() - closedAt < REOPEN_GUARD_MS; }

    /** Returns to the first page, or closes the menu from there. */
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
        if (!data.ready) {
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
        else hint("更新电脑端 PI Desktop 后，可在这里开启完全权限。");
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

    private void models() {
        page(null);
        Conversation data = chat.data;
        if (chat.isCodex() || chat.isAcp()) {
            LinearLayout speed = row("fast", chat.speedLabel(), false, data.model.optBoolean("fastAvailable"), this::speeds);
            ui.add(speed, ui.icon("right", ui.muted, 16), 20, 24);
        }
        String provider = data.model.optString("provider"), id = data.model.optString("id");
        Set<String> seen = new HashSet<>();
        // The current model comes first, so it is visible without scrolling.
        for (boolean current : new boolean[]{true, false}) {
            for (int i = 0; i < data.models.length(); i++) {
                JSONObject model = data.models.optJSONObject(i);
                if (model == null || model.optString("id").isEmpty() || model.optString("provider").isEmpty()) continue;
                boolean active = provider.equals(model.optString("provider")) && id.equals(model.optString("id"));
                if (active == current && seen.add(model.optString("provider") + "/" + model.optString("id"))) model(model, active);
            }
        }
        if (!seen.isEmpty()) hint("切换到其他内核会在同一项目新建会话，原会话保留。");
        else if (!data.issue.isEmpty()) hint(data.issue);
        else hint(data.ready ? "请先在电脑端登录模型服务。" : a.connectionLabel());
        position();
    }

    private void model(JSONObject model, boolean active) {
        String provider = model.optString("provider"), id = model.optString("id");
        String source = switch (provider) {
            case "codex-app-server" -> "Codex";
            case "antigravity-acp" -> "Google";
            default -> chat.data.providers.optString(provider, provider);
        };
        choice(model.optString("name", id), source, active, active ? ui.accent : ui.ink, () -> finish(() -> {
            if (!active) chat.change(Wire.obj("type", "set_model", "provider", provider, "modelId", id));
        }));
    }

    private void speeds() {
        page(this::models);
        row("back", "速度", false, true, this::models);
        boolean fast = chat.data.fastMode;
        choice("标准", "", !fast, fast ? ui.ink : ui.accent, () -> finish(() -> chat.setFast(false)));
        choice("Fast", chat.isAcp() ? "使用最低思考强度，关闭后恢复" : "可能更快消耗订阅额度", fast,
                fast ? ui.accent : ui.ink, () -> finish(() -> chat.setFast(true)));
        position();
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

    /** A streaming repaint must not dismiss the attachment menu or interrupt text composition. */
    void sync() {
        if (kind == Kind.ADD && previous == null && canPick()) {
            if (homeIdle != chat.available()) home();
            return;
        }
        if (!chat.available()) close();
    }

    /** Attachment selection is local and remains available while the model is working. */
    private boolean canPick() {
        return a.current(chat) && (chat.unstarted() || a.usable() && chat.data.ready && !chat.busy());
    }

    /** Recheck selection at tap time in case the session changed under the popup. */
    private void picker(String icon, String name, String source) {
        boolean enabled = canPick() && chat.draftState.attachments.size() < Attachment.MAX_COUNT
                && (!source.equals("files") || chat.unstarted() || chat.data.fileUploads);
        row(icon, name, false, enabled, () -> {
            close();
            if (canPick()) a.pickAttachments(source);
            else ui.toast("会话状态已变化，请稍后重试");
        });
    }

    /** Render attachment actions independently of settings that require an idle session. */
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
