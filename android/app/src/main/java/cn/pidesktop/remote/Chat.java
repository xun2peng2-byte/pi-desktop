package cn.pidesktop.remote;

import android.content.Intent;
import android.content.res.Configuration;
import android.graphics.Color;
import android.graphics.Typeface;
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
import android.view.animation.DecelerateInterpolator;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.recyclerview.widget.RecyclerView;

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

/** Owns one conversation page: minimalist ChatGPT top bar, start screen, transcript, and floating pill composer. */
final class Chat {
    private static final int LOAD_TIMEOUT_MS = 20000, STREAM_FRAME_MS = 16;

    final LinearLayout layout;
    final Conversation data;
    final RemoteFiles files;
    final Drafts.Draft draftState;

    private final Ui u;
    private final MainActivity a;
    private final Transcript transcript;
    private RecyclerView transcriptList;

    // Top App Bar
    private final FrameLayout header;
    private final FrameLayout side;
    private final View badge, connection, headerDivider;
    private final LinearLayout modelPill;
    private final TextView modelTitle;
    private final ImageView overflowBtn;

    // Start / Empty Screen
    private final LinearLayout startScreen;
    private final TextView startGreeting, startContextText;
    private final View startContextDot;
    private final LinearLayout startContextChip;
    private final HorizontalScrollView startersScroll;

    // Status & Approval
    private final TextView older, progress, transfer;
    private final LinearLayout approvalCard;
    private final TextView approvalTitle;

    // Floating Pill Composer
    private final LinearLayout composer, tools;
    private final HorizontalScrollView tray;
    private final LinearLayout cards;
    private final EditText input;
    private final ImageView plusBtn, steerBtn;
    private final LinearLayout modePill, secondaryPill;
    private final ImageView modeIcon, secondaryIcon;
    private final TextView modeText, secondaryText;
    private final FrameLayout primaryBtn;
    private final ImageView sendIcon, stopIcon;

    private final List<Attachment> attachments;
    private ComposerMenu composerMenu;
    private AttachmentUpload upload;
    private final Runnable repaint = this::paintEvents;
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
    private boolean headerDividerVisible;
    private Boolean lastBlank;

    // Equality guards for high-frequency streaming renders
    private Integer cachedConnState;
    private String cachedModelText, cachedTip, cachedApprovalText, cachedStartGreeting, cachedStartContext;
    private String cachedModeLabel, cachedModeIcon, cachedSecondaryKey, cachedOlderText;
    private Boolean cachedTipWarn, cachedModeActive, cachedBadgeVisible, cachedSteerVisible;
    private ComposerActions.PrimaryAction cachedPrimaryAction;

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
        layout.setBackgroundColor(u.bg);

        // ---------------------------------------------------------------------
        // 1. Minimalist ChatGPT Top App Bar (56dp + dynamic 1dp scroll divider)
        // ---------------------------------------------------------------------
        header = u.add(layout, new FrameLayout(a), M, 56);
        header.setBackgroundColor(u.bg);

        FrameLayout bar = new FrameLayout(a);
        u.pad(bar, 8, 0, 8, 0);
        header.addView(bar, new FrameLayout.LayoutParams(M, M));

        // Left: 44dp staggered 2-line sidebar icon + subtle 6dp emerald badge
        side = new FrameLayout(a);
        ImageView openSidebar = u.action("sidebar", "打开会话列表", a::openSidebar);
        openSidebar.setImageDrawable(u.glyph("sidebar", u.ink, 22));
        side.addView(openSidebar, new FrameLayout.LayoutParams(u.dp(44), u.dp(44), Gravity.CENTER));
        badge = new View(a);
        badge.setBackground(u.circle(u.ok, 0));
        FrameLayout.LayoutParams badgeLp = new FrameLayout.LayoutParams(u.dp(6), u.dp(6), Gravity.TOP | Gravity.END);
        badgeLp.topMargin = u.dp(9);
        badgeLp.setMarginEnd(u.dp(7));
        side.addView(badge, badgeLp);
        bar.addView(side, new FrameLayout.LayoutParams(u.dp(44), u.dp(44), Gravity.START | Gravity.CENTER_VERTICAL));

        // Center: 36dp interactive Model Selector Pill (dot + model + chevron)
        modelPill = u.row();
        modelPill.setGravity(Gravity.CENTER);
        u.pad(modelPill, 12, 0, 10, 0);
        modelPill.setBackground(u.dark ? u.ripple(0, 18, 0) : u.ripple(u.bg, 18, u.hairline));
        connection = u.add(modelPill, new View(a), 6, 6);
        u.gap(modelPill, 6);
        modelTitle = u.add(modelPill, u.label("", 15.5f, u.ink, true), W, W);
        u.gap(modelPill, 4);
        u.add(modelPill, u.icon("down", u.textSecondary, 14), 14, 14);
        modelPill.setContentDescription("切换模型与模式，长按管理电脑");
        modelPill.setOnClickListener(v -> {
            u.hapticTap(v);
            openModelSheet();
        });
        modelPill.setOnLongClickListener(v -> {
            u.haptic(v, HapticFeedbackConstants.LONG_PRESS);
            a.devices();
            return true;
        });
        bar.addView(modelPill, new FrameLayout.LayoutParams(W, u.dp(36), Gravity.CENTER));

        // Right: 44dp square-pen New Chat icon + subtle overflow on active chats
        LinearLayout rightActions = u.row();
        ImageView newChatBtn = u.add(rightActions, u.action("new", "新建会话", a::newChatFromHere), 44, 44);
        newChatBtn.setImageDrawable(u.glyph("new", u.ink, 21));
        overflowBtn = u.add(rightActions, u.action("menu", "会话选项", this::options), 36, 44);
        overflowBtn.setImageDrawable(u.glyph("menu", u.textSecondary, 18));
        overflowBtn.setVisibility(View.GONE);
        bar.addView(rightActions, new FrameLayout.LayoutParams(W, u.dp(44), Gravity.END | Gravity.CENTER_VERTICAL));

        // 1dp bottom hairline divider that fades in ONLY when transcript is scrolled
        headerDivider = u.dividerView();
        headerDivider.setAlpha(0f);
        header.addView(headerDivider, new FrameLayout.LayoutParams(M, Math.max(1, u.dp(1)), Gravity.BOTTOM));

        // ---------------------------------------------------------------------
        // 2. Messages Container (Start Screen <-> Transcript 180ms Crossfade)
        // ---------------------------------------------------------------------
        FrameLayout messages = u.add(layout, new FrameLayout(a), M, 0, 1);

        older = u.label("加载更早的消息", 13f, u.muted, false);
        older.setGravity(Gravity.CENTER);
        older.setMinHeight(u.dp(44));
        older.setBackground(u.ripple(0, 16, 0));
        older.setOnClickListener(v -> older());

        // Serene ChatGPT Start / Empty Screen
        startScreen = u.col();
        startScreen.setGravity(Gravity.CENTER);
        u.pad(startScreen, 0, 12, 0, 24);
        startScreen.setOnClickListener(v -> {
            if (!a.usable()) a.connect();
            else if (data.start != null && !data.issue.isEmpty()) a.startup.retry(this);
            else if (!data.ready && !data.isPending()) a.refresh();
            else inputFocus();
        });

        // 52dp PI Brand Mark circle with stylized π glyph + emerald dot
        FrameLayout brandCircle = u.add(startScreen, new FrameLayout(a), 52, 52);
        brandCircle.setBackground(u.circle(u.dark ? 0xFF262626 : 0xFFF5F5F5, 0));
        ImageView piGlyph = u.icon("pi", u.ink, 26);
        brandCircle.addView(piGlyph, new FrameLayout.LayoutParams(u.dp(28), u.dp(28), Gravity.CENTER));
        View piDot = new View(a);
        piDot.setBackground(u.circle(u.ok, 0));
        FrameLayout.LayoutParams piDotLp = new FrameLayout.LayoutParams(u.dp(5), u.dp(5), Gravity.BOTTOM | Gravity.END);
        piDotLp.setMarginEnd(u.dp(11));
        piDotLp.bottomMargin = u.dp(13);
        brandCircle.addView(piDot, piDotLp);

        u.gap(startScreen, 16);

        // 24sp SemiBold Greeting
        startGreeting = u.add(startScreen, u.text("有什么可以帮您？", 24f, u.ink, true), W, W);
        startGreeting.setTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD));
        startGreeting.setLetterSpacing(-0.02f);
        startGreeting.setGravity(Gravity.CENTER);
        u.pad(startGreeting, 24, 0);

        // Subtle active host & project subtitle chip
        startContextChip = u.add(startScreen, u.row(), W, 30);
        startContextChip.setGravity(Gravity.CENTER);
        startContextChip.setBackground(u.ripplePill(u.surface, u.hairline));
        u.pad(startContextChip, 12, 0, 10, 0);
        u.margin(startContextChip, 24, 10, 24, 0);
        startContextDot = u.add(startContextChip, new View(a), 6, 6);
        u.gap(startContextChip, 6);
        startContextText = u.add(startContextChip, u.label("", 12.5f, u.textSecondary, false), W, W);
        startContextText.setMaxWidth(u.dp(240));
        u.gap(startContextChip, 4);
        u.add(startContextChip, u.icon("down", u.muted, 12), 12, 12);
        startContextChip.setOnClickListener(v -> {
            u.hapticTap(v);
            if (unstarted() && a.projects().size() > 1) ComposerMenu.openProjectSheet(a, this);
            else a.devices();
        });
        startContextChip.setOnLongClickListener(v -> {
            u.haptic(v, HapticFeedbackConstants.LONG_PRESS);
            a.devices();
            return true;
        });

        u.gap(startScreen, 18);

        // Horizontally scrollable rounded 38dp Quick-Action Prompt Starter Chips
        startersScroll = u.add(startScreen, new HorizontalScrollView(a), W, W);
        startersScroll.setHorizontalScrollBarEnabled(false);
        startersScroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
        startersScroll.setClipToPadding(false);
        u.pad(startersScroll, 16, 4, 16, 4);
        LinearLayout starterRow = u.row();
        for (StartPage.Starter starter : StartPage.starters()) {
            LinearLayout chip = u.add(starterRow, u.row(), W, 38);
            chip.setBackground(u.ripple(u.composerBg, 20, u.hairline));
            u.pad(chip, 14, 0);
            u.margin(chip, 0, 0, 8, 0);
            u.add(chip, u.icon(starter.icon(), u.textSecondary, 15), 16, 16);
            u.gap(chip, 6);
            u.add(chip, u.label(starter.label(), 13.5f, u.ink, false), W, W);
            chip.setContentDescription(starter.label());
            chip.setOnClickListener(v -> {
                u.hapticTap(v);
                applyStarter(starter);
            });
        }
        startersScroll.addView(starterRow, new FrameLayout.LayoutParams(W, W));

        messages.addView(startScreen, new FrameLayout.LayoutParams(M, M));

        transcript = new Transcript(this, u, older, sharedCommandDetails);
        messages.addView(transcript.panel, new FrameLayout.LayoutParams(M, M));
        attachTranscriptScrollListener();

        // ---------------------------------------------------------------------
        // 3. Status Tip & Floating Elevated Approval Card
        // ---------------------------------------------------------------------
        progress = u.add(layout, u.label("", 12.5f, u.muted, false), M, 28);
        u.pad(progress, 20, 0);
        progress.setOnClickListener(v -> {
            if (!a.usable()) a.connect();
            else if (!data.selectionError.isEmpty()) openModelSheet();
            else a.refresh();
        });

        approvalCard = u.add(layout, u.row(), M, W);
        approvalCard.setBackground(u.ripple(u.warningSurface, 16, u.dark ? 0xFF5A4018 : 0xFFF3D5A5));
        approvalCard.setElevation(u.dp(2));
        u.pad(approvalCard, 14, 11);
        u.margin(approvalCard, 12, 4, 12, 6);
        u.add(approvalCard, u.icon("shield", u.warn, 19), 22, 22);
        u.gap(approvalCard, 10);
        approvalTitle = u.add(approvalCard, u.text("", 14f, u.ink, true), 0, W, 1);
        approvalTitle.setMaxLines(2);
        approvalTitle.setEllipsize(TextUtils.TruncateAt.END);
        u.gap(approvalCard, 10);
        TextView approveCta = u.add(approvalCard, u.label("处理", 13f, u.dark ? 0xFF171717 : Color.WHITE, true), W, 30);
        approveCta.setGravity(Gravity.CENTER);
        approveCta.setBackground(u.pill(u.warn, 0));
        u.pad(approveCta, 12, 0);
        approvalCard.setOnClickListener(v -> {
            u.hapticTap(v);
            approve();
        });
        approvalCard.setVisibility(View.GONE);

        // ---------------------------------------------------------------------
        // 4. ChatGPT Floating Pill Composer (28dp radius, 12dp H / 8dp B margin)
        // ---------------------------------------------------------------------
        composer = u.add(layout, u.col(), M, W);
        u.margin(composer, 12, 4, 12, 8);
        u.pad(composer, 10, 6, 10, 8);
        composer.setBackground(u.shape(u.composerBg, 28, u.elevatedBorder));
        composer.setElevation(u.dp(2));
        if (!u.dark && Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            composer.setOutlineAmbientShadowColor(0x14000000);
            composer.setOutlineSpotShadowColor(0x22000000);
        }

        attachments = draft.attachments;

        // Attachment & tool chip tray (inside top of pill)
        tray = u.add(composer, new HorizontalScrollView(a), M, W);
        tray.setHorizontalScrollBarEnabled(false);
        tray.setOverScrollMode(View.OVER_SCROLL_NEVER);
        tray.setClipToPadding(false);
        u.pad(tray, 4, 4, 4, 4);
        cards = u.row();
        tray.addView(cards, new FrameLayout.LayoutParams(W, W));

        transfer = u.add(composer, u.label("", 12.5f, u.accent, false), M, 30);
        u.pad(transfer, 8, 0);
        transfer.setOnClickListener(v -> cancelUpload());

        // Borderless auto-growing EditText (15.5sp, max 6 lines)
        input = u.add(composer, u.input(new EditText(a) {
            @Override public boolean onKeyPreIme(int key, KeyEvent event) {
                if (ComposerMenu.BACK_CALLBACK || key != KeyEvent.KEYCODE_BACK || composerMenu == null || !composerMenu.showing())
                    return super.onKeyPreIme(key, event);
                if (event.getAction() == KeyEvent.ACTION_UP) menuBack();
                return true;
            }
        }, "给 PI Remote 发消息"), M, W);
        input.setImeOptions(EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        input.setMinHeight(u.dp(40));
        input.setMaxLines(6);
        input.setVerticalScrollBarEnabled(true);
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(65536)});
        input.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        input.setLineSpacing(u.dp(2), 1.12f);
        u.pad(input, 8, 8, 8, 6);
        input.setText(draft.text);
        input.setSelection(input.length());
        input.setOnKeyListener((view, key, event) -> {
            if (key != KeyEvent.KEYCODE_ENTER || !(event.isCtrlPressed() || event.isMetaPressed())
                    || BaseInputConnection.getComposingSpanStart(input.getText()) >= 0) return false;
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) submit();
            return true;
        });

        // De-cluttered Bottom Action Row: [+] [Active Mode Pill (max 1-2)] ... [Steer?] [Send <-> Stop]
        tools = u.add(composer, u.row(), M, 40);
        u.pad(tools, 2, 0, 2, 0);

        plusBtn = u.add(tools, u.action("add", "添加附件、命令与工作区", this::openPlusSheet), 34, 34);
        plusBtn.setImageDrawable(u.glyph("add", u.ink, 18));
        plusBtn.setBackground(u.rippleCircle(u.dark ? 0xFF333333 : u.surface, 0));

        u.gap(tools, 8);

        // Middle container holding at most 1-2 concise mode pills
        LinearLayout modeRow = u.add(tools, u.row(), 0, W, 1);

        modePill = u.add(modeRow, u.row(), W, 30);
        modePill.setGravity(Gravity.CENTER_VERTICAL);
        u.pad(modePill, 10, 0);
        modeIcon = u.add(modePill, u.icon("swarm", u.accentChipText, 14), 15, 15);
        modeText = u.add(modePill, u.label("自动", 12.5f, u.textSecondary, true), W, W);
        modePill.setContentDescription("模型与模式设置");
        modePill.setOnClickListener(v -> {
            u.hapticTap(v);
            if (data.running && data.swarmMode && isAcp() && a.usable() && data.ready) agents();
            else openModelSheet();
        });

        secondaryPill = u.add(modeRow, u.row(), W, 30);
        secondaryPill.setGravity(Gravity.CENTER_VERTICAL);
        u.pad(secondaryPill, 9, 0);
        u.margin(secondaryPill, 6, 0, 0, 0);
        secondaryIcon = u.add(secondaryPill, u.icon("plan", u.accentChipText, 13), 14, 14);
        u.gap(secondaryPill, 4);
        secondaryText = u.add(secondaryPill, u.label("", 12f, u.accentChipText, true), W, W);
        secondaryPill.setVisibility(View.GONE);

        // Secondary mid-turn steer/queue button (only visible when typing while running)
        steerBtn = u.add(tools, u.action("arrow", "发送补充指令", this::submit), 34, 34);
        steerBtn.setImageDrawable(u.glyph("arrow", u.ink, 16));
        steerBtn.setBackground(u.rippleCircle(u.dark ? 0xFF333333 : u.surface, u.hairline));
        u.margin(steerBtn, 6, 0, 6, 0);
        steerBtn.setVisibility(View.GONE);

        // Primary 36dp circular Send <-> Stop morph button
        primaryBtn = u.add(tools, new FrameLayout(a), 36, 36);
        u.margin(primaryBtn, 4, 0, 0, 0);
        sendIcon = u.icon("arrow", u.sendBtnDisabledFg, 18);
        stopIcon = u.icon("stop", u.sendBtnFg, 14);
        stopIcon.setAlpha(0f);
        stopIcon.setScaleX(0.72f);
        stopIcon.setScaleY(0.72f);
        primaryBtn.addView(sendIcon, new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
        primaryBtn.addView(stopIcon, new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
        primaryBtn.setOnClickListener(v -> onPrimaryActionTap());

        input.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                draftState.text = s.toString();
                if (s.length() > 0 && data.start != null && data.isPending() && data.issue.isEmpty()) {
                    a.startup.prepare(Chat.this);
                }
                updatePrimaryControls();
            }
        });

        refreshCards();
        resize(a.getResources().getConfiguration());
        watchLoad();
    }

    private void attachTranscriptScrollListener() {
        for (int i = 0; i < transcript.panel.getChildCount(); i++) {
            View child = transcript.panel.getChildAt(i);
            if (child instanceof RecyclerView rv) {
                transcriptList = rv;
                rv.addOnScrollListener(new RecyclerView.OnScrollListener() {
                    @Override public void onScrolled(RecyclerView view, int dx, int dy) {
                        setHeaderDividerVisible(view.canScrollVertically(-1));
                    }
                });
                break;
            }
        }
    }

    private void setHeaderDividerVisible(boolean visible) {
        if (headerDividerVisible == visible) return;
        headerDividerVisible = visible;
        headerDivider.animate().alpha(visible ? 1f : 0f).setDuration(140).start();
    }

    MainActivity activity() { return a; }

    private void applyStarter(StartPage.Starter starter) {
        if (data.start != null && data.isPending() && data.issue.isEmpty()) a.startup.prepare(this);
        input.setText(starter.prompt());
        input.setSelection(input.length());
        inputFocus();
        updatePrimaryControls();
    }

    void insertSlashCommand(String command) {
        String existing = input.getText().toString();
        String next = existing.trim().isEmpty() ? command + " " : command + " " + existing;
        input.setText(next);
        input.setSelection(input.length());
        inputFocus();
        updatePrimaryControls();
    }

    /** Programmatic helper for top bar tap & PreviewDemo visual verification. */
    Ui.Sheet openModelSheet() {
        if (data.start != null && data.isPending() && data.issue.isEmpty()) a.startup.prepare(this);
        if (composerMenu != null) composerMenu.close();
        composerMenu = new ComposerMenu(a, this, ComposerMenu.Kind.MODEL);
        composerMenu.open();
        return composerMenu.sheet();
    }

    /** Programmatic helper for "+" tap & PreviewDemo visual verification. */
    Ui.Sheet openPlusSheet() {
        if (data.start != null && data.isPending() && data.issue.isEmpty()) a.startup.prepare(this);
        if (composerMenu != null) composerMenu.close();
        composerMenu = new ComposerMenu(a, this, ComposerMenu.Kind.ADD);
        composerMenu.open();
        return composerMenu.sheet();
    }

    LinkedHashMap<String, JSONObject> commandDetailsCache() { return transcript.commandDetailsCache(); }

    void watchLoad() {
        a.main.removeCallbacks(loadTimeout);
        if (!data.isPending() && !data.ready) a.main.postDelayed(loadTimeout, LOAD_TIMEOUT_MS);
    }

    void resize(Configuration config) {
        if (composerMenu != null) composerMenu.close();
        side.setVisibility(a.pinnedSidebar() ? View.GONE : View.VISIBLE);
        boolean wide = config.screenWidthDp >= 600 && config.screenHeightDp < 520;
        int barHeight = wide ? 50 : 56;
        header.setLayoutParams(new LinearLayout.LayoutParams(M, u.dp(barHeight)));
        modelTitle.setMaxWidth(u.dp(Math.max(88, Math.min(200, config.screenWidthDp - 240))));
        transcript.headerHeight(4);
        files.resize();
        input.setMaxLines(wide ? 2 : 6);
    }

    void inputFocus() {
        input.requestFocus();
        a.getSystemService(android.view.inputmethod.InputMethodManager.class)
                .showSoftInput(input, android.view.inputmethod.InputMethodManager.SHOW_IMPLICIT);
    }

    void dispose() {
        if (composerMenu != null) composerMenu.close();
        if (upload != null) upload.cancel();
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

    void badge() {
        boolean show = a.badge();
        if (cachedBadgeVisible == null || cachedBadgeVisible != show) {
            cachedBadgeVisible = show;
            badge.setVisibility(show ? View.VISIBLE : View.GONE);
        }
    }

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
        refreshCards();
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
            if (!isTranscriptOnlyEvent(type)) statusChanged = true;
            if (type.equals("extension_ui_request")) { urgent = true; approvalArrived = true; }
            if (type.equals("agent_settled") || type.equals("__rpc_exit__")) {
                urgent = true;
                aborting = false;
                if (type.equals("agent_settled") && !e.optBoolean("aborted")) turnSettled = true;
            }
            if (type.equals("agent_end")) aborting = false;
            if (type.startsWith("extension_ui") || type.equals("codex_ui_resolved")) urgent = true;
        }
        if (approvalArrived) approvalCard.performHapticFeedback(HapticFeedbackConstants.LONG_PRESS);
        else if (turnSettled) {
            layout.performHapticFeedback(Build.VERSION.SDK_INT >= 30
                    ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY);
        }
        if (urgent) render(false);
        else if (!scheduled) {
            scheduled = true;
            // Align directly to the next VSync (~16ms) with zero postDelayed double-hop.
            layout.postOnAnimation(repaint);
        }
    }

    private static boolean isTranscriptOnlyEvent(String type) {
        return switch (type) {
            case "message_update", "turn_phase", "acp_phase",
                    "tool_execution_start", "tool_execution_update", "tool_execution_end",
                    "acp_plan_update" -> true;
            default -> false;
        };
    }

    private void paintEvents() {
        scheduled = false;
        lastPaintMs = SystemClock.uptimeMillis();
        data.flushText();
        if (statusChanged || transcript.panel.getVisibility() != View.VISIBLE) render(false);
        else transcript.update(false);
    }

    private boolean hasTextContent() { return TextUtils.getTrimmedLength(input.getText()) > 0; }
    private boolean toolBlocked() { return draftState.tool != null && (!data.composerTools || data.running); }

    private boolean canSend() {
        if (data.start != null && !data.ready) {
            return a.usable() && unstarted() && (hasTextContent() || !attachments.isEmpty());
        }
        if (!a.usable() || upload != null || processing || toolBlocked()) return false;
        return ComposerActions.canSend(data, hasTextContent(), !attachments.isEmpty());
    }

    private void onPrimaryActionTap() {
        ComposerActions.PrimaryAction state = cachedPrimaryAction;
        if (state == ComposerActions.PrimaryAction.STOP) {
            abort();
        } else if (state == ComposerActions.PrimaryAction.SEND_READY) {
            submit();
        }
    }

    /** Updates the Send <-> Stop morph button and secondary mid-turn steer button without churn. */
    private void updatePrimaryControls() {
        boolean hasText = hasTextContent();
        boolean hasAtt = !attachments.isEmpty();
        boolean blocked = toolBlocked();
        ComposerActions.PrimaryAction next = ComposerActions.primaryAction(
                data, a.usable(), unstarted(), upload != null || processing, aborting, hasText, hasAtt, blocked);
        boolean animate = cachedPrimaryAction != null;
        if (cachedPrimaryAction != next) {
            boolean wasStop = cachedPrimaryAction == ComposerActions.PrimaryAction.STOP
                    || cachedPrimaryAction == ComposerActions.PrimaryAction.STOPPING;
            boolean isStop = next == ComposerActions.PrimaryAction.STOP
                    || next == ComposerActions.PrimaryAction.STOPPING;
            cachedPrimaryAction = next;
            applyPrimaryVisual(next, animate && wasStop != isStop);
        }

        boolean showSteer = ComposerActions.canSteer(
                data, a.usable(), upload != null || processing, hasText, hasAtt, blocked);
        if (cachedSteerVisible == null || cachedSteerVisible != showSteer) {
            boolean shouldAnimate = cachedSteerVisible != null;
            cachedSteerVisible = showSteer;
            if (showSteer) {
                steerBtn.setVisibility(View.VISIBLE);
                if (shouldAnimate) {
                    steerBtn.setAlpha(0f);
                    steerBtn.setScaleX(0.8f);
                    steerBtn.setScaleY(0.8f);
                    steerBtn.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(140)
                            .setInterpolator(new DecelerateInterpolator()).start();
                } else {
                    steerBtn.setAlpha(1f);
                    steerBtn.setScaleX(1f);
                    steerBtn.setScaleY(1f);
                }
            } else {
                if (shouldAnimate && steerBtn.getVisibility() == View.VISIBLE) {
                    steerBtn.animate().alpha(0f).scaleX(0.8f).scaleY(0.8f).setDuration(120)
                            .withEndAction(() -> { if (Boolean.FALSE.equals(cachedSteerVisible)) steerBtn.setVisibility(View.GONE); })
                            .start();
                } else {
                    steerBtn.setVisibility(View.GONE);
                }
            }
        }
    }

    private void applyPrimaryVisual(ComposerActions.PrimaryAction state, boolean morph) {
        boolean isStop = state == ComposerActions.PrimaryAction.STOP || state == ComposerActions.PrimaryAction.STOPPING;
        boolean enabled = state == ComposerActions.PrimaryAction.SEND_READY || state == ComposerActions.PrimaryAction.STOP;
        primaryBtn.setEnabled(enabled);
        primaryBtn.setAlpha(state == ComposerActions.PrimaryAction.STOPPING ? 0.65f : 1f);
        primaryBtn.setBackground(enabled ? u.rippleCircle(u.sendBtnBg, 0) : u.circle(u.sendBtnDisabledBg, 0));
        primaryBtn.setContentDescription(isStop ? "停止任务" : "发送");
        sendIcon.setImageDrawable(u.glyph("arrow", enabled ? u.sendBtnFg : u.sendBtnDisabledFg, 18));
        stopIcon.setImageDrawable(u.glyph("stop", enabled ? u.sendBtnFg : u.sendBtnDisabledFg, 13));

        ImageView inIcon = isStop ? stopIcon : sendIcon;
        ImageView outIcon = isStop ? sendIcon : stopIcon;
        inIcon.animate().cancel();
        outIcon.animate().cancel();
        if (morph) {
            outIcon.animate().alpha(0f).scaleX(0.72f).scaleY(0.72f).setDuration(160)
                    .setInterpolator(new DecelerateInterpolator()).start();
            inIcon.animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(160)
                    .setInterpolator(new DecelerateInterpolator()).start();
        } else {
            outIcon.setAlpha(0f);
            outIcon.setScaleX(0.72f);
            outIcon.setScaleY(0.72f);
            inIcon.setAlpha(1f);
            inIcon.setScaleX(1f);
            inIcon.setScaleY(1f);
        }
    }

    private void controls() {
        updatePrimaryControls();
        u.enable(plusBtn, !busy());

        // Concise primary active mode pill
        boolean acp = isAcp(), codex = isCodex();
        String label = ComposerActions.primaryModeLabel(data, acp, codex);
        boolean active = ComposerActions.isPrimaryModeActive(data, acp, codex);
        String iconKey = ComposerActions.primaryModeIcon(data, acp, codex);

        if (!label.equals(cachedModeLabel) || cachedModeActive == null || cachedModeActive != active
                || !iconKey.equals(cachedModeIcon)) {
            cachedModeLabel = label;
            cachedModeActive = active;
            cachedModeIcon = iconKey;
            modeText.setText(label);
            if (active) {
                modePill.setBackground(u.ripplePill(u.accentTint, u.accentBorder));
                modeText.setTextColor(u.accentChipText);
            } else {
                modePill.setBackground(u.ripplePill(u.pillBg, u.hairline));
                modeText.setTextColor(u.textSecondary);
            }
            if (iconKey.isEmpty()) {
                modeIcon.setVisibility(View.GONE);
                u.margin(modeText, 0, 0, 0, 0);
            } else {
                modeIcon.setVisibility(View.VISIBLE);
                modeIcon.setImageDrawable(u.glyph(iconKey, active ? u.accentChipText : u.textSecondary, 14));
                u.margin(modeText, 5, 0, 0, 0);
            }
        }

        // At most one secondary pill: elevated permission warning OR Plan alongside Swarm
        boolean swarmOn = acp && data.swarmMode && data.swarmModeSupported;
        String secondaryKey = data.elevated() ? "perm:" + data.permissionLabel()
                : (swarmOn && data.planMode) ? "plan" : "";
        if (!secondaryKey.equals(cachedSecondaryKey)) {
            cachedSecondaryKey = secondaryKey;
            if (secondaryKey.isEmpty()) {
                secondaryPill.setVisibility(View.GONE);
            } else if (secondaryKey.startsWith("perm:")) {
                secondaryPill.setVisibility(View.VISIBLE);
                secondaryPill.setBackground(u.ripplePill(u.errorSurface, 0));
                secondaryIcon.setImageDrawable(u.glyph("shield", u.danger, 13));
                secondaryText.setTextColor(u.danger);
                secondaryText.setText(data.fullAccess ? "完全权限" : data.permissionLabel());
                secondaryPill.setOnClickListener(v -> {
                    u.hapticTap(v);
                    ComposerMenu.openPermissionSheet(a, this);
                });
            } else {
                secondaryPill.setVisibility(View.VISIBLE);
                secondaryPill.setBackground(u.ripplePill(u.accentTint, u.accentBorder));
                secondaryIcon.setImageDrawable(u.glyph("plan", u.accentChipText, 13));
                secondaryText.setTextColor(u.accentChipText);
                secondaryText.setText("计划");
                secondaryPill.setOnClickListener(v -> {
                    u.hapticTap(v);
                    openModelSheet();
                });
            }
        }

        String hint = !a.usable() && !connecting() ? "等待电脑连接…"
                : !data.approvals.isEmpty() ? "请先处理上方的请求"
                : data.running ? (isAcp() ? "输入补充指令（将中断当前回复）" : "输入补充指令…")
                : "给 PI Remote 发消息";
        if (!TextUtils.equals(input.getHint(), hint)) input.setHint(hint);
    }

    private boolean connecting() { return data.start != null && a.connecting(); }

    String projectLabel() {
        return !data.cwd.isEmpty() ? MainActivity.basename(data.cwd) : data.start != null ? "选择项目" : "无项目";
    }

    private void updateBlankTransition(boolean blank) {
        if (lastBlank != null && lastBlank == blank) return;
        boolean animate = lastBlank != null;
        lastBlank = blank;
        overflowBtn.setVisibility(blank ? View.GONE : View.VISIBLE);
        if (blank) setHeaderDividerVisible(false);

        View enter = blank ? startScreen : transcript.panel;
        View exit = blank ? transcript.panel : startScreen;
        enter.animate().cancel();
        exit.animate().cancel();
        if (!animate) {
            enter.setVisibility(View.VISIBLE);
            enter.setAlpha(1f);
            enter.setTranslationY(0f);
            exit.setVisibility(View.GONE);
            exit.setAlpha(1f);
            exit.setTranslationY(0f);
            return;
        }
        enter.setVisibility(View.VISIBLE);
        enter.setAlpha(0f);
        enter.setTranslationY(u.dp(8));
        enter.animate().alpha(1f).translationY(0f).setDuration(180)
                .setInterpolator(new DecelerateInterpolator()).start();
        exit.animate().alpha(0f).setDuration(140)
                .withEndAction(() -> {
                    if ((exit == startScreen && Boolean.FALSE.equals(lastBlank))
                            || (exit == transcript.panel && Boolean.TRUE.equals(lastBlank))) {
                        exit.setVisibility(View.GONE);
                        exit.setAlpha(1f);
                    }
                }).start();
    }

    void render(boolean latest) {
        if (composerMenu != null && !unstarted() && composerMenu.showing()) {
            composerMenu.sync();
        }
        scheduled = false;
        statusChanged = false;
        layout.removeCallbacks(repaint);
        lastPaintMs = SystemClock.uptimeMillis();
        data.flushText();

        boolean usable = a.usable();
        int connState = usable ? 2 : connecting() ? 1 : 0;
        if (cachedConnState == null || cachedConnState != connState) {
            cachedConnState = connState;
            int dotColor = connState == 2 ? u.ok : connState == 1 ? u.warn : u.danger;
            connection.setBackground(u.circle(dotColor, 0));
            startContextDot.setBackground(u.circle(dotColor, 0));
        }

        String modelText = ComposerActions.compactModelLabel(data);
        if (!modelText.equals(cachedModelText)) {
            cachedModelText = modelText;
            modelTitle.setText(modelText);
        }

        boolean blank = data.rows.isEmpty() && !data.hasMore && data.queue.isEmpty();
        boolean blankChanged = lastBlank == null || lastBlank != blank;
        updateBlankTransition(blank);

        if (blank) {
            String greeting = !usable && !connecting() ? a.connectionLabel()
                    : !data.issue.isEmpty() ? data.issue
                    : !data.ready && data.start == null ? "正在同步会话…"
                    : data.running ? "正在处理…" : "有什么可以帮您？";
            if (!greeting.equals(cachedStartGreeting)) {
                cachedStartGreeting = greeting;
                startGreeting.setText(greeting);
            }
            String hostName = a.selected != null ? a.selected.name : "";
            String ctxText = hostName.isEmpty() ? projectLabel() : hostName + " · " + projectLabel();
            if (!ctxText.equals(cachedStartContext)) {
                cachedStartContext = ctxText;
                startContextText.setText(ctxText);
            }
            boolean showStarters = usable && data.issue.isEmpty() && !data.running;
            startersScroll.setVisibility(showStarters ? View.VISIBLE : View.GONE);
        }

        transcript.update(latest);
        if (!blank && transcriptList != null && (latest || blankChanged)) {
            transcriptList.post(() -> {
                if (Boolean.FALSE.equals(lastBlank) && transcriptList != null) {
                    setHeaderDividerVisible(transcriptList.canScrollVertically(-1));
                }
            });
        }

        String olderLabel = fetching ? "正在加载…" : "加载更早的消息";
        if (!olderLabel.equals(cachedOlderText)) {
            cachedOlderText = olderLabel;
            older.setText(olderLabel);
        }
        u.enable(older, data.ready && !fetching);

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
        boolean showTip = !tip.isEmpty() && (!blank || !attachments.isEmpty() || hasSelectionWarn);
        String effectiveTip = showTip ? tip : "";
        if (!effectiveTip.equals(cachedTip) || cachedTipWarn == null || cachedTipWarn != hasSelectionWarn) {
            cachedTip = effectiveTip;
            cachedTipWarn = hasSelectionWarn;
            progress.setText(effectiveTip);
            progress.setTextColor(hasSelectionWarn ? u.warn : u.muted);
            progress.setVisibility(effectiveTip.isEmpty() ? View.GONE : View.VISIBLE);
        }

        if (activePrompt != null && (!data.approvals.containsKey(promptId) || !usable)) activePrompt.dialog.dismiss();
        if (data.approvals.isEmpty()) {
            if (cachedApprovalText != null) {
                cachedApprovalText = null;
                approvalCard.setVisibility(View.GONE);
            }
        } else {
            String nextApproval = a.getString(R.string.pending_approval,
                    data.approvals.values().iterator().next().optString("title", "需要你的回复"));
            if (!nextApproval.equals(cachedApprovalText)) {
                cachedApprovalText = nextApproval;
                approvalTitle.setText(nextApproval);
                approvalCard.setVisibility(View.VISIBLE);
            }
            u.enable(approvalCard, usable && data.ready);
        }

        badge();

        transfer.setVisibility(processing || upload != null ? View.VISIBLE : View.GONE);
        if (processing) transfer.setText("正在准备附件…");
        controls();
    }

    /** Unified optimistic send across Turn 1, idle Turn N, and mid-turn steer. */
    private void submit() {
        if (!canSend()) return;
        String text = draft().trim();
        primaryBtn.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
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
                data.queue.acceptDisposition(sub.row, MessageQueue.dispositionOf(result), data.running);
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

    /** Re-populate the composer with text from an existing message (e.g., Transcript Reuse action). */
    void reuseDraft(String text) { reuseInComposer(text); }

    void reuseInComposer(String text) {
        if (text == null || text.isEmpty()) return;
        FirstMessage.restore(input, text);
        input.setSelection(input.length());
        inputFocus();
        updatePrimaryControls();
    }

    /** Clean callback for Transcript's Regenerate action button. */
    void regenerateLast() {
        layout.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
        retryLast();
    }

    /** Opens an edit-and-resend / fork sheet for a user message (callable from Transcript). */
    void editUserMessage(Conversation.Row row) {
        if (row == null || !row.user || row.text.isEmpty()) return;
        editUserMessage(row.text, row.entryId, row.rawText);
    }

    void editUserMessage(String originalText, long timestamp) {
        editUserMessage(originalText, "", originalText);
    }

    private void editUserMessage(String originalText, String entryId, String rawText) {
        if (originalText == null || originalText.isEmpty()) return;
        Ui.Sheet sheet = u.new Sheet("编辑并重新发送");
        EditText editor = u.add(sheet.body, u.input("修改消息内容"), M, W);
        editor.setMinLines(2);
        editor.setMaxLines(8);
        editor.setBackground(u.shape(u.surface, 14, u.hairline));
        u.pad(editor, 12, 10);
        editor.setText(originalText);
        editor.setSelection(editor.length());
        boolean hasIdentity = (entryId != null && !entryId.isEmpty()) || (rawText != null && !rawText.isEmpty());
        boolean canFork = data.forkSupported && !isAcp() && !isCodex() && a.usable() && data.ready && !data.running && hasIdentity;
        uiResponse(sheet, canFork ? "分支重发" : "放入输入框并重发", true, () -> {
            String edited = editor.getText().toString().trim();
            if (edited.isEmpty()) return;
            sheet.dismiss();
            if (canFork) {
                JSONObject cmd = Relay.editMessageCommand(data.file, entryId, rawText, edited);
                a.command(data.file, cmd, result -> {
                    if (result != null && a.current(this)) {
                        JSONObject applied = result.optJSONObject("data");
                        if (applied != null && !applied.optString("file").isEmpty() && !data.file.equals(applied.optString("file"))) {
                            a.open(applied);
                        } else {
                            render(true);
                        }
                    }
                });
            } else {
                reuseInComposer(edited);
            }
        });
        sheet.show();
    }

    /** Retry the most recent user message after an assistant reply or error row. */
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
        return data.fastMode ? "速度 · Fast" : "速度 · 标准";
    }

    void setFast(boolean enabled) {
        if (!data.model.optBoolean("fastAvailable")) { u.toast(speedLabel()); return; }
        if (data.running) { u.toast("请等本轮完成后再切换速度"); return; }
        if (data.fastMode == enabled) { u.toast(speedLabel()); return; }
        change(obj("type", "set_fast_mode", "enabled", enabled, "modelId", data.model.optString("id")));
    }

    void toggleSwarm() { setSwarm(!data.swarmMode); }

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
        sheet.detail(a.selected.name + " · " + a.connectionLabel() + "\n" + data.cwd + "\n"
                + Conversation.kernel(data.backend) + " · " + data.modelLabel());
        sheet.item("refresh", "重新同步", "从电脑端拉取最新会话状态", false, () -> { if (a.usable()) a.forceRefresh(); else a.connect(); });
        sheet.item("usage", "用量统计", "查看当前电脑的额度与 Token 消耗", false, a.tools::usage);
        sheet.item("settings", a.tools.powerLabel(), "防休眠与屏幕保活设置", false, a.tools::power);
        if (a.usable() && data.ready) {
            sheet.item("swarm", "协作任务与蜂群", "查看并行代理任务与进度", false, this::agents);
            sheet.item("document", "预览项目文件", "查看当前工作区内的代码或日志", false, this::pickFile);
            if (data.fullAccess || !data.running) {
                String label = data.permissionLabel();
                sheet.item("shield", "权限模式", label.isEmpty() ? "查看当前权限" : label, false,
                        () -> ComposerMenu.openPermissionSheet(a, this));
            }
            if (!data.running) {
                sheet.item("sliders", "模型与模式", data.modelLabel(), false, this::openModelSheet);
            }
        }
        sheet.item("laptop", "管理电脑", "切换配对电脑或扫码配对新设备", false, a::devices);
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
                capsule.setBackground(u.shape(activeCapsule ? u.accentTint : u.surface, 14, activeCapsule ? u.accentBorder : 0));
                u.pad(capsule, 12, 8);
                u.margin(capsule, 0, 2, 0, 12);
                u.add(capsule, u.icon("swarm", activeCapsule ? u.accentChipText : u.muted, 16), 18, 18);
                u.gap(capsule, 7);
                u.add(capsule, u.text(summary, 13f, activeCapsule ? u.accentChipText : u.textSecondary, true), W, W);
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
                        : active ? u.ok : failed ? u.danger : u.muted;
                String pillText = hasAlert ? alert : agentStatusLabel(rawStatus);
                int pillBg = hasAlert ? (dangerAlert ? u.errorSurface : u.warningSurface)
                        : (active || done) ? u.accentTint : failed ? u.errorSurface : u.pillBg;
                int pillFg = hasAlert ? (dangerAlert ? u.danger : u.warn)
                        : (active || done) ? u.accentChipText : failed ? u.danger : u.textSecondary;

                LinearLayout card = u.add(sheet.body, u.row(), M, W);
                card.setMinimumHeight(u.dp(58));
                card.setBackground(u.ripple(u.surface, 16, u.hairline));
                u.pad(card, 14, 12);
                u.margin(card, 0, 0, 0, 8);
                View dot = u.add(card, new View(a), 8, 8);
                dot.setBackground(u.circle(dotColor, 0));
                u.gap(card, 12);
                LinearLayout meta = u.add(card, u.col(), 0, W, 1);
                u.add(meta, u.label(name, 15f, u.ink, true), M, W);
                String sub = agentSubtitle(modelName, kernelName);
                if (!sub.isEmpty()) {
                    u.gap(meta, 2);
                    u.add(meta, u.label(sub, 12.5f, u.textSecondary, false), M, W);
                }
                if (!pillText.isEmpty()) {
                    u.gap(card, 10);
                    TextView pill = u.add(card, u.label(pillText, 11.5f, pillFg, true), W, W);
                    pill.setBackground(u.pill(pillBg, 0));
                    u.pad(pill, 9, 4);
                }
                card.setOnClickListener(v -> {
                    sheet.dismiss();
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
                TextView sec = u.add(sheet.body, u.label("本轮蜂群动态", 12.5f, u.textSecondary, true), M, W);
                u.pad(sec, 4, 4, 4, 6);
                LinearLayout stepBox = u.add(sheet.body, u.col(), M, W);
                stepBox.setBackground(u.shape(u.surface, 16, u.hairline));
                u.pad(stepBox, 14, 10);
                u.margin(stepBox, 0, 0, 0, 8);
                for (Conversation.SwarmStep step : data.swarmSteps) {
                    LinearLayout item = u.add(stepBox, u.row(), M, W);
                    u.pad(item, 0, 4);
                    FrameLayout slot = u.add(item, new FrameLayout(a), 14, 14);
                    if (step.running()) {
                        View runningDot = new View(a);
                        runningDot.setBackground(u.circle(u.ok, 0));
                        slot.addView(runningDot, new FrameLayout.LayoutParams(u.dp(7), u.dp(7), Gravity.CENTER));
                    } else if (step.failed()) {
                        slot.addView(u.icon("close", u.danger, 11),
                                new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
                    } else {
                        slot.addView(u.icon("check", u.muted, 12),
                                new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
                    }
                    u.gap(item, 8);
                    int color = step.failed() ? u.danger : step.running() ? u.ink : u.textSecondary;
                    u.add(item, u.label(step.label(), 13f, color, step.running()), 0, W, 1);
                }
            } else if (tasks.length() == 0) {
                LinearLayout emptyBox = u.add(sheet.body, u.col(), M, W);
                emptyBox.setGravity(Gravity.CENTER_HORIZONTAL);
                u.pad(emptyBox, 16, 20);
                u.add(emptyBox, u.icon("swarm", u.muted, 28), 32, 32);
                u.gap(emptyBox, 8);
                TextView emptyText = u.add(emptyBox, u.text("当前会话暂无协作任务", 14f, u.textSecondary, false), W, W);
                emptyText.setGravity(Gravity.CENTER);
                if (acpSwarm && !data.swarmMode && (available() || unstarted())) {
                    TextView enableBtn = u.add(sheet.body, u.button("开启蜂群模式", true, () -> {
                        sheet.dismiss();
                        setSwarm(true);
                    }), M, W);
                    u.margin(enableBtn, 0, 8, 0, 4);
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
        JSONObject prevModel = data.model;
        String prevBackend = data.backend, prevEffort = data.effort, prevPerm = data.permission;
        JSONArray prevLevels = data.levels;
        boolean prevPlan = data.planMode, prevFast = data.fastMode, prevSwarm = data.swarmMode, prevSwarmSupported = data.swarmModeSupported;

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
                if (empty) {
                    a.retarget(data, applied);
                    if ("set_model".equals(cmdType)) a.rememberModelPreference(effProvider, effModelId, "", data);
                } else {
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
            sheet.dismiss();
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
                value.setBackground(u.shape(u.surface, 14, u.hairline));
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

    boolean permissionAvailable() {
        return a.usable() && data.ready && (data.fullAccess || !data.running && !busy());
    }

    void toggleMenu(ComposerMenu.Kind kind) {
        if (data.start != null && data.isPending() && data.issue.isEmpty()) a.startup.prepare(this);
        if (composerMenu != null) {
            boolean same = composerMenu.kind == kind && (composerMenu.showing() || composerMenu.justClosed());
            composerMenu.close();
            if (same) return;
        }
        composerMenu = new ComposerMenu(a, this, kind);
        composerMenu.open();
    }

    /** Crisp 56x56dp photo thumbnails with floating 18dp dark × badge + 34dp rounded file & tool chips. */
    private void refreshCards() {
        boolean hasItems = !attachments.isEmpty() || draftState.tool != null;
        tray.setVisibility(hasItems ? View.VISIBLE : View.GONE);
        cards.removeAllViews();
        if (!hasItems) return;

        // Selected plugin/skill chip if present
        if (draftState.tool != null) {
            Drafts.Tool tool = draftState.tool;
            LinearLayout chip = u.add(cards, u.row(), W, 34);
            chip.setBackground(u.ripple(u.accentTint, 10, u.accentBorder));
            u.pad(chip, 10, 0, 4, 0);
            u.margin(chip, 0, 0, 8, 0);
            u.add(chip, u.icon("plugin", u.accentChipText, 14), 16, 16);
            u.gap(chip, 6);
            TextView label = u.add(chip, u.label(tool.name(), 13f, u.accentChipText, true), W, W);
            label.setMaxWidth(u.dp(156));
            ImageView remove = u.add(chip, u.action("close", "移除 " + tool.name(), () -> setTool(null)), 28, 28);
            remove.setImageDrawable(u.glyph("close", u.accentChipText, 12));
        }

        for (Attachment item : attachments) {
            if (item.thumbnail() != null) {
                // 56x56dp photo thumbnail (12dp radius) with floating 18dp dark circular × remove badge
                FrameLayout holder = u.add(cards, new FrameLayout(a), 62, 62);
                u.margin(holder, 0, 0, 8, 0);

                ImageView thumb = new ImageView(a);
                thumb.setImageBitmap(item.thumbnail());
                thumb.setScaleType(ImageView.ScaleType.CENTER_CROP);
                thumb.setBackground(u.shape(u.surface, 12, u.hairline));
                thumb.setClipToOutline(true);
                thumb.setContentDescription(item.name());
                holder.addView(thumb, new FrameLayout.LayoutParams(u.dp(56), u.dp(56), Gravity.BOTTOM | Gravity.START));

                ImageView removeBadge = u.icon("close", Color.WHITE, 10);
                removeBadge.setBackground(u.circle(0xD91A1A1A, 0));
                removeBadge.setElevation(u.dp(2));
                removeBadge.setContentDescription("移除 " + item.name());
                removeBadge.setOnClickListener(v -> {
                    if (busy()) return;
                    u.hapticTap(v);
                    attachments.remove(item);
                    item.discard();
                    refreshCards();
                    render(false);
                });
                holder.addView(removeBadge, new FrameLayout.LayoutParams(u.dp(18), u.dp(18), Gravity.TOP | Gravity.END));
            } else {
                // Clean 34dp rounded file chip (10dp radius)
                LinearLayout chip = u.add(cards, u.row(), W, 34);
                chip.setBackground(u.shape(u.pillBg, 10, u.hairline));
                u.pad(chip, 10, 0, 4, 0);
                u.margin(chip, 0, 0, 8, 0);
                u.add(chip, u.icon("document", u.textSecondary, 14), 16, 16);
                u.gap(chip, 6);
                TextView label = u.add(chip, u.label(item.name(), 13f, u.ink, false), W, W);
                label.setMaxWidth(u.dp(156));
                label.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                ImageView remove = u.add(chip, u.action("close", "移除 " + item.name(), () -> {
                    if (busy()) return;
                    attachments.remove(item);
                    item.discard();
                    refreshCards();
                    render(false);
                }), 28, 28);
                remove.setImageDrawable(u.glyph("close", u.muted, 12));
            }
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

    void pickFile() {
        Ui.Sheet sheet = u.new Sheet("预览项目文件");
        sheet.detail("输入相对于 " + MainActivity.basename(data.cwd) + " 的文件路径。");
        EditText path = u.add(sheet.body, u.input("例如 README.md"), M, 48);
        path.setSingleLine();
        path.setBackground(u.shape(u.surface, 14, u.hairline));
        u.pad(path, 14, 0);
        uiResponse(sheet, "打开", true, () -> {
            String name = path.getText().toString().trim();
            if (name.isEmpty()) { path.setError("请输入文件路径"); return; }
            sheet.dismiss();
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
                sheet.dismiss();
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
        primaryBtn.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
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
