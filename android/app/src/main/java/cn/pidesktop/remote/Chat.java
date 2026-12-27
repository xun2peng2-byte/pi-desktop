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
import android.view.KeyEvent;
import android.view.View;
import android.view.inputmethod.BaseInputConnection;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.Set;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.*;
import static cn.pidesktop.remote.Wire.obj;

final class Chat {
    private static final int HEADER_FADE = 16;
    final LinearLayout layout;
    final Conversation data;
    final RemoteFiles files;
    private final Ui u;
    private final MainActivity a;
    private final Transcript transcript;
    private final LinearLayout header, composeLine, tools;
    private final TextView title, project, host, placeholder, progress, action, model, effort, attachment, older;
    private final View connection;
    private final EditText input;
    private final ImageView send, stop, attach;
    private final Runnable repaint = this::paintEvents;
    private final Runnable loadTimeout = this::loadTimeout;
    private String image = "";
    private boolean sending, processing, changing, scheduled, fetching, wasReady, statusChanged;
    private Ui.Sheet activePrompt;
    private String promptId = "";

    Chat(MainActivity activity, Conversation data, String draft) {
        a = activity;
        u = a.ui;
        this.data = data;
        files = new RemoteFiles(a, data);
        layout = u.col();
        FrameLayout messages = u.add(layout, new FrameLayout(a), M, 0, 1);
        header = u.row();
        u.pad(header, 16, 0, 16, HEADER_FADE);
        header.setBackground(new GradientDrawable(GradientDrawable.Orientation.TOP_BOTTOM,
                new int[]{u.bg, u.bg & 0xebffffff, u.bg & 0xddffffff, u.bg & 0xbbffffff, u.bg & 0x00ffffff}));
        ImageView back = u.add(header, u.action("back", "返回会话", a::showInbox), 48, 48);
        pill(back);
        u.gap(header, 8);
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
        info.setOnClickListener(v -> options());
        u.gap(header, 8);
        LinearLayout actions = u.add(header, u.row(), W, 48);
        pill(actions);
        u.add(actions, u.action("new", "新建会话", () -> a.chooseProject(true)), 48, 48);
        u.add(actions, u.action("menu", "会话选项", this::options), 48, 48);
        older = u.label("加载更早的消息", 13, u.muted, false);
        older.setGravity(Gravity.CENTER);
        older.setMinHeight(u.dp(44));
        older.setBackground(u.ripple(0, 16, 0));
        older.setOnClickListener(v -> older());
        placeholder = u.text("", 16, u.muted, false);
        messages.addView(placeholder, new FrameLayout.LayoutParams(M, M));
        placeholder.setGravity(Gravity.CENTER);
        placeholder.setLineSpacing(u.dp(6), 1);
        u.pad(placeholder, 24, 0);
        placeholder.setOnClickListener(v -> {
            if (!a.online) a.connect();
            else if (!data.ready) a.refresh();
            else inputFocus();
        });
        transcript = new Transcript(this, u, older);
        messages.addView(transcript.panel, new FrameLayout.LayoutParams(M, M));
        messages.addView(header, new FrameLayout.LayoutParams(M, W));

        progress = u.add(layout, u.label("", 13, u.muted, false), M, 32);
        u.pad(progress, 21, 0);
        progress.setOnClickListener(v -> { if (!a.online) a.connect(); else a.refresh(); });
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
        attachment = u.add(composer, u.label("", 13, u.accent, false), M, 38);
        u.pad(attachment, 14, 0);
        attachment.setOnClickListener(v -> { image = ""; render(false); });
        composeLine = u.add(composer, u.col(), M, W);
        composeLine.setGravity(Gravity.CENTER_VERTICAL);
        input = u.add(composeLine, u.input("发送消息"), M, W);
        input.setImeOptions(EditorInfo.IME_FLAG_NO_EXTRACT_UI);
        input.setMinHeight(u.dp(45));
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_FLAG_MULTI_LINE
                | InputType.TYPE_TEXT_FLAG_CAP_SENTENCES);
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(65536)});
        input.setGravity(Gravity.START | Gravity.CENTER_VERTICAL);
        u.pad(input, 12, 9);
        input.setText(draft == null ? "" : draft);
        input.setSelection(input.length());
        input.setOnKeyListener((view, key, event) -> {
            if (key != KeyEvent.KEYCODE_ENTER || !(event.isCtrlPressed() || event.isMetaPressed())
                    || BaseInputConnection.getComposingSpanStart(input.getText()) >= 0) return false;
            if (event.getAction() == KeyEvent.ACTION_DOWN && event.getRepeatCount() == 0) submit();
            return true;
        });
        tools = u.add(composeLine, u.row(), M, 44);
        attach = u.add(tools, u.action("photo", "添加图片", a::chooseImage), 42, 42);
        model = chip(tools, "切换模型", this::models, true);
        effort = chip(tools, "思考强度", this::levels, false);
        stop = u.add(tools, u.action("stop", "停止任务", this::abort), 40, 40);
        send = u.add(tools, u.action("arrow", "发送", this::submit), 39, 39);
        send.setImageDrawable(u.glyph("arrow", u.bg, 22));
        send.setBackground(u.ripple(u.ink, 24, 0));
        u.margin(send, 4, 0, 2, 0);
        input.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int start, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) { controls(); }
        });
        resize(a.getResources().getConfiguration());
        a.main.postDelayed(loadTimeout, 20000);
    }

    private void pill(View v) {
        v.setElevation(u.dp(2));
        v.setBackground(u.ripple(u.dark ? u.soft : u.bg, 26, u.dark ? u.line : 0x0c000000));
    }

    void resize(Configuration config) {
        boolean wide = config.screenWidthDp >= 600 && config.screenHeightDp < 520;
        int height = wide ? 54 : 68;
        project.setMaxWidth(u.dp(Math.max(42, Math.min(190, (config.screenWidthDp - 246) / 2))));
        header.setLayoutParams(new FrameLayout.LayoutParams(M, u.dp(height + HEADER_FADE)));
        transcript.headerHeight(height + HEADER_FADE / 2);
        files.resize();
        composeLine.setOrientation(wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
        input.setLayoutParams(new LinearLayout.LayoutParams(wide ? 0 : M, W, wide ? 1 : 0));
        input.setMaxLines(wide ? 2 : 5);
        tools.setLayoutParams(new LinearLayout.LayoutParams(wide ? u.dp(294) : M, u.dp(44)));
    }

    private void inputFocus() {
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

    void dispose() {
        a.main.removeCallbacks(repaint);
        a.main.removeCallbacks(loadTimeout);
        data.flushText();
        transcript.dispose();
        files.dispose();
        if (activePrompt != null) activePrompt.dialog.dismiss();
    }

    private void loadTimeout() {
        if (a.current(this) && a.online && !data.ready && data.issue.isEmpty()) {
            data.issue = "加载超时，轻触重试";
            render(false);
        }
    }

    String draft() { return input.getText().toString(); }

    void commandDetails(JSONArray refs, Consumer<JSONObject> done) {
        while (refs.length() > 128) refs.remove(0);
        a.commandDetails(data.file, refs, done);
    }

    void snapshot(JSONObject payload) {
        data.snapshot(payload);
        a.main.removeCallbacks(loadTimeout);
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

    private boolean canSend() {
        return a.online && data.ready && !changing && !sending && !processing
                && TextUtils.getTrimmedLength(input.getText()) > 0 && data.approvals.isEmpty()
                && (!data.running || (!"antigravity-acp".equals(data.backend) && image.isEmpty()));
    }

    private void controls() {
        boolean allow = a.online && data.ready && !changing;
        boolean canSteer = !"antigravity-acp".equals(data.backend);
        u.enable(send, canSend());
        u.enable(attach, allow && !processing && !sending && !data.running);
        u.enable(model, allow && !data.running && data.models.length() > 0);
        u.enable(effort, allow && !data.running);
        stop.setVisibility(data.running && allow ? View.VISIBLE : View.GONE);
        send.setVisibility(data.running && (!canSteer || input.length() == 0) ? View.GONE : View.VISIBLE);
        send.setContentDescription(data.running ? "补充指令" : "发送");
        input.setHint(!a.online ? "等待电脑连接…" : !data.approvals.isEmpty() ? "请先处理上方的请求"
                : data.running ? (canSteer ? "补充指令" : "等待本轮完成") : "发送消息");
    }

    void render(boolean latest) {
        scheduled = false;
        statusChanged = false;
        a.main.removeCallbacks(repaint);
        data.flushText();
        title.setText(data.title.isEmpty() ? "新会话" : data.title);
        project.setText(data.cwd.isEmpty() ? "无项目" : MainActivity.basename(data.cwd));
        host.setText(a.selected.name);
        connection.setBackground(u.shape(a.online ? 0xff24ad68 : u.muted, 4, 0));
        connection.setContentDescription(a.connection);
        boolean blank = data.rows.isEmpty() && !data.hasMore;
        placeholder.setVisibility(blank ? View.VISIBLE : View.GONE);
        placeholder.setText(!a.online ? a.connection + "\n轻触重新连接"
                : !data.issue.isEmpty() ? data.issue : !data.ready ? "正在同步会话…"
                : data.running ? "正在处理…" : "想让电脑做些什么？");
        transcript.panel.setVisibility(blank ? View.GONE : View.VISIBLE);
        transcript.update(latest);
        u.enable(older, data.ready && !fetching);
        older.setText(fetching ? "正在加载…" : "加载更早的消息");
        String tip = !a.online ? a.connection : !data.issue.isEmpty() ? data.issue
                : sending ? "正在发送…" : changing ? "正在切换…"
                : data.running ? data.activity.isEmpty() ? "正在处理…" : data.activity : "";
        progress.setText(tip);
        progress.setVisibility(tip.isEmpty() || blank ? View.GONE : View.VISIBLE);
        if (activePrompt != null && (!data.approvals.containsKey(promptId) || !a.online)) activePrompt.dialog.dismiss();
        if (data.approvals.isEmpty()) action.setVisibility(View.GONE);
        else {
            action.setVisibility(View.VISIBLE);
            action.setText(a.getString(R.string.pending_approval,
                    data.approvals.values().iterator().next().optString("title", "需要你的回复")));
            u.enable(action, a.online && data.ready);
        }
        model.setText(data.modelLabel());
        effort.setText(levelLabel(data.effort));
        effort.setVisibility(data.levels.length() > 1 ? View.VISIBLE : View.GONE);
        attachment.setVisibility(processing || !image.isEmpty() ? View.VISIBLE : View.GONE);
        attachment.setText(processing ? "正在处理图片…" : "已添加 1 张图片   ×");
        controls();
    }

    private void submit() {
        if (!canSend()) return;
        String text = draft().trim();
        String type = data.running ? "steer" : "prompt";
        JSONArray images = image.isEmpty() ? null : new JSONArray().put(obj("mediaType", "image/jpeg", "data", image));
        sending = true;
        render(false);
        a.command(data.file, obj("type", type, "message", text, "images", images), result -> {
            sending = false;
            if (!a.current(this)) return;
            if (result != null) {
                if (draft().trim().equals(text)) input.setText("");
                image = "";
            }
            render(false);
        });
    }

    private void options() {
        Ui.Sheet sheet = u.new Sheet(data.title.isEmpty() ? "会话选项" : data.title);
        sheet.detail(a.selected.name + "  ·  " + a.connection + "\n" + data.cwd + "\n"
                + Conversation.kernel(data.backend) + "  ·  " + data.modelLabel());
        sheet.item("重新同步", false, () -> { if (a.online) a.refresh(); else a.connect(); });
        sheet.item(a.tools.powerLabel(), false, a.tools::power);
        if (a.online && data.ready) {
            sheet.item("预览项目文件", false, this::pickFile);
            if (!data.running) {
                sheet.item("切换模型与内核", false, this::models);
                if (data.levels.length() > 1) sheet.item("思考强度", false, this::levels);
            }
        }
        sheet.item("管理电脑", false, a::devices);
        sheet.show();
    }

    private void change(JSONObject cmd) {
        if (changing || data.running) return;
        changing = true;
        render(false);
        a.command(data.file, cmd, result -> {
            changing = false;
            if (!a.current(this)) return;
            JSONObject applied = result == null ? null : result.optJSONObject("data");
            if (applied != null && !applied.optString("file").isEmpty()
                    && !data.file.equals(applied.optString("file"))) {
                a.open(applied);
                return;
            }
            if (result != null) a.refresh();
            render(false);
        });
    }

    private void models() {
        Ui.Sheet sheet = u.new Sheet("模型与内核");
        sheet.detail("订阅模型会使用已登录的官方内核。切换内核会在同一项目新建会话，原会话保留。");
        String current = data.model.optString("provider");
        Set<String> keys = new HashSet<>();
        for (int i = 0; i < data.models.length(); i++) {
            JSONObject m = data.models.optJSONObject(i);
            if (m == null) continue;
            String provider = m.optString("provider"), id = m.optString("id");
            if (id.isEmpty() || provider.isEmpty() || !keys.add(provider + "/" + id)) continue;
            boolean active = current.equals(provider) && data.model.optString("id").equals(id);
            String source = switch (provider) {
                case "codex-app-server" -> "Codex";
                case "antigravity-acp" -> "Google";
                default -> data.providers.optString(provider, provider);
            };
            sheet.item(m.optString("name", id) + "   ·   " + source, active, () -> {
                if (!active) change(obj("type", "set_model", "provider", provider, "modelId", id));
            });
        }
        if (keys.isEmpty()) sheet.detail("请先在电脑端登录模型服务。");
        sheet.show();
    }

    private static String levelLabel(String value) {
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

    private void levels() {
        Ui.Sheet sheet = u.new Sheet("思考强度");
        for (int i = 0; i < data.levels.length(); i++) {
            String level = data.levels.optString(i);
            sheet.item(levelLabel(level), level.equals(data.effort),
                    () -> change(obj("type", "set_thinking_level", "level", level)));
        }
        sheet.show();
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

    void attach(Uri uri) {
        processing = true;
        render(false);
        Photos.IO.execute(() -> {
            String encoded = "";
            try { encoded = Photos.prepare(a.getApplicationContext(), uri); }
            catch (Exception ignored) { /* Bad image or provider permission expired. */ }
            String result = encoded;
            a.main.post(() -> {
                if (!a.current(this) || a.isDestroyed()) return;
                processing = false;
                image = result;
                if (image.isEmpty()) u.toast("无法添加图片，请换一张较小的图片重试");
                render(false);
            });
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
