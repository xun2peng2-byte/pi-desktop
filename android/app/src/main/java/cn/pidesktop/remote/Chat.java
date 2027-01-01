package cn.pidesktop.remote;

import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextWatcher;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.KeyEvent;
import android.view.View;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.*;
import static cn.pidesktop.remote.Wire.obj;

/** Owns one conversation page, including the draft, event rendering and remote actions. */
final class Chat {
    private static final int HEADER_FADE = 16, LOAD_TIMEOUT_MS = 20000;
    final LinearLayout layout;
    final Conversation data;
    final RemoteFiles files;
    private final Ui u;
    private final MainActivity a;
    private final Transcript transcript;
    private final FirstMessage firstMessage;
    private final LinearLayout header, composeLine, tools;
    private final TextView title, project, host, placeholder, progress, action, model, effort, older, transfer;
    final Drafts.Draft draftState;
    private ComposerMenu composerMenu;
    private final TextView planChip, toolChip, projectChip;
    private final List<Attachment> attachments;
    private final HorizontalScrollView tray;
    private final LinearLayout cards;
    private AttachmentUpload upload;
    private final View connection, badge;
    private final FrameLayout side;
    private final EditText input;
    private final ImageView send, stop, attach, shield, fast;
    private final Runnable repaint = this::paintEvents;
    private final Runnable loadTimeout = this::loadTimeout;
    private record Submission(String type, String text, long edit) {}
    private Conversation.Row queued;
    private long edit;
    private boolean sending, processing, changing, scheduled, fetching, wasReady, statusChanged;
    private Ui.Sheet activePrompt;
    private String promptId = "";

    Chat(MainActivity activity, Conversation data, Drafts.Draft draft) {
        a = activity;
        u = a.ui;
        this.data = data;
        draftState = draft;
        data.queue = draft.queue;
        files = new RemoteFiles(a, data);
        layout = u.col();
        FrameLayout messages = u.add(layout, new FrameLayout(a), M, 0, 1);
        header = u.row();
        u.pad(header, 16, 0, 16, HEADER_FADE);
        header.setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{u.bg, u.bg & 0xebffffff, u.bg & 0xddffffff, u.bg & 0xbbffffff, u.bg & 0x00ffffff}));
        side = u.add(header, new FrameLayout(a), 56, 48);
        ImageView open = u.action("sidebar", "打开会话列表", a::openSidebar);
        side.addView(open, new FrameLayout.LayoutParams(u.dp(48), M));
        pill(open);
        badge = new View(a);
        badge.setBackground(u.shape(u.warn, 5, 0));
        badge.setElevation(u.dp(3));
        FrameLayout.LayoutParams corner = new FrameLayout.LayoutParams(u.dp(9), u.dp(9), Gravity.TOP | Gravity.START);
        corner.setMarginStart(u.dp(35));
        corner.topMargin = u.dp(5);
        side.addView(badge, corner);
        LinearLayout info = u.add(header, u.col(), 0, 48, 1);
        pill(info);
        info.setGravity(Gravity.CENTER_VERTICAL);
        u.pad(info, 16, 0);
        title = u.add(info, u.label("", 14, u.ink, true), M, W);
        u.gap(info, 2);
        LinearLayout line = u.add(info, u.row(), M, W);
        project = u.add(line, u.label("", 12, u.muted, false), W, W);
        project.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("folder", u.muted, 13), null, null, null);
        project.setCompoundDrawablePadding(u.dp(3));
        u.gap(line, 5);
        FrameLayout computer = u.add(line, new FrameLayout(a), 15, 14);
        computer.addView(u.icon("computer", u.muted, 13), new FrameLayout.LayoutParams(M, M));
        connection = new View(a);
        computer.addView(connection, new FrameLayout.LayoutParams(u.dp(6), u.dp(6), Gravity.END | Gravity.BOTTOM));
        host = u.add(line, u.label("", 12, u.muted, false), 0, W, 1);
        u.pad(host, 3, 0, 0, 0);
        host.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, u.glyph("down", u.muted, 14), null);
        info.setContentDescription("选择或管理电脑");
        info.setOnClickListener(v -> a.devices());
        u.gap(header, 8);
        LinearLayout actions = u.add(header, u.row(), W, 48);
        pill(actions);
        u.add(actions, u.action("new", "新建会话", a::newChatFromHere), 48, 48);
        u.add(actions, u.action("menu", "会话选项", this::options), 48, 48);
        older = u.label("加载更早的消息", 13, u.muted, false);
        older.setGravity(Gravity.CENTER);
        older.setMinHeight(u.dp(44));
        older.setBackground(u.ripple(0, 16, 0));
        older.setOnClickListener(v -> older());
        placeholder = u.text("", 16, u.muted, false);
        messages.addView(placeholder, new FrameLayout.LayoutParams(M, M));
        placeholder.setGravity(Gravity.CENTER);
        placeholder.setDefaultFocusHighlightEnabled(false);
        placeholder.setLineSpacing(u.dp(6), 1);
        u.pad(placeholder, 24, 0);
        placeholder.setOnClickListener(v -> {
            if (!a.usable()) a.connect();
            else if (data.start != null && !data.issue.isEmpty()) a.startup.retry(this);
            else if (!data.ready && !data.isPending()) a.refresh();
            else inputFocus();
        });
        transcript = new Transcript(this, u, older);
        messages.addView(transcript.panel, new FrameLayout.LayoutParams(M, M));
        firstMessage = new FirstMessage(u, messages);
        messages.addView(header, new FrameLayout.LayoutParams(M, W));

        progress = u.add(layout, u.label("", 13, u.muted, false), M, 32);
        u.pad(progress, 21, 0);
        progress.setOnClickListener(v -> { if (!a.usable()) a.connect(); else a.refresh(); });
        action = u.add(layout, u.text("", 14, u.warn, true), M, W);
        action.setBackground(u.ripple(u.warningSurface, 17, 0));
        action.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, u.glyph("right", u.warn, 17), null);
        u.pad(action, 15, 14);
        u.margin(action, 14, 4, 14, 6);
        action.setOnClickListener(v -> approve());

        LinearLayout composer = u.add(layout, u.col(), M, W);
        u.margin(composer, 12, 5, 12, 12);
        u.pad(composer, 6, 5, 6, 5);
        composer.setBackground(u.shape(u.bg, 25, u.line));
        composer.setElevation(u.dp(2));
        attachments = draft.attachments;
        LinearLayout flags = u.add(composer, u.row(), M, W);
        projectChip = flag(flags, "folder", "", () -> toggleMenu(ComposerMenu.Kind.PROJECT));
        projectChip.setTextColor(u.muted);
        projectChip.setBackground(u.ripple(u.soft, 20, 0));
        projectChip.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("folder", u.muted, 16), null, u.glyph("down", u.muted, 14), null);
        projectChip.setMaxWidth(u.dp(260));
        planChip = flag(flags, "plan", "计划模式", this::togglePlan);
        toolChip = flag(flags, "plugin", "", () -> setTool(null));
        tray = u.add(composer, new HorizontalScrollView(a), M, 62);
        tray.setHorizontalScrollBarEnabled(false);
        cards = u.row();
        tray.addView(cards, new FrameLayout.LayoutParams(W, M));
        transfer = u.add(composer, u.label("", 13, u.accent, false), M, 38);
        u.pad(transfer, 14, 0);
        transfer.setOnClickListener(v -> cancelUpload());
        refreshCards();
        composeLine = u.add(composer, u.col(), M, W);
        composeLine.setGravity(Gravity.CENTER_VERTICAL);
        input = u.add(composeLine, u.input(new EditText(a) {
            // Without this, the back key closes the keyboard and leaves the menu open.
            @Override public boolean onKeyPreIme(int key, KeyEvent event) {
                if (ComposerMenu.BACK_CALLBACK || key != KeyEvent.KEYCODE_BACK || composerMenu == null || !composerMenu.showing())
                    return super.onKeyPreIme(key, event);
                if (event.getAction() == KeyEvent.ACTION_UP) menuBack();
                return true;
            }
        }, "发送消息"), M, W);
        input.setImeOptions(EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        input.setMinHeight(u.dp(45));
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(65536)});
        input.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        u.pad(input, 12, 9);
        input.setText(draft.text);
        input.setSelection(input.length());
        input.setOnKeyListener((view, key, event) -> {
            if (key != KeyEvent.KEYCODE_ENTER || !(event.isCtrlPressed() || event.isMetaPressed())
                    || BaseInputConnection.getComposingSpanStart(input.getText()) >= 0) return false;
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) submit();
            return true;
        });
        tools = u.add(composeLine, u.row(), M, 44);
        attach = u.add(tools, u.action("add", "添加附件、计划模式与插件", () -> toggleMenu(ComposerMenu.Kind.ADD)), 48, 44);
        shield = u.add(tools, u.action("shield", "权限", () -> toggleMenu(ComposerMenu.Kind.PERMISSION)), 40, 40);
        model = chip(tools, "切换模型", () -> toggleMenu(ComposerMenu.Kind.MODEL), true);
        effort = chip(tools, "思考强度", () -> toggleMenu(ComposerMenu.Kind.EFFORT), false);
        fast = u.add(tools, u.action("fast", "Fast 模式", () -> setFast(!data.fastMode)), 40, 40);
        stop = u.add(tools, u.action("stop", "停止任务", this::abort), 39, 39);
        stop.setImageDrawable(u.glyph("stop", u.bg, 20));
        stop.setBackground(u.ripple(u.ink, 24, 0));
        u.margin(stop, 4, 0, 2, 0);
        send = u.add(tools, u.action("arrow", "发送", this::submit), 39, 39);
        send.setImageDrawable(u.glyph("arrow", u.bg, 22));
        send.setBackground(u.ripple(u.ink, 24, 0));
        u.margin(send, 4, 0, 2, 0);
        input.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) { edit++; draftState.text = s.toString(); updateSend(); }
        });
        resize(a.getResources().getConfiguration());
        watchLoad();
    }

    // Creation has its own command timeout, so only time the snapshot of a real session.
    void watchLoad() {
        a.main.removeCallbacks(loadTimeout);
        if (!data.isPending()) a.main.postDelayed(loadTimeout, LOAD_TIMEOUT_MS);
    }

    private void pill(View v) {
        v.setElevation(u.dp(2));
        v.setBackground(u.ripple(u.dark ? u.soft : u.bg, 26, u.dark ? u.line : 0x0c000000));
    }

    void resize(Configuration config) {
        if (composerMenu != null) composerMenu.close();
        side.setVisibility(a.pinnedSidebar() ? View.GONE : View.VISIBLE);
        boolean wide = config.screenWidthDp >= 600 && config.screenHeightDp < 520;
        int height = wide ? 54 : 68;
        project.setMaxWidth(u.dp(Math.max(42, Math.min(190, (config.screenWidthDp - 246) / 2))));
        header.setLayoutParams(new FrameLayout.LayoutParams(M, u.dp(height + HEADER_FADE)));
        transcript.headerHeight(height + HEADER_FADE / 2);
        firstMessage.resize(height);
        files.resize();
        composeLine.setOrientation(wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        input.setLayoutParams(new LinearLayout.LayoutParams(wide ? 0 : M, W, wide ? 1 : 0));
        input.setMaxLines(wide ? 2 : 5);
        tools.setLayoutParams(new LinearLayout.LayoutParams(wide ? u.dp(338) : M, u.dp(44)));
    }

    void inputFocus() {
        input.requestFocus();
        a.getSystemService(android.view.inputmethod.InputMethodManager.class)
                .showSoftInput(input, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT);
    }

    private TextView chip(LinearLayout tools, String hint, Runnable press, boolean stretch) {
        TextView v = u.add(tools, u.label("", 13, u.muted, true), stretch ? 0 : W, 40, stretch ? 1 : 0);
        v.setBackground(u.ripple(0, 18, 0));
        v.setContentDescription(hint);
        v.setCompoundDrawablePadding(u.dp(2));
        v.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, u.glyph("down", u.muted, 13), null);
        v.setGravity(Gravity.CENTER);
        u.pad(v, 6, 0);
        if (!stretch) v.setMaxWidth(u.dp(92));
        v.setOnClickListener(x -> press.run());
        return v;
    }

    private TextView flag(LinearLayout flags, String icon, String text, Runnable tap) {
        TextView v = u.add(flags, u.label(text, 13, u.accent, true), W, 40);
        v.setBackground(u.ripple(u.tint, 20, 0));
        v.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph(icon, u.accent, 16), null, u.glyph("close", u.accent, 14), null);
        v.setCompoundDrawablePadding(u.dp(5));
        u.pad(v, 10, 0);
        u.margin(v, 3, 2, 3, 2);
        v.setOnClickListener(view -> tap.run());
        v.setVisibility(View.GONE);
        return v;
    }

    void dispose() {
        if (composerMenu != null) composerMenu.close();
        if (upload != null) upload.cancel();
        a.main.removeCallbacks(repaint);
        a.main.removeCallbacks(loadTimeout);
        data.flushText();
        transcript.dispose();
        files.dispose();
        if (activePrompt != null) activePrompt.dialog.dismiss();
    }

    private void loadTimeout() {
        if (!a.current(this) || data.ready) return;
        if (a.usable() && data.issue.isEmpty()) data.issue = "加载超时，轻触重试";
        if (data.start != null) a.startup.fail(this, data.issue);
        else render(false);
    }

    void cancelLoad() { a.main.removeCallbacks(loadTimeout); }

    /** A failed or abandoned preparation must leave the editable draft intact. */
    void cancelFirstMessage() { firstMessage.finish(input, false); }

    /** A speculative start does not block local input, attachment selection or navigation. */
    boolean unstarted() { return data.start != null && !busy(); }

    /** Defer only explicit changes or sends, never opening a menu. */
    void whenReady(Runnable action) {
        if (data.start == null || data.ready) { action.run(); return; }
        if (busy()) return;
        if (!a.usable()) { u.toast("请等待电脑连接"); return; }
        data.start.enqueue(action);
        if (!data.issue.isEmpty()) a.startup.retry(this);
        else a.startup.prepare(this);
        controls();
    }

    /** Redraw an open popup in place without requesting focus. */
    void refreshMenu() {
        if (composerMenu != null && composerMenu.showing()) composerMenu.refresh();
    }

    /** Share the background plugin catalog with the menu for an uncommitted page. */
    void catalog(Consumer<JSONObject> callback) {
        if (data.start == null) a.composerTools(data.file, callback);
        else data.start.catalog(done -> a.composerTools(data.file, done), callback);
    }

    void badge() { badge.setVisibility(a.badge() ? View.VISIBLE : View.GONE); }

    /** Handles the back key while the menu is open. */
    boolean menuBack() {
        if (composerMenu == null || !composerMenu.showing()) return false;
        composerMenu.back();
        return true;
    }

    String draft() { return input.getText().toString(); }
    boolean busy() { return sending || processing || changing || data.start != null && data.start.waiting(); }

    boolean available() {
        return a.usable() && data.ready && !data.running && data.approvals.isEmpty() && !busy();
    }

    void togglePlan() {
        if (!available() || !data.planSupported) { u.toast("当前无法切换计划模式"); return; }
        change(obj("type", "set_plan_mode", "enabled", !data.planMode));
    }

    void setTool(Drafts.Tool tool) {
        if (busy()) return;
        draftState.tool = tool;
        controls();
    }

    void commandDetails(JSONArray refs, Consumer<JSONObject> done) {
        while (refs.length() > 128) refs.remove(0);
        a.commandDetails(data.file, refs, done);
    }

    void snapshot(JSONObject payload) {
        data.snapshot(payload);
        cancelLoad();
        if (data.start != null && !data.ready) {
            a.startup.fail(this, data.issue);
            return;
        }
        if (data.start != null) a.startup.ready(this);
        render(!wasReady);
        wasReady = data.ready;
    }

    void events(JSONArray events) {
        boolean urgent = false;
        for (int i = 0; i < events.length(); i++) {
            JSONObject e = events.optJSONObject(i);
            if (e == null) continue;
            data.enqueue(e);
            String type = e.optString("type");
            if (!type.equals("message_update")) statusChanged = true;
            if (type.startsWith("extension_ui") || type.equals("agent_settled") || type.equals("codex_ui_resolved")) urgent = true;
        }
        if (urgent) render(false);
        else if (!scheduled) {
            scheduled = true;
            a.main.postDelayed(repaint, 70);
        }
    }

    private void paintEvents() {
        scheduled = false;
        data.flushText();
        if (statusChanged || transcript.panel.getVisibility() != View.VISIBLE) render(false);
        else transcript.update(false);
    }

    /** Drafting stays local. Only sending depends on approval and desktop capabilities. */
    private boolean canSend() {
        if (data.start != null && !data.ready) return a.usable() && unstarted()
                && (TextUtils.getTrimmedLength(input.getText()) > 0 || !attachments.isEmpty());
        if (!a.usable() || busy()) return false;
        if (draftState.tool != null && (!data.composerTools || data.running)) return false;
        return ComposerActions.canSend(data, TextUtils.getTrimmedLength(input.getText()) > 0, !attachments.isEmpty());
    }

    /** A keystroke should only update the send button, leaving the IME and other controls alone. */
    private void updateSend() {
        u.enable(send, canSend());
        boolean empty = input.length() == 0 && attachments.isEmpty();
        send.setVisibility(data.running && empty ? View.GONE : View.VISIBLE);
    }

    private void controls() {
        boolean allow = a.usable() && data.ready && !changing;
        updateSend();
        boolean idle = allow && !busy() && !data.running;
        boolean fresh = unstarted();
        u.enable(attach, !busy());
        projectChip.setVisibility(data.start != null ? View.VISIBLE : View.GONE);
        projectChip.setText(projectLabel());
        projectChip.setContentDescription("项目 " + projectLabel());
        u.enable(projectChip, unstarted());
        shield.setVisibility(data.isPending() || isCodex() || isAcp() || data.fullAccess || data.fullAccessSupported ? View.VISIBLE : View.GONE);
        shield.setImageDrawable(u.glyph("shield", data.elevated() ? u.danger : u.muted, 20));
        shield.setContentDescription("权限 " + data.permissionLabel());
        u.enable(shield, fresh || permissionAvailable());
        planChip.setVisibility(data.planMode ? View.VISIBLE : View.GONE);
        u.enable(planChip, available() && data.planSupported);
        Drafts.Tool tool = draftState.tool;
        toolChip.setVisibility(tool == null ? View.GONE : View.VISIBLE);
        if (tool != null) {
            toolChip.setText(tool.name());
            toolChip.setContentDescription("移除 " + tool.name());
            toolChip.setMaxWidth(u.dp(Math.max(90, Math.min(340, a.getResources().getConfiguration().screenWidthDp - (data.planMode ? 185 : 55)))));
            u.enable(toolChip, !busy());
        }
        u.enable(model, fresh || idle && data.models.length() > 0);
        u.enable(effort, idle || fresh);
        u.enable(fast, idle || fresh);
        stop.setVisibility(data.running && allow ? View.VISIBLE : View.GONE);
        send.setContentDescription(data.running ? "补充指令" : "发送");
        String hint = !a.usable() && !connecting() ? "等待电脑连接…" : !data.approvals.isEmpty() ? "请先处理上方的请求"
                : data.running ? (isAcp() ? "中断生成并补充指令" : "补充指令") : "发送消息";
        if (!TextUtils.equals(input.getHint(), hint)) input.setHint(hint);
    }

    /** Keep a stable editor during the handshake. A real offline or authentication error is still visible. */
    private boolean connecting() {
        return data.start != null && a.connecting();
    }

    private String projectLabel() {
        return !data.cwd.isEmpty() ? MainActivity.basename(data.cwd) : data.start != null ? "选择项目" : "无项目";
    }

    void render(boolean latest) {
        if (composerMenu != null && !unstarted() && composerMenu.showing()) {
            if (composerMenu.kind == ComposerMenu.Kind.PERMISSION) {
                if (!permissionAvailable()) composerMenu.close();
            } else composerMenu.sync();
        }
        scheduled = false;
        statusChanged = false;
        a.main.removeCallbacks(repaint);
        data.flushText();
        title.setText(data.title.isEmpty() ? "新会话" : data.title);
        project.setText(projectLabel());
        host.setText(a.selected.name);
        connection.setBackground(u.shape(a.usable() ? 0xff24ad68 : u.muted, 4, 0));
        connection.setContentDescription(a.connectionLabel());
        boolean blank = data.rows.isEmpty() && !data.hasMore && data.queue.isEmpty();
        boolean receipt = firstMessage.show(blank);
        placeholder.setVisibility(blank && !receipt ? View.VISIBLE : View.GONE);
        placeholder.setText(!a.usable() && !connecting() ? a.connectionLabel() + "\n轻触重新连接"
                : !data.issue.isEmpty() ? data.issue
                : data.start != null ? "想让电脑做些什么？"
                : !data.ready ? "正在同步会话…"
                : data.running ? "正在处理…" : "想让电脑做些什么？");
        transcript.panel.setVisibility(blank ? View.GONE : View.VISIBLE);
        transcript.update(latest);
        u.enable(older, data.ready && !fetching);
        older.setText(fetching ? "正在加载…" : "加载更早的消息");
        String tip = !a.usable() ? a.connectionLabel() : !data.issue.isEmpty() ? data.issue
                : draftState.tool != null && data.ready && !data.composerTools ? "请移除已选工具或更新电脑端"
                : data.running && !data.steerAttachments && !attachments.isEmpty() ? "当前电脑端需等本轮结束后才能发送附件"
                : sending ? "正在发送…" : changing ? "正在切换…"
                : data.running ? data.activity : "";
        progress.setText(tip);
        progress.setVisibility(tip.isEmpty() || (blank && attachments.isEmpty()) ? View.GONE : View.VISIBLE);
        if (activePrompt != null && (!data.approvals.containsKey(promptId) || !a.usable())) activePrompt.dialog.dismiss();
        if (data.approvals.isEmpty()) action.setVisibility(View.GONE);
        else {
            action.setVisibility(View.VISIBLE);
            action.setText(a.getString(R.string.pending_approval,
                    data.approvals.values().iterator().next().optString("title", "需要你的回复")));
            u.enable(action, a.usable() && data.ready);
        }
        badge();
        model.setText(data.modelLabel());
        effort.setText(levelLabel(data.effort));
        effort.setVisibility(data.levels.length() > 1 ? View.VISIBLE : View.GONE);
        fast.setVisibility(isCodex() && !data.running ? View.VISIBLE : View.GONE);
        boolean enabled = data.fastMode && data.model.optBoolean("fastAvailable");
        fast.setImageDrawable(u.glyph("fast", enabled ? u.accent : u.muted, 20));
        fast.setBackground(u.ripple(enabled ? u.tint : 0, 20, 0));
        fast.setContentDescription(enabled ? "Fast 已开启，切换到标准速度" : "开启 Fast 模式");
        fast.setTooltipText(enabled ? "Fast 已开启" : "Fast 模式");
        transfer.setVisibility(processing || upload != null ? View.VISIBLE : View.GONE);
        if (processing) transfer.setText("正在准备附件…");
        controls();
    }

    /** Freeze this edit before uploading so the acknowledgement cannot clear a newer draft. */
    private void submit() {
        if (!canSend()) return;
        String text = draft().trim();
        long submittedEdit = edit;
        send.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
        if (data.start != null) firstMessage.begin(input);
        whenReady(() -> submitReady(text, submittedEdit));
        render(false);
    }

    /** Send only the edit the user submitted, even if the runtime finished after more typing. */
    private void submitReady(String text, long submittedEdit) {
        if (data.start != null && !available()) { rejectFirst("会话已变化，消息未发送"); return; }
        if (draftState.tool != null && !data.composerTools) { rejectFirst("当前会话不支持所选工具"); return; }
        if (draftState.tool == null && attachments.isEmpty() && isCodex() && text.matches("(?i)/fast( +(on|off|status))?")) {
            String op = text.toLowerCase(java.util.Locale.ROOT);
            if (op.endsWith("status")) u.toast(speedLabel());
            else setFast(op.endsWith("on") || !op.endsWith("off") && !data.fastMode);
            firstMessage.finish(input, true);
            if (edit == submittedEdit) input.setText("");
            return;
        }
        sendContent(text, submittedEdit);
    }

    private void rejectFirst(String reason) {
        cancelFirstMessage();
        u.toast(reason);
    }

    /** Bind the draft before upload so attachments and replies belong to the same file. */
    private void sendContent(String text, long submittedEdit) {
        String type = data.running ? "steer" : draftState.tool != null ? "prompt_with_tool" : "prompt";
        JSONArray images = new JSONArray();
        List<Attachment> docs = new ArrayList<>();
        for (Attachment item : attachments) {
            if (item.file() != null) docs.add(item);
            else images.put(obj("mediaType", "image/jpeg", "data", item.image()));
        }
        if (!docs.isEmpty() && !data.fileUploads) { rejectFirst("请先更新电脑端 PI Desktop"); return; }
        a.claim(data);
        sending = true;
        Submission submission = new Submission(type, text, submittedEdit);
        if (data.running) showQueued(text);
        if (docs.isEmpty()) sendPrompt(submission, images, null);
        else {
            upload = new AttachmentUpload(a, data.file, docs, transfer::setText, id -> {
                upload = null;
                if (id == null || !a.current(this) || !ComposerActions.canFinishUpload(data, type)) {
                    if (id != null && a.current(this) && a.usable())
                        a.uploadCommand(data.file, obj("type", "upload_cancel", "uploadId", id), ignored -> {});
                    sending = false;
                    cancelFirstMessage();
                    finishQueued(false);
                    if (id != null) u.toast("会话已变化，附件未发送");
                    render(false);
                } else sendPrompt(submission, images, id);
            });
            render(false);
            upload.start();
        }
    }

    /** The message joins the page at once. The editor is free for the next one. */
    private void showQueued(String text) {
        List<Conversation.Picture> pictures = new ArrayList<>();
        List<String> names = new ArrayList<>();
        for (Attachment item : attachments) {
            if (item.file() != null) names.add(item.name());
            else pictures.add(new Conversation.Picture("", item.image(), "image/jpeg"));
        }
        queued = data.enqueueMessage(text, pictures, names);
        input.setText("");
        render(true);
    }

    /** A rejected message returns to the editor unless the desktop has already delivered it. */
    private void finishQueued(boolean accepted) {
        Conversation.Row row = queued;
        queued = null;
        if (row == null) return;
        if (accepted) data.queue.accept(row, data.running);
        else if (data.queue.remove(row)) FirstMessage.restore(input, row.text);
    }

    /** Send the selected turn action with its photos and optional single-use file batch. */
    private void sendPrompt(Submission submission, JSONArray images, String uploadId) {
        String text = submission.text();
        render(false);
        String body = text.isEmpty() ? (uploadId == null ? "[图片]" : "[附件]") : text;
        List<Attachment> submitted = new ArrayList<>(attachments);
        JSONObject prompt = obj("type", submission.type(), "message", body, "images", images, "uploadId", uploadId,
                "toolId", draftState.tool == null ? null : draftState.tool.id());
        a.command(data.file, prompt, result -> {
            sending = false;
            finishQueued(result != null);
            if (result != null) {
                draftState.tool = null;
                attachments.removeAll(submitted);
                submitted.forEach(Attachment::discard);
            }
            if (!a.current(this)) return;
            firstMessage.finish(input, result != null);
            if (result == null && uploadId != null && a.usable())
                a.uploadCommand(data.file, obj("type", "upload_cancel", "uploadId", uploadId), ignored -> {});
            if (result != null) {
                if (edit == submission.edit()) input.setText("");
                refreshCards();
            }
            render(false);
        });
    }

    boolean isAcp() { return "antigravity-acp".equals(data.backend); }
    boolean isCodex() { return "codex-app-server".equals(data.model.optString("provider")) || "codex".equals(data.backend); }

    String speedLabel() {
        if (!data.model.has("fastAvailable")) return "请更新 PI Desktop 后切换速度";
        if (!data.model.optBoolean("fastAvailable")) return "当前模型不支持 Fast";
        return data.fastMode ? "速度   ·   Fast" : "速度   ·   标准";
    }

    void setFast(boolean enabled) {
        if (!data.model.optBoolean("fastAvailable")) { u.toast(speedLabel()); return; }
        if (data.running) { u.toast("请等本轮完成后再切换速度"); return; }
        if (data.fastMode == enabled) { u.toast(speedLabel()); return; }
        change(obj("type", "set_fast_mode", "enabled", enabled, "modelId", data.model.optString("id")));
    }

    private void options() {
        Ui.Sheet sheet = u.new Sheet(data.title.isEmpty() ? "会话选项" : data.title);
        sheet.detail(a.selected.name + "  ·  " + a.connectionLabel() + "\n" + data.cwd + "\n"
                + Conversation.kernel(data.backend) + "  ·  " + data.modelLabel());
        sheet.item("重新同步", false, () -> { if (a.usable()) a.refresh(); else a.connect(); });
        sheet.item("用量统计", false, a.tools::usage);
        sheet.item(a.tools.powerLabel(), false, a.tools::power);
        if (a.usable() && data.ready) {
            sheet.item("协作任务与蜂群", false, this::agents);
            sheet.item("预览项目文件", false, this::pickFile);
            // Full access can be revoked at any time, even while a task is running.
            if (data.fullAccess || !data.running) {
                String label = data.permissionLabel();
                sheet.item(label.isEmpty() ? "权限" : "权限   ·   " + label, false, () -> toggleMenu(ComposerMenu.Kind.PERMISSION));
            }
            if (!data.running) {
                if (data.planSupported) sheet.item(data.planMode ? "关闭计划模式" : "开启计划模式", false, this::togglePlan);
                sheet.item("切换模型与内核", false, () -> toggleMenu(ComposerMenu.Kind.MODEL));
                if (data.levels.length() > 1) sheet.item("思考强度", false, () -> toggleMenu(ComposerMenu.Kind.EFFORT));
            }
        }
        sheet.item("管理电脑", false, a::devices);
        sheet.show();
    }

    void permission(String mode) {
        change(obj("type", isCodex() ? "set_codex_permission" : "set_acp_mode",
                "mode", mode, "confirmed", Conversation.elevated(mode)));
    }

    void fullAccess(boolean enabled) {
        a.command(data.file, obj("type", "set_full_access", "enabled", enabled, "confirmed", enabled), result -> {
            if (result == null || !a.current(this)) return;
            data.fullAccess = enabled;
            u.toast(enabled ? "已开启完全权限" : "已关闭完全权限，恢复原有设置");
            // The desktop follows up with a snapshot holding the effective permission.
            render(false);
        });
    }

    private void agents() {
        a.command(data.file, obj("type", "agents_list"), result -> {
            if (!a.current(this) || result == null) return;
            JSONObject info = result.optJSONObject("data");
            if (info == null) return;
            JSONArray tasks = Conversation.array(info, "tasks");
            Ui.Sheet sheet = u.new Sheet("协作任务与蜂群");
            if (tasks.length() == 0) sheet.detail("此会话暂无协作任务");
            for (int i = 0; i < tasks.length(); i++) {
                JSONObject task = tasks.optJSONObject(i);
                if (task == null) continue;
                String id = task.optString("id");
                sheet.item(task.optString("name") + " · " + task.optString("status") + " " + task.optString("alert"), false, () -> {
                    Ui.Sheet actions = u.new Sheet(task.optString("model"));
                    actions.item("催办", false, () -> agentAction(id, "nudge", ""));
                    actions.item("切换模型并继续", false, () -> {
                        Ui.Sheet models = u.new Sheet("选择模型 · 将中断并继续原任务");
                        JSONArray options = Conversation.array(info, "agy".equals(task.optString("kernel")) ? "swarmModels" : "models");
                        for (int n = 0; n < options.length(); n++) {
                            String modelId = options.optString(n);
                            models.item(modelId, false, () -> agentAction(id, "switch-model", modelId));
                        }
                        models.show();
                    });
                    actions.show();
                });
            }
            sheet.show();
        });
    }

    private void agentAction(String id, String action, String modelId) {
        a.command(data.file, obj("type", "agent_control", "action", action, "id", id, "model", modelId),
            result -> { if (result != null && a.current(this)) u.toast("已发送"); });
    }

    /** A cached model choice is validated against the live session before applying it. */
    void change(JSONObject cmd) {
        whenReady(() -> applyChange(cmd));
    }

    /** Commit the selected change once. New hosts return updated settings or an inline snapshot directly. */
    private void applyChange(JSONObject cmd) {
        if (!available()) { u.toast("会话状态已变化，设置未修改"); return; }
        boolean first = data.start != null;
        boolean empty = first || (data.rows.isEmpty() && !data.hasMore && data.queue.isEmpty());
        a.claim(data);
        changing = true;
        render(false);
        a.command(data.file, cmd, result -> {
            changing = false;
            JSONObject applied = result == null ? null : result.optJSONObject("data");
            boolean moved = applied != null && !applied.optString("file").isEmpty()
                    && !data.file.equals(applied.optString("file"));
            if (!a.current(this)) {
                if (moved && applied.optJSONObject("snapshot") != null)
                    a.subscription(applied.optString("file"), false);
                return;
            }
            if (moved) {
                if (empty) a.retarget(data, applied);
                else a.open(applied);
                return;
            }
            if (applied != null) {
                JSONObject settings = applied.optJSONObject("settings");
                if (settings != null) data.applySettings(settings);
                if (applied.has("planMode")) data.planMode = applied.optBoolean("planMode");
                if (applied.has("fastMode")) {
                    data.fastMode = applied.optBoolean("fastMode");
                    u.toast(data.fastMode ? "已开启 Fast，可能更快消耗额度" : "已切换到标准速度");
                }
            }
            render(false);
        });
    }

    static String levelLabel(String value) {
        return switch (value) {
            case "off", "none" -> "关闭";
            case "minimal" -> "最低";
            case "low" -> "低";
            case "medium" -> "中";
            case "high" -> "高";
            case "xhigh" -> "极高";
            default -> value;
        };
    }

    private void approve() {
        if (data.approvals.isEmpty() || activePrompt != null) return;
        JSONObject ask = data.approvals.values().iterator().next();
        final String id = ask.optString("id");
        promptId = id;
        Ui.Sheet sheet = u.new Sheet(ask.optString("title", "需要你的确认"));
        activePrompt = sheet;
        sheet.dialog.setOnDismissListener(d -> activePrompt = null);
        String body = ask.optString("message");
        if (!body.isEmpty()) sheet.detail(body).setTextIsSelectable(true);
        Consumer<JSONObject> answer = cmd -> {
            sheet.dialog.dismiss();
            if (!data.approvals.containsKey(id)) { u.toast("这个请求已经处理"); return; }
            a.command(data.file, cmd, response -> {
                if (!a.current(this)) return;
                if (response != null) data.approvals.remove(id);
                render(false);
            });
        };
        String method = ask.optString("method");
        switch (method) {
            case "confirm" -> {
                uiResponse(sheet, "允许这一次", true, () -> answer.accept(
                        obj("type", "extension_ui_response", "id", id, "confirmed", true)));
                uiResponse(sheet, "拒绝", false, () -> answer.accept(
                        obj("type", "extension_ui_response", "id", id, "confirmed", false)));
            }
            case "select" -> {
                JSONArray options = Conversation.array(ask, "options");
                for (int i = 0; i < options.length(); i++) {
                    String option = options.optString(i);
                    sheet.item(option, false, () -> answer.accept(
                            obj("type", "extension_ui_response", "id", id, "value", option)));
                }
            }
            default -> {
                EditText value = u.add(sheet.body, u.input(ask.optString("placeholder", "输入回复")), M, W);
                value.setMaxLines(8);
                value.setMinLines("editor".equals(method) ? 4 : 2);
                value.setText(ask.optString("prefill", ask.optString("defaultValue")));
                value.setBackground(u.shape(u.soft, 14, 0));
                u.pad(value, 12, 8);
                uiResponse(sheet, "提交回复", true, () -> answer.accept(
                        obj("type", "extension_ui_response", "id", id, "value", value.getText().toString())));
            }
        }
        if (!"confirm".equals(method)) sheet.item("取消请求", false, () -> answer.accept(
                obj("type", "extension_ui_response", "id", id, "cancelled", true)));
        sheet.show();
    }

    private void uiResponse(Ui.Sheet sheet, String label, boolean primary, Runnable tap) {
        u.gap(sheet.body, 8);
        u.add(sheet.body, u.button(label, primary, tap), M, W);
    }

    // Full access can be revoked at any time, even while a task is running.
    private boolean permissionAvailable() {
        return a.usable() && data.ready && (data.fullAccess || !data.running && !busy());
    }

    void toggleMenu(ComposerMenu.Kind kind) {
        if (composerMenu != null) {
            boolean same = composerMenu.kind == kind && (composerMenu.showing() || composerMenu.justClosed());
            composerMenu.close();
            if (same) return;
        }
        composerMenu = new ComposerMenu(a, this, (View) composeLine.getParent(), kind);
        composerMenu.open();
    }

    private void refreshCards() {
        tray.setVisibility(attachments.isEmpty() ? View.GONE : View.VISIBLE);
        cards.removeAllViews();
        for (Attachment item : attachments) {
            LinearLayout card = u.add(cards, u.row(), W, 54);
            card.setBackground(u.shape(u.soft, 16, 0));
            u.pad(card, 10, 0, 0, 0);
            ImageView icon = u.add(card, u.icon("document", u.accent, 23), 34, 36);
            if (item.thumbnail() != null) {
                icon.setImageBitmap(item.thumbnail());
                icon.setScaleType(ImageView.ScaleType.CENTER_CROP);
                icon.setBackground(u.shape(u.tint, 8, 0));
                icon.setClipToOutline(true);
            }
            u.gap(card, 7);
            LinearLayout meta = u.add(card, u.col(), W, W);
            TextView label = u.add(meta, u.label(item.name(), 13, u.ink, true), W, W);
            label.setMaxWidth(u.dp(148));
            label.setEllipsize(TextUtils.TruncateAt.MIDDLE);
            u.add(meta, u.label(RemoteFile.sizeLabel(item.size()), 12, u.muted, false), W, W);
            ImageView remove = u.add(card, u.action("close", "移除 " + item.name(), () -> {
                if (busy()) return;
                attachments.remove(item);
                item.discard();
                refreshCards();
                render(false);
            }), 40, 44);
            remove.setImageDrawable(u.glyph("close", u.muted, 16));
            u.gap(cards, 7);
        }
    }

    private void cancelUpload() {
        if (upload == null) return;
        upload.cancel();
        upload = null;
        sending = false;
        cancelFirstMessage();
        finishQueued(false);
        render(false);
        u.toast("上传已取消，附件已保留");
    }

    void attach(List<Uri> uris, boolean photos, File temporary) {
        processing = true;
        render(false);
        List<Attachment> existing = new ArrayList<>(attachments);
        Photos.IO.execute(() -> {
            try {
                List<Attachment> added = Attachment.prepare(a.getApplicationContext(), uris, photos, existing);
                a.main.post(() -> {
                    if (!a.current(this) || a.isDestroyed()) { added.forEach(Attachment::discard); return; }
                    processing = false;
                    attachments.addAll(added);
                    refreshCards();
                    // fullScroll can move focus from the editor to the remove button.
                    tray.post(() -> tray.scrollTo(cards.getWidth(), 0));
                    render(false);
                });
            } catch (Exception error) {
                a.main.post(() -> {
                    if (!a.current(this) || a.isDestroyed()) return;
                    processing = false;
                    u.toast(error instanceof IllegalArgumentException && error.getMessage() != null
                            ? error.getMessage() : "无法读取附件，请检查文件或选择其他文件");
                    render(false);
                });
            } finally {
                if (temporary != null) temporary.delete();
            }
        });
    }

    private void pickFile() {
        Ui.Sheet sheet = u.new Sheet("预览项目文件");
        sheet.detail("输入相对于 " + MainActivity.basename(data.cwd) + " 的文件路径。");
        EditText path = u.add(sheet.body, u.input("例如 README.md"), M, 48);
        path.setSingleLine();
        u.pad(path, 14, 0);
        uiResponse(sheet, "打开", true, () -> {
            String name = path.getText().toString().trim();
            if (name.isEmpty()) { path.setError("请输入文件路径"); return; }
            sheet.dialog.dismiss();
            files.open(name);
        });
        sheet.show();
    }

    void link(String raw) {
        Uri uri = Uri.parse(raw);
        if ("https".equalsIgnoreCase(uri.getScheme()) && uri.getHost() != null) {
            Ui.Sheet sheet = u.new Sheet("打开外部网页？");
            sheet.detail(raw);
            uiResponse(sheet, "在浏览器中打开", true, () -> {
                sheet.dialog.dismiss();
                try { a.startActivity(new Intent(Intent.ACTION_VIEW, uri).addCategory(Intent.CATEGORY_BROWSABLE)); }
                catch (RuntimeException e) { u.toast("没有可用的浏览器"); }
            });
            sheet.show();
        } else if ("file".equalsIgnoreCase(uri.getScheme()) && uri.getPath() != null) {
            files.open(uri.getPath().replaceFirst("^/([A-Za-z]:/)", "$1"));
        } else if (uri.getScheme() == null || raw.matches("[A-Za-z]:[/\\\\].*")) {
            files.open(Uri.decode(raw.split("#", 2)[0]).replaceAll(":\\d+(:\\d+)?$", ""));
        } else u.toast("仅支持 HTTPS 网页和项目内文件");
    }

    private void abort() {
        a.command(data.file, obj("type", "abort"), result -> {
            if (a.current(this) && result != null) a.refresh();
        });
    }

    private void older() {
        if (fetching || data.cursor == null) return;
        fetching = true;
        render(false);
        JSONObject cursor = data.cursor;
        a.command(data.file, obj("type", "history", "cursor", cursor), result -> {
            fetching = false;
            if (!a.current(this)) return;
            JSONObject page = result == null ? null : result.optJSONObject("data");
            if (page != null && cursor == data.cursor) {
                data.prepend(page);
            }
            render(false);
        });
    }
}
