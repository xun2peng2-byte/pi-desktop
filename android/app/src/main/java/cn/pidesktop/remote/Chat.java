package cn.pidesktop.remote;

import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.drawable.GradientDrawable;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.text.Editable;
import android.text.InputFilter;
import android.text.InputType;
import android.text.TextUtils;
import android.text.TextWatcher;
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
import java.util.Collections;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.*;
import static cn.pidesktop.remote.Wire.obj;

/** Owns one conversation page, including optimistic outbox, frame-aligned streaming, and remote actions. */
final class Chat {
    private static final int HEADER_FADE = 16, LOAD_TIMEOUT_MS = 20000, STREAM_FRAME_MS = 32;
    final LinearLayout layout;
    final Conversation data;
    final RemoteFiles files;
    private final Ui u;
    private final MainActivity a;
    private final Transcript transcript;
    private final LinearLayout header, composer, composeLine, tools;
    private final TextView title, project, host, placeholder, progress, action, model, effort, older, transfer;
    final Drafts.Draft draftState;
    private ComposerMenu composerMenu;
    private final HorizontalScrollView flagsScroll;
    private final TextView planChip, swarmChip, toolChip, projectChip;
    private final List<Attachment> attachments;
    private final HorizontalScrollView tray;
    private final LinearLayout cards;
    private AttachmentUpload upload;
    private final View connection, badge;
    private final FrameLayout side;
    private final EditText input;
    private final ImageView send, stop, attach, shield, fast, swarm;
    private final Runnable repaint = this::paintEvents;
    private final Runnable frameTrigger = this::postFrame;
    private final Runnable loadTimeout = this::loadTimeout;

    private static final class PendingSubmission {
        final String clientMsgId;
        final String text;
        final Drafts.Tool tool;
        final List<Attachment> attachments;
        final Conversation.Row row;
        final boolean steer;

        PendingSubmission(String clientMsgId, String text, Drafts.Tool tool, List<Attachment> attachments,
                          Conversation.Row row, boolean steer) {
            this.clientMsgId = clientMsgId;
            this.text = text;
            this.tool = tool;
            this.attachments = attachments;
            this.row = row;
            this.steer = steer;
        }
    }

    private final Map<Conversation.Row, PendingSubmission> pendingSubmissions = new HashMap<>();
    private PendingSubmission activeStartSubmission, uploadingSub;
    private long lastPaintMs;
    private boolean processing, changing, aborting, scheduled, fetching, wasReady, statusChanged;
    private Boolean cachedConnUsable, cachedShieldElevated, cachedFastEnabled, cachedSwarmEnabled, cachedComposerSwarm, cachedSwarmChipRunning;
    private Ui.Sheet activePrompt;
    private String promptId = "";

    Chat(MainActivity activity, Conversation data, Drafts.Draft draft) {
        this(activity, data, draft, null);
    }

    Chat(MainActivity activity, Conversation data, Drafts.Draft draft, LinkedHashMap<String, JSONObject> sharedCommandDetails) {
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
        transcript = new Transcript(this, u, older, sharedCommandDetails);
        messages.addView(transcript.panel, new FrameLayout.LayoutParams(M, M));
        messages.addView(header, new FrameLayout.LayoutParams(M, W));

        progress = u.add(layout, u.label("", 13, u.muted, false), M, 32);
        u.pad(progress, 21, 0);
        progress.setOnClickListener(v -> {
            if (!a.usable()) a.connect();
            else if (!data.selectionError.isEmpty()) toggleMenu(ComposerMenu.Kind.MODEL);
            else a.refresh();
        });
        action = u.add(layout, u.text("", 14, u.warn, true), M, W);
        action.setBackground(u.ripple(u.warningSurface, 17, 0));
        action.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, u.glyph("right", u.warn, 17), null);
        u.pad(action, 15, 14);
        u.margin(action, 14, 4, 14, 6);
        action.setOnClickListener(v -> approve());

        composer = u.add(layout, u.col(), M, W);
        u.margin(composer, 12, 5, 12, 12);
        u.pad(composer, 6, 5, 6, 5);
        composer.setBackground(u.shape(u.bg, 25, u.line));
        composer.setElevation(u.dp(2));
        attachments = draft.attachments;
        flagsScroll = u.add(composer, new HorizontalScrollView(a), M, W);
        flagsScroll.setHorizontalScrollBarEnabled(false);
        flagsScroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
        flagsScroll.setVisibility(View.GONE);
        LinearLayout flags = u.row();
        flagsScroll.addView(flags, new FrameLayout.LayoutParams(W, W));
        projectChip = flag(flags, "folder", "", () -> toggleMenu(ComposerMenu.Kind.PROJECT));
        projectChip.setTextColor(u.muted);
        projectChip.setBackground(u.ripple(u.soft, 17, 0));
        projectChip.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("folder", u.muted, 15), null, u.glyph("down", u.muted, 13), null);
        projectChip.setMaxWidth(u.dp(240));
        planChip = flag(flags, "plan", "计划模式", this::togglePlan);
        swarmChip = flag(flags, "swarm", "蜂群模式", this::onSwarmChipTap);
        swarmChip.setBackground(u.ripple(u.tint, 17, u.accentLine));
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
        swarm = u.add(tools, u.action("swarm", "蜂群模式", this::onSwarmButtonTap), 40, 40);
        u.margin(swarm, 2, 0, 2, 0);
        swarm.setVisibility(View.GONE);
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
            @Override public void afterTextChanged(Editable s) { draftState.text = s.toString(); updateSend(); }
        });
        resize(a.getResources().getConfiguration());
        watchLoad();
    }

    LinkedHashMap<String, JSONObject> commandDetailsCache() { return transcript.commandDetailsCache(); }

    void watchLoad() {
        a.main.removeCallbacks(loadTimeout);
        if (!data.isPending() && !data.ready) a.main.postDelayed(loadTimeout, LOAD_TIMEOUT_MS);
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
        TextView v = u.add(flags, u.label(text, 12.5f, u.accent, true), W, 34);
        v.setBackground(u.ripple(u.tint, 17, 0));
        v.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph(icon, u.accent, 15), null, u.glyph("close", u.accent, 13), null);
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
        a.main.removeCallbacks(frameTrigger);
        layout.removeCallbacks(repaint);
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

    /** Mark any optimistic first message as failed when start preparation aborts/disconnects. */
    void cancelFirstMessage() {
        PendingSubmission sub = activeStartSubmission;
        activeStartSubmission = null;
        if (sub != null) data.queue.fail(sub.row, "连接未就绪");
    }

    boolean unstarted() { return data.start != null && !busy(); }

    void whenReady(Runnable action) {
        if (data.start == null || data.ready) { action.run(); return; }
        if (busy()) return;
        if (!a.usable()) { u.toast("请等待电脑连接"); return; }
        data.start.enqueue(action);
        if (!data.issue.isEmpty()) a.startup.retry(this);
        else a.startup.prepare(this);
        controls();
    }

    void refreshMenu() {
        if (composerMenu != null && composerMenu.showing()) composerMenu.refresh();
    }

    void catalog(Consumer<JSONObject> callback) {
        if (data.start == null) a.composerTools(data.file, callback);
        else data.start.catalog(done -> a.composerTools(data.file, done), callback);
    }

    void badge() { badge.setVisibility(a.badge() ? View.VISIBLE : View.GONE); }

    boolean menuBack() {
        if (composerMenu == null || !composerMenu.showing()) return false;
        composerMenu.back();
        return true;
    }

    String draft() { return input.getText().toString(); }
    boolean busy() { return upload != null || processing || changing || data.start != null && data.start.waiting(); }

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

    /** Protocol v3: background ACP mount finished; upgrade preview settings/capabilities in-place. */
    void sessionReady(JSONObject payload) {
        data.sessionReady(payload);
        cancelLoad();
        if (data.start != null) a.startup.ready(this);
        refreshMenu();
        render(false);
        wasReady = data.ready;
    }

    /** Protocol v3: live title or settings update pushed from desktop. */
    void metaUpdate(JSONObject payload) {
        data.metaUpdate(payload);
        refreshMenu();
        render(false);
    }

    void events(JSONArray events) {
        boolean urgent = false;
        boolean approvalArrived = false;
        boolean turnSettled = false;
        for (int i = 0; i < events.length(); i++) {
            JSONObject e = events.optJSONObject(i);
            if (e == null) continue;
            data.enqueue(e);
            String type = e.optString("type");
            if (!type.equals("message_update")) statusChanged = true;
            if (type.equals("extension_ui_request")) { urgent = true; approvalArrived = true; }
            if (type.equals("agent_settled") || type.equals("__rpc_exit__")) {
                urgent = true;
                aborting = false;
                if (type.equals("agent_settled") && !e.optBoolean("aborted")) turnSettled = true;
            }
            if (type.equals("agent_end")) aborting = false;
            if (type.startsWith("extension_ui") || type.equals("codex_ui_resolved")) urgent = true;
        }
        if (approvalArrived) action.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
        else if (turnSettled) {
            layout.performHapticFeedback(Build.VERSION.SDK_INT >= 30
                    ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY);
        }
        if (urgent) render(false);
        else if (!scheduled) {
            scheduled = true;
            long since = SystemClock.uptimeMillis() - lastPaintMs;
            if (since >= STREAM_FRAME_MS) layout.postOnAnimation(repaint);
            else a.main.postDelayed(frameTrigger, STREAM_FRAME_MS - since);
        }
    }

    private void postFrame() { layout.postOnAnimation(repaint); }

    private void paintEvents() {
        scheduled = false;
        lastPaintMs = SystemClock.uptimeMillis();
        data.flushText();
        if (statusChanged || transcript.panel.getVisibility() != View.VISIBLE) render(false);
        else transcript.update(false);
    }

    private boolean canSend() {
        if (data.start != null && !data.ready) return a.usable() && unstarted()
                && (TextUtils.getTrimmedLength(input.getText()) > 0 || !attachments.isEmpty());
        if (!a.usable() || upload != null || processing) return false;
        if (draftState.tool != null && (!data.composerTools || data.running)) return false;
        return ComposerActions.canSend(data, TextUtils.getTrimmedLength(input.getText()) > 0, !attachments.isEmpty());
    }

    private void updateSend() {
        u.enable(send, canSend());
        boolean empty = input.length() == 0 && attachments.isEmpty();
        send.setVisibility((data.running || data.queue.hasActive()) && empty ? View.GONE : View.VISIBLE);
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
        boolean elevated = data.elevated();
        if (cachedShieldElevated == null || cachedShieldElevated != elevated) {
            cachedShieldElevated = elevated;
            shield.setImageDrawable(u.glyph("shield", elevated ? u.danger : u.muted, 20));
        }
        shield.setContentDescription("权限 " + data.permissionLabel());
        u.enable(shield, fresh || permissionAvailable());
        planChip.setVisibility(data.planMode ? View.VISIBLE : View.GONE);
        u.enable(planChip, available() && data.planSupported);
        boolean swarmEnabled = data.swarmMode && data.swarmModeSupported && isAcp();
        swarmChip.setVisibility(swarmEnabled ? View.VISIBLE : View.GONE);
        if (swarmEnabled) {
            boolean swarmRunning = data.running;
            if (cachedSwarmChipRunning == null || cachedSwarmChipRunning != swarmRunning) {
                cachedSwarmChipRunning = swarmRunning;
                swarmChip.setText(swarmRunning ? "蜂群协作中" : "蜂群模式");
                swarmChip.setCompoundDrawablesRelativeWithIntrinsicBounds(
                        u.glyph("swarm", u.accent, 15), null,
                        swarmRunning ? null : u.glyph("close", u.accent, 13), null);
                swarmChip.setContentDescription(swarmRunning ? "蜂群协作中，轻触查看协作任务" : "蜂群模式已开启，轻触关闭");
            }
            u.enable(swarmChip, swarmRunning ? (a.usable() && data.ready) : (available() || fresh));
        }
        Drafts.Tool tool = draftState.tool;
        toolChip.setVisibility(tool == null ? View.GONE : View.VISIBLE);
        if (tool != null) {
            toolChip.setText(tool.name());
            toolChip.setContentDescription("移除 " + tool.name());
            toolChip.setMaxWidth(u.dp(Math.max(120, Math.min(260, a.getResources().getConfiguration().screenWidthDp - 140))));
            u.enable(toolChip, !busy());
        }
        boolean anyFlag = data.start != null || data.planMode || swarmEnabled || tool != null;
        flagsScroll.setVisibility(anyFlag ? View.VISIBLE : View.GONE);
        u.enable(model, fresh || (idle && data.models.length() > 0));
        u.enable(effort, idle || fresh);
        u.enable(fast, idle || fresh);
        u.enable(swarm, (available() || fresh) && data.swarmModeSupported && isAcp());
        boolean showStop = (data.running || data.queue.hasActive()) && a.usable() && data.ready;
        stop.setVisibility(showStop ? View.VISIBLE : View.GONE);
        u.enable(stop, showStop && !aborting);
        send.setContentDescription(data.running ? "补充指令" : "发送");
        String hint = !a.usable() && !connecting() ? "等待电脑连接…" : !data.approvals.isEmpty() ? "请先处理上方的请求"
                : data.running ? (isAcp() ? "中断生成并补充指令" : "补充指令") : "发送消息";
        if (!TextUtils.equals(input.getHint(), hint)) input.setHint(hint);
    }

    private boolean connecting() { return data.start != null && a.connecting(); }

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
        a.main.removeCallbacks(frameTrigger);
        layout.removeCallbacks(repaint);
        lastPaintMs = SystemClock.uptimeMillis();
        data.flushText();
        title.setText(data.title.isEmpty() ? "新会话" : data.title);
        project.setText(projectLabel());
        host.setText(a.selected.name);
        boolean usable = a.usable();
        if (cachedConnUsable == null || cachedConnUsable != usable) {
            cachedConnUsable = usable;
            connection.setBackground(u.shape(usable ? 0xff24ad68 : u.muted, 4, 0));
        }
        connection.setContentDescription(a.connectionLabel());
        boolean blank = data.rows.isEmpty() && !data.hasMore && data.queue.isEmpty();
        placeholder.setVisibility(blank ? View.VISIBLE : View.GONE);
        placeholder.setText(!usable && !connecting() ? a.connectionLabel() + "\n轻触重新连接"
                : !data.issue.isEmpty() ? data.issue
                : data.start != null ? "想让电脑做些什么？"
                : !data.ready ? "正在同步会话…"
                : data.running ? "正在处理…" : "想让电脑做些什么？");
        transcript.panel.setVisibility(blank ? View.GONE : View.VISIBLE);
        transcript.update(latest);
        u.enable(older, data.ready && !fetching);
        older.setText(fetching ? "正在加载…" : "加载更早的消息");
        boolean hasSelectionWarn = !data.selectionError.isEmpty() && usable;
        String tip = !usable ? a.connectionLabel()
                : !data.issue.isEmpty() ? data.issue
                : hasSelectionWarn ? data.selectionError
                : draftState.tool != null && data.ready && !data.composerTools ? "请移除已选工具或更新电脑端"
                : data.running && !data.steerAttachments && !attachments.isEmpty() ? "当前电脑端需等本轮结束后才能发送附件"
                : aborting ? "正在停止…"
                : changing ? "正在切换…"
                : data.previewOnly ? "正在预热会话…"
                : "";
        progress.setText(tip);
        progress.setTextColor(hasSelectionWarn ? u.warn : u.muted);
        progress.setVisibility(tip.isEmpty() || (blank && attachments.isEmpty() && !hasSelectionWarn) ? View.GONE : View.VISIBLE);
        if (activePrompt != null && (!data.approvals.containsKey(promptId) || !usable)) activePrompt.dialog.dismiss();
        if (data.approvals.isEmpty()) action.setVisibility(View.GONE);
        else {
            action.setVisibility(View.VISIBLE);
            action.setText(a.getString(R.string.pending_approval,
                    data.approvals.values().iterator().next().optString("title", "需要你的回复")));
            u.enable(action, usable && data.ready);
        }
        badge();
        model.setText(data.modelLabel());
        effort.setText(levelLabel(data.effort));
        effort.setVisibility(data.levels.length() > 1 ? View.VISIBLE : View.GONE);
        fast.setVisibility(isCodex() && !data.running ? View.VISIBLE : View.GONE);
        boolean fastEnabled = data.fastMode && data.model.optBoolean("fastAvailable");
        if (cachedFastEnabled == null || cachedFastEnabled != fastEnabled) {
            cachedFastEnabled = fastEnabled;
            fast.setImageDrawable(u.glyph("fast", fastEnabled ? u.accent : u.muted, 20));
            fast.setBackground(u.ripple(fastEnabled ? u.tint : 0, 20, 0));
        }
        fast.setContentDescription(fastEnabled ? "Fast 已开启，切换到标准速度" : "开启 Fast 模式");
        fast.setTooltipText(fastEnabled ? "Fast 已开启" : "Fast 模式");
        boolean showSwarm = data.swarmModeSupported && isAcp() && !data.running;
        swarm.setVisibility(showSwarm ? View.VISIBLE : View.GONE);
        boolean swarmEnabled = data.swarmMode && data.swarmModeSupported && isAcp();
        if (cachedSwarmEnabled == null || cachedSwarmEnabled != swarmEnabled) {
            cachedSwarmEnabled = swarmEnabled;
            swarm.setImageDrawable(u.glyph("swarm", swarmEnabled ? u.accent : u.muted, 20));
            swarm.setBackground(u.ripple(swarmEnabled ? u.tint : 0, 20, swarmEnabled ? u.accentLine : 0));
        }
        if (cachedComposerSwarm == null || cachedComposerSwarm != swarmEnabled) {
            cachedComposerSwarm = swarmEnabled;
            composer.setBackground(u.shape(u.bg, 25, swarmEnabled ? u.accentLine : u.line));
        }
        swarm.setSelected(swarmEnabled);
        swarm.setContentDescription(swarmEnabled ? "蜂群模式已开启，轻触关闭" : "开启蜂群模式");
        swarm.setTooltipText(swarmEnabled ? "蜂群模式已开启" : "蜂群模式");
        transfer.setVisibility(processing || upload != null ? View.VISIBLE : View.GONE);
        if (processing) transfer.setText("正在准备附件…");
        controls();
    }

    /** Unified optimistic send across Turn 1, idle Turn N, and mid-turn steer. */
    private void submit() {
        if (!canSend()) return;
        String text = draft().trim();
        send.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
        if (draftState.tool == null && attachments.isEmpty() && isCodex() && text.matches("(?i)/fast( +(on|off|status))?")) {
            String op = text.toLowerCase(java.util.Locale.ROOT);
            if (op.endsWith("status")) u.toast(speedLabel());
            else setFast(op.endsWith("on") || !op.endsWith("off") && !data.fastMode);
            input.setText("");
            return;
        }
        String clientMsgId = UUID.randomUUID().toString();
        List<Attachment> submitted = new ArrayList<>(attachments);
        Drafts.Tool selectedTool = draftState.tool;
        boolean steer = data.running;
        List<Conversation.Picture> pictures = new ArrayList<>();
        List<String> names = new ArrayList<>();
        for (Attachment item : submitted) {
            if (item.file() != null) names.add(item.name());
            else pictures.add(new Conversation.Picture("", item.image(), "image/jpeg"));
        }
        Conversation.Row row = data.enqueueMessage(text, pictures, names, clientMsgId, steer);
        PendingSubmission sub = new PendingSubmission(clientMsgId, text, selectedTool, submitted, row, steer);
        pendingSubmissions.put(row, sub);
        if (data.start != null) activeStartSubmission = sub;
        // Optimistically clear input & attachment tray immediately so chat feels instant!
        input.setText("");
        attachments.clear();
        draftState.tool = null;
        refreshCards();
        render(true);
        whenReady(() -> dispatchSubmission(sub));
    }

    private void dispatchSubmission(PendingSubmission sub) {
        if (activeStartSubmission == sub) activeStartSubmission = null;
        if (data.start != null && !available()) {
            failSubmission(sub, "会话已变化");
            return;
        }
        if (sub.tool != null && !data.composerTools) {
            failSubmission(sub, "不支持所选工具");
            return;
        }
        String type = data.running ? "steer" : sub.tool != null ? "prompt_with_tool" : "prompt";
        JSONArray images = new JSONArray();
        List<Attachment> docs = new ArrayList<>();
        for (Attachment item : sub.attachments) {
            if (item.file() != null) docs.add(item);
            else images.put(obj("mediaType", "image/jpeg", "data", item.image()));
        }
        if (!docs.isEmpty() && !data.fileUploads) {
            failSubmission(sub, "需更新电脑端");
            return;
        }
        a.claim(data);
        if (docs.isEmpty()) sendPrompt(sub, type, images, null);
        else {
            uploadingSub = sub;
            upload = new AttachmentUpload(a, data.file, docs, transfer::setText, id -> {
                upload = null;
                uploadingSub = null;
                if (id == null || !a.current(this) || !ComposerActions.canFinishUpload(data, type)) {
                    if (id != null && a.current(this) && a.usable())
                        a.uploadCommand(data.file, obj("type", "upload_cancel", "uploadId", id), ignored -> {});
                    failSubmission(sub, id == null ? "上传失败" : "会话已变化");
                } else sendPrompt(sub, type, images, id);
            });
            render(false);
            upload.start();
        }
    }

    private void sendPrompt(PendingSubmission sub, String type, JSONArray images, String uploadId) {
        String body = sub.text.isEmpty() ? (uploadId == null ? "[图片]" : "[附件]") : sub.text;
        JSONObject prompt = obj("type", type, "message", body, "images", images, "uploadId", uploadId,
                "toolId", sub.tool == null ? null : sub.tool.id(), "clientMsgId", sub.clientMsgId);
        a.command(data.file, prompt, result -> {
            if (result != null) {
                pendingSubmissions.remove(sub.row);
                data.queue.accept(sub.row, data.running);
                sub.attachments.forEach(Attachment::discard);
            } else {
                if (uploadId != null && a.current(this) && a.usable())
                    a.uploadCommand(data.file, obj("type", "upload_cancel", "uploadId", uploadId), ignored -> {});
                data.queue.fail(sub.row, "未送达");
            }
            if (a.current(this)) render(false);
        });
    }

    private void failSubmission(PendingSubmission sub, String reason) {
        data.queue.fail(sub.row, reason);
        render(false);
    }

    /** Retry a failed or missed optimistic message in place. */
    void retryQueued(MessageQueue.Item item) {
        if (!a.usable()) { u.toast("请等待电脑连接"); return; }
        Conversation.Row row = item.row();
        PendingSubmission old = pendingSubmissions.remove(row);
        String newId = UUID.randomUUID().toString();
        long after = data.rows.stream().mapToLong(r -> r.time).max().orElse(0);
        boolean steer = data.running;
        data.queue.retry(row, after, newId, steer);
        List<Attachment> savedAttachments = old != null ? old.attachments : Collections.emptyList();
        Drafts.Tool savedTool = old != null ? old.tool : null;
        PendingSubmission next = new PendingSubmission(newId, row.text, savedTool, savedAttachments, row, steer);
        pendingSubmissions.put(row, next);
        if (data.start != null) activeStartSubmission = next;
        render(true);
        whenReady(() -> dispatchSubmission(next));
    }

    /** Move a failed or missed message back into the editor for quick editing. */
    void editQueued(MessageQueue.Item item) {
        Conversation.Row row = item.row();
        PendingSubmission sub = pendingSubmissions.remove(row);
        if (data.queue.remove(row)) {
            if (sub != null && !sub.attachments.isEmpty()) {
                attachments.addAll(sub.attachments);
                refreshCards();
            }
            if (sub != null && sub.tool != null && draftState.tool == null) draftState.tool = sub.tool;
            FirstMessage.restore(input, row.text);
            input.setSelection(input.length());
            inputFocus();
        }
        render(false);
    }

    void removeQueued(MessageQueue.Item item) {
        PendingSubmission sub = pendingSubmissions.remove(item.row());
        if (sub != null) sub.attachments.forEach(Attachment::discard);
        data.queue.remove(item.row());
        render(false);
    }

    /** Retry the most recent user message after an assistant error row. */
    void retryLast() {
        if (!a.usable() || data.running) return;
        for (int i = data.rows.size() - 1; i >= 0; i--) {
            Conversation.Row r = data.rows.get(i);
            if (!r.user || r.text.isEmpty()) continue;
            String clientMsgId = UUID.randomUUID().toString();
            Conversation.Row optimistic = data.enqueueMessage(r.text, Collections.emptyList(), Collections.emptyList(), clientMsgId, false);
            PendingSubmission sub = new PendingSubmission(clientMsgId, r.text, null, Collections.emptyList(), optimistic, false);
            pendingSubmissions.put(optimistic, sub);
            render(true);
            whenReady(() -> dispatchSubmission(sub));
            return;
        }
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

    private void onSwarmButtonTap() {
        swarm.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
        toggleSwarm();
    }

    private void onSwarmChipTap() {
        if (data.running) {
            if (a.usable() && data.ready) agents();
            return;
        }
        swarmChip.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
        toggleSwarm();
    }

    void toggleSwarm() {
        setSwarm(!data.swarmMode);
    }

    void setSwarm(boolean enabled) {
        if (!isAcp() || !data.swarmModeSupported) { u.toast("当前会话不支持蜂群模式"); return; }
        if (data.running) { u.toast("请等本轮完成后再切换蜂群模式"); return; }
        if (!available() && !unstarted()) { u.toast("当前无法切换蜂群模式"); return; }
        if (data.swarmMode == enabled) return;
        change(obj("type", "set_acp_swarm_mode", "enabled", enabled));
    }

    static String agentStatusLabel(String status) {
        if (status == null) return "";
        return switch (status.toLowerCase(java.util.Locale.ROOT).trim()) {
            case "working" -> "工作中";
            case "running" -> "运行中";
            case "waiting", "idle" -> "等待中";
            case "completed", "done" -> "已完成";
            case "stopped" -> "已停止";
            case "killed" -> "已结束";
            case "failed", "error" -> "异常";
            default -> status.trim();
        };
    }

    static String agentSubtitle(String model, String kernel) {
        String m = model == null ? "" : model.trim();
        String k = switch (kernel == null ? "" : kernel.toLowerCase(java.util.Locale.ROOT).trim()) {
            case "agy", "antigravity", "antigravity-acp" -> "AGY";
            case "codex", "codex-app-server" -> "Codex";
            case "pi" -> "Pi";
            default -> kernel == null ? "" : kernel.trim();
        };
        if (m.isEmpty()) return k;
        if (k.isEmpty()) return m;
        return m + " · " + k;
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
            if (data.fullAccess || !data.running) {
                String label = data.permissionLabel();
                sheet.item(label.isEmpty() ? "权限" : "权限   ·   " + label, false, () -> toggleMenu(ComposerMenu.Kind.PERMISSION));
            }
            if (!data.running) {
                if (data.planSupported) sheet.item(data.planMode ? "关闭计划模式" : "开启计划模式", false, this::togglePlan);
                if (data.swarmModeSupported && isAcp()) sheet.item(data.swarmMode ? "关闭蜂群模式" : "开启蜂群模式", false, this::toggleSwarm);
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
            boolean acpSwarm = isAcp() && data.swarmModeSupported;
            String summary = "";
            if (tasks.length() > 0) {
                summary = acpSwarm
                        ? (data.swarmMode ? "蜂群模式已开启" : "蜂群模式已关闭") + " · " + tasks.length() + " 个协作任务"
                        : "共 " + tasks.length() + " 个协作任务";
            } else if (!data.swarmSteps.isEmpty()) {
                summary = "蜂群协作中 · 本轮已调度 " + data.swarmSteps.size() + " 步";
            } else if (acpSwarm) {
                summary = data.swarmMode ? "蜂群模式已开启 · 发送复杂任务即可多代理协作" : "蜂群模式未开启";
            }
            if (!summary.isEmpty()) {
                boolean activeCapsule = (acpSwarm && data.swarmMode) || !data.swarmSteps.isEmpty() || tasks.length() > 0;
                LinearLayout capsule = u.add(sheet.body, u.row(), W, W);
                capsule.setBackground(u.shape(activeCapsule ? u.tint : u.soft, 14, activeCapsule ? u.accentLine : 0));
                u.pad(capsule, 12, 8);
                u.margin(capsule, 6, 2, 6, 12);
                u.add(capsule, u.icon("swarm", activeCapsule ? u.accent : u.muted, 16), 18, 18);
                u.gap(capsule, 7);
                u.add(capsule, u.text(summary, 13, activeCapsule ? u.accent : u.muted, true), W, W);
            }
            for (int i = 0; i < tasks.length(); i++) {
                JSONObject task = tasks.optJSONObject(i);
                if (task == null) continue;
                String id = task.optString("id");
                String rawName = task.optString("name").trim();
                String name = rawName.isEmpty() ? "协作任务" : rawName;
                String modelName = task.optString("model").trim();
                String kernelName = task.optString("kernel").trim();
                String rawStatus = task.optString("status").trim();
                String st = rawStatus.toLowerCase(java.util.Locale.ROOT);
                String alert = task.optString("alert").trim();
                boolean hasAlert = !alert.isEmpty();
                boolean dangerAlert = alert.contains("异常") || alert.contains("失败") || alert.contains("错误");
                boolean active = "working".equals(st) || "running".equals(st);
                boolean done = "completed".equals(st) || "done".equals(st);
                boolean failed = "failed".equals(st) || "error".equals(st) || "killed".equals(st);
                int dotColor = hasAlert ? (dangerAlert ? u.danger : u.warn)
                        : active ? u.accent : failed ? u.danger : u.muted;
                String pillText = hasAlert ? alert : agentStatusLabel(rawStatus);
                int pillBg = hasAlert ? (dangerAlert ? u.dangerSurface : u.warningSurface)
                        : (active || done) ? u.tint : failed ? u.dangerSurface : u.neutralPill;
                int pillFg = hasAlert ? (dangerAlert ? u.danger : u.warn)
                        : (active || done) ? u.accent : failed ? u.danger : u.muted;

                LinearLayout card = u.add(sheet.body, u.row(), M, W);
                card.setMinimumHeight(u.dp(58));
                card.setBackground(u.ripple(u.soft, 16, 0));
                u.pad(card, 14, 12);
                u.margin(card, 6, 0, 6, 8);
                View dot = u.add(card, new View(a), 8, 8);
                dot.setBackground(u.shape(dotColor, 4, 0));
                u.gap(card, 12);
                LinearLayout meta = u.add(card, u.col(), 0, W, 1);
                u.add(meta, u.label(name, 15, u.ink, true), M, W);
                String sub = agentSubtitle(modelName, kernelName);
                if (!sub.isEmpty()) {
                    u.gap(meta, 2);
                    u.add(meta, u.label(sub, 12.5f, u.muted, false), M, W);
                }
                if (!pillText.isEmpty()) {
                    u.gap(card, 10);
                    TextView pill = u.add(card, u.label(pillText, 11.5f, pillFg, true), W, W);
                    pill.setBackground(u.shape(pillBg, 10, 0));
                    u.pad(pill, 8, 3);
                }
                card.setOnClickListener(v -> {
                    sheet.dialog.dismiss();
                    Ui.Sheet actions = u.new Sheet(name);
                    String detail = !sub.isEmpty() && hasAlert ? sub + "\n" + alert
                            : !sub.isEmpty() ? sub : alert;
                    if (!detail.isEmpty()) actions.detail(detail);
                    actions.item("催办任务", false, () -> agentAction(id, "nudge", ""));
                    actions.item("切换模型并继续", false, () -> {
                        Ui.Sheet models = u.new Sheet("选择模型 · 将中断并继续原任务");
                        JSONArray options = Conversation.array(info, "agy".equals(kernelName) ? "swarmModels" : "models");
                        if (options.length() == 0) models.detail("暂无可切换模型");
                        for (int n = 0; n < options.length(); n++) {
                            String modelId = options.optString(n);
                            models.item(modelId, false, () -> agentAction(id, "switch-model", modelId));
                        }
                        models.show();
                    });
                    actions.show();
                });
            }
            if (tasks.length() == 0 && !data.swarmSteps.isEmpty()) {
                TextView sec = u.add(sheet.body, u.label("本轮蜂群动态", 12.5f, u.muted, true), M, W);
                u.pad(sec, 8, 4, 8, 6);
                LinearLayout stepBox = u.add(sheet.body, u.col(), M, W);
                stepBox.setBackground(u.shape(u.soft, 16, u.line));
                u.pad(stepBox, 14, 10);
                u.margin(stepBox, 6, 0, 6, 8);
                for (Conversation.SwarmStep step : data.swarmSteps) {
                    LinearLayout item = u.add(stepBox, u.row(), M, W);
                    u.pad(item, 0, 4);
                    FrameLayout slot = u.add(item, new FrameLayout(a), 14, 14);
                    if (step.running()) {
                        View runningDot = new View(a);
                        runningDot.setBackground(u.shape(u.accent, 4, 0));
                        slot.addView(runningDot, new FrameLayout.LayoutParams(u.dp(7), u.dp(7), Gravity.CENTER));
                    } else if (step.failed()) {
                        slot.addView(u.icon("close", u.danger, 11),
                                new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
                    } else {
                        slot.addView(u.icon("check", u.muted, 12),
                                new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
                    }
                    u.gap(item, 8);
                    int color = step.failed() ? u.danger : step.running() ? u.ink : u.muted;
                    u.add(item, u.label(step.label(), 13, color, step.running()), 0, W, 1);
                }
            } else if (tasks.length() == 0) {
                LinearLayout emptyBox = u.add(sheet.body, u.col(), M, W);
                emptyBox.setGravity(Gravity.CENTER_HORIZONTAL);
                u.pad(emptyBox, 16, 20);
                u.add(emptyBox, u.icon("swarm", u.muted, 28), 32, 32);
                u.gap(emptyBox, 8);
                TextView emptyText = u.add(emptyBox, u.text("当前会话暂无协作任务", 14, u.muted, false), W, W);
                emptyText.setGravity(Gravity.CENTER);
                if (acpSwarm && !data.swarmMode && (available() || unstarted())) {
                    TextView enableBtn = u.add(sheet.body, u.button("开启蜂群模式", false, () -> {
                        sheet.dialog.dismiss();
                        setSwarm(true);
                    }), M, W);
                    u.margin(enableBtn, 6, 4, 6, 4);
                }
            }
            sheet.show();
        });
    }

    private void agentAction(String id, String action, String modelId) {
        a.command(data.file, obj("type", "agent_control", "action", action, "id", id, "model", modelId),
                result -> { if (result != null && a.current(this)) u.toast("已发送"); });
    }

    void change(JSONObject cmd) {
        whenReady(() -> applyChange(cmd));
    }

    /** Optimistically update UI chips on settings switch, rolling back cleanly if desktop rejects. */
    private void applyChange(JSONObject cmd) {
        if (!available()) { u.toast("会话状态已变化，设置未修改"); return; }
        boolean first = data.start != null;
        boolean empty = first || (data.rows.isEmpty() && !data.hasMore && data.queue.isEmpty());
        // Capture rollback state
        JSONObject prevModel = data.model;
        String prevBackend = data.backend, prevEffort = data.effort, prevPerm = data.permission;
        JSONArray prevLevels = data.levels;
        boolean prevPlan = data.planMode, prevFast = data.fastMode, prevSwarm = data.swarmMode, prevSwarmSupported = data.swarmModeSupported;

        // Apply optimistic local update immediately so the chip flips in 0ms.
        String cmdType = cmd.optString("type");
        String reqProvider = cmd.optString("provider");
        String reqModelId = cmd.optString("modelId");
        String reqLevel = cmd.optString("level");
        switch (cmdType) {
            case "set_model" -> {
                String p = reqProvider, mid = reqModelId;
                for (int i = 0; i < data.models.length(); i++) {
                    JSONObject m = data.models.optJSONObject(i);
                    if (m != null && p.equals(m.optString("provider")) && mid.equals(m.optString("id"))) {
                        data.model = m;
                        data.backend = "codex-app-server".equals(p) ? "codex" : p;
                        if (m.has("levels")) data.levels = Conversation.array(m, "levels");
                        break;
                    }
                }
            }
            case "set_thinking_level" -> data.effort = cmd.optString("level");
            case "set_acp_mode", "set_codex_permission" -> data.permission = cmd.optString("mode");
            case "set_plan_mode" -> data.planMode = cmd.optBoolean("enabled");
            case "set_fast_mode" -> data.fastMode = cmd.optBoolean("enabled");
            case "set_acp_swarm_mode" -> data.swarmMode = cmd.optBoolean("enabled");
        }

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
            if (result == null) {
                // Rollback optimistic change on rejection/timeout.
                data.model = prevModel;
                data.backend = prevBackend;
                data.effort = prevEffort;
                data.levels = prevLevels;
                data.permission = prevPerm;
                data.planMode = prevPlan;
                data.fastMode = prevFast;
                data.swarmMode = prevSwarm;
                data.swarmModeSupported = prevSwarmSupported;
                render(false);
                return;
            }
            if (moved) {
                JSONObject snap = applied.optJSONObject("snapshot");
                JSONObject snapBundle = snap == null ? null : snap.optJSONObject("bundle");
                JSONObject snapState = snapBundle == null ? null : snapBundle.optJSONObject("state");
                JSONObject snapModel = snapState == null ? null : snapState.optJSONObject("model");
                String effProvider = snapModel != null && !snapModel.optString("provider").isEmpty()
                        ? snapModel.optString("provider") : reqProvider;
                String effModelId = snapModel != null && !snapModel.optString("id").isEmpty()
                        ? snapModel.optString("id") : reqModelId;
                String effEffort = snapState != null ? snapState.optString("thinkingLevel") : "";
                if (empty) {
                    a.retarget(data, applied);
                    if ("set_model".equals(cmdType)) a.rememberModelPreference(effProvider, effModelId, "", data);
                } else {
                    // Roll back optimistic model/settings on old session before open() caches it in sessionLru.
                    data.model = prevModel;
                    data.backend = prevBackend;
                    data.effort = prevEffort;
                    data.levels = prevLevels;
                    data.permission = prevPerm;
                    data.planMode = prevPlan;
                    data.fastMode = prevFast;
                    data.swarmMode = prevSwarm;
                    data.swarmModeSupported = prevSwarmSupported;
                    a.open(applied);
                    Chat opened = a.currentChat();
                    if ("set_model".equals(cmdType)) {
                        a.rememberModelPreference(effProvider, effModelId, "", opened != null ? opened.data : null);
                    }
                }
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
                if (applied.has("swarmMode")) {
                    data.swarmMode = applied.optBoolean("swarmMode");
                }
            }
            if ("set_model".equals(cmdType)) {
                String effProvider = data.model.optString("provider", reqProvider);
                String effModelId = data.model.optString("id", reqModelId);
                a.rememberModelPreference(effProvider, effModelId, "", data);
            } else if ("set_thinking_level".equals(cmdType)) {
                a.rememberModelPreference("", "", !data.effort.isEmpty() ? data.effort : reqLevel, data);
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

    private boolean permissionAvailable() {
        return a.usable() && data.ready && (data.fullAccess || !data.running && !busy());
    }

    void toggleMenu(ComposerMenu.Kind kind) {
        if (kind == ComposerMenu.Kind.MODEL) {
            if (composerMenu != null) composerMenu.close();
            ComposerMenu.openModelSheet(a, this);
            return;
        }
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
        PendingSubmission sub = uploadingSub;
        uploadingSub = null;
        if (sub != null) {
            pendingSubmissions.remove(sub.row);
            data.queue.remove(sub.row);
            attachments.addAll(sub.attachments);
            if (sub.tool != null && draftState.tool == null) draftState.tool = sub.tool;
            FirstMessage.restore(input, sub.text);
            refreshCards();
        }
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

    /** Immediate haptic + disabled stopping state; let desktop agent_settled settle cleanly without forcing full refresh. */
    private void abort() {
        if (aborting) return;
        stop.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
        aborting = true;
        render(false);
        a.command(data.file, obj("type", "abort"), result -> {
            if (!a.current(this)) return;
            if (result == null) {
                aborting = false;
                render(false);
            }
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
                transcript.prependWithAnchor(() -> data.prepend(page));
            }
            render(false);
        });
    }
}
