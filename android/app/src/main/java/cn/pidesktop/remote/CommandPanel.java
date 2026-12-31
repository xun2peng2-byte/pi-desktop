package cn.pidesktop.remote;

import android.graphics.Typeface;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.view.View;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Set;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;

/** Per-transcript command groups. Only explicitly opened steps create selectable log views. */
final class CommandPanel {
    private static final int CACHE_SIZE = 128, ROW_HEIGHT = 44, MS_PER_SECOND = 1000;
    private static final String SEPARATOR = " · ";
    private final Set<String> groups = new HashSet<>(), steps = new HashSet<>();
    private final LinkedHashMap<String, JSONObject> details = new LinkedHashMap<>();
    private final Chat screen;
    private final Ui u;
    private final Runnable pauseFollowing;

    CommandPanel(Chat screen, Ui ui, Runnable pauseFollowing) {
        this.screen = screen;
        this.u = ui;
        this.pauseFollowing = pauseFollowing;
    }

    /** Bind the group to a recycled message body, preserving expansion across streaming updates. */
    void bind(LinearLayout body, Conversation.Commands group) {
        String key = group.steps().get(0).ref();
        TextView button = groupButton(body, group);
        LinearLayout panel = u.add(body, u.col(), M, W);
        button.setOnClickListener(v -> {
            boolean expand = panel.getVisibility() == View.GONE;
            if (expand) {
                pauseFollowing.run();
                if (!key.isEmpty()) groups.add(key);
            } else {
                groups.remove(key);
                for (Conversation.Step step : group.steps()) steps.remove(step.ref());
            }
            panel.setVisibility(expand ? View.VISIBLE : View.GONE);
            display(group, button, panel);
        });
        panel.setVisibility(groups.contains(key) ? View.VISIBLE : View.GONE);
        display(group, button, panel);
    }

    /** Highlight failure counts separately from the group title. */
    private TextView groupButton(LinearLayout body, Conversation.Commands group) {
        String title = group.label();
        TextView button = u.add(body, u.label(title, 14, u.muted, false), W, ROW_HEIGHT);
        int divider = title.indexOf(SEPARATOR);
        if (group.failed() > 0 && divider > 0) {
            SpannableString styled = new SpannableString(title);
            styled.setSpan(new ForegroundColorSpan(u.danger), divider + SEPARATOR.length(),
                    title.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            button.setText(styled);
        }
        button.setBackground(u.ripple(0, 12, 0));
        button.setCompoundDrawablePadding(u.dp(7));
        return button;
    }

    /** Refresh the group toggle and fetch only missing or revised entries when open. */
    private void display(Conversation.Commands group, TextView button, LinearLayout panel) {
        boolean open = panel.getVisibility() == View.VISIBLE;
        button.setContentDescription(group.label() + (open ? "，收起详情" : "，展开详情"));
        button.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("command", u.muted, 16), null,
                u.glyph(open ? "down" : "right", u.muted, 15), null);
        panel.removeAllViews();
        if (!open) return;
        if (group.steps().stream().allMatch(step -> step.ref().isEmpty())) {
            group.kinds().forEach((name, count) -> u.add(panel, u.text(name + "　" + count + " 条", 14, u.muted, false), M, W));
            return;
        }
        JSONArray refs = new JSONArray();
        for (Conversation.Step step : group.steps()) {
            JSONObject entry = details.get(step.ref());
            if (!step.ref().isEmpty() && (entry == null || entry.optInt("revision") < step.revision())) refs.put(step.ref());
        }
        paint(group, panel, refs.length() > 0);
        if (refs.length() == 0) return;
        // A second expansion, or RecyclerView rebinding the cell, invalidates this request.
        panel.setTag(refs);
        screen.commandDetails(refs, response -> {
            if (panel.getParent() == null || panel.getVisibility() != View.VISIBLE || panel.getTag() != refs) return;
            JSONObject data = response == null ? null : response.optJSONObject("data");
            remember(Conversation.array(data, "entries"));
            paint(group, panel, false);
            if (data != null) return;
            TextView retry = u.add(panel, u.label("详情暂不可用，点此重试", 14, u.accent, false), M, ROW_HEIGHT);
            retry.setOnClickListener(v -> display(group, button, panel));
        });
    }

    /** Keep the same bounded detail history as the desktop. */
    private void remember(JSONArray entries) {
        for (int i = 0; i < entries.length(); i++) {
            JSONObject entry = entries.optJSONObject(i);
            if (entry == null || entry.optString("ref").isEmpty()) continue;
            details.put(entry.optString("ref"), entry);
            if (details.size() > CACHE_SIZE) details.remove(details.keySet().iterator().next());
        }
    }

    /** Initially show one summary line per step, even for multiline commands and errors. */
    private void paint(Conversation.Commands group, LinearLayout panel, boolean loading) {
        panel.removeAllViews();
        for (Conversation.Step step : group.steps()) {
            LinearLayout box = u.add(panel, u.col(), M, W);
            box.setBackground(u.shape(u.soft, 12, 0));
            u.pad(box, 12, 0);
            u.margin(box, 0, 0, 0, 4);
            JSONObject entry = details.get(step.ref());
            LinearLayout header = u.add(box, u.row(), M, ROW_HEIGHT);
            int color = step.failed() ? u.danger : step.running() ? u.accent : u.muted;
            TextView summary = u.add(header, u.label(preview(step, entry), 13, u.ink, false), 0, M, 1);
            summary.setEllipsize(TextUtils.TruncateAt.MIDDLE);
            u.gap(header, 8);
            String status = entry == null ? (loading ? "正在读取…" : "暂无详情") : status(step, entry);
            TextView state = u.add(header, u.label(status, 12, color, false), W, M);
            if (entry != null) disclosure(box, state, step);
        }
    }

    /** Normalize whitespace only in the summary. The detail view keeps the original formatting. */
    static String preview(Conversation.Step step, JSONObject entry) {
        if (entry == null || step.operation()) return step.label();
        String command = entry.optString("command").trim();
        return command.isEmpty() ? step.label() : "$ " + command.replaceAll("\\s+", " ");
    }

    /** Combine the outcome and optional desktop duration on the right of the summary. */
    private String status(Conversation.Step step, JSONObject entry) {
        String status = step.stopped() ? "已停止" : step.failed() ? "失败" : step.running() ? "运行中" : "完成";
        if (!entry.has("elapsed")) return status;
        long ms = entry.optLong("elapsed");
        return status + SEPARATOR + (ms >= MS_PER_SECOND
                ? String.format(Locale.ROOT, "%.1f 秒", (double) ms / MS_PER_SECOND) : ms + " ms");
    }

    /** Toggle only the selected step, leaving unrelated summaries and the editor untouched. */
    private void disclosure(LinearLayout box, TextView state, Conversation.Step step) {
        JSONObject entry = details.get(step.ref());
        View header = (View) state.getParent();
        state.setCompoundDrawablePadding(u.dp(4));
        header.setBackground(u.ripple(0, 10, 0));
        Runnable render = () -> {
            boolean open = steps.contains(step.ref());
            state.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, u.glyph(open ? "down" : "right", u.muted, 14), null);
            state.setContentDescription(state.getText() + (open ? "，收起详情" : "，展开详情"));
            if (box.getChildCount() > 1) box.removeViewAt(1);
            if (open) showLog(box, step, entry);
        };
        header.setOnClickListener(v -> {
            if (!steps.remove(step.ref())) {
                steps.add(step.ref());
                pauseFollowing.run();
            }
            render.run();
        });
        render.run();
    }

    /** Render the original command, output or screenshot link on explicit request. */
    private void showLog(LinearLayout box, Conversation.Step step, JSONObject entry) {
        LinearLayout log = u.add(box, u.col(), M, W);
        u.pad(log, 0, 0, 0, 10);
        String image = entry.optString("image");
        if (!image.isEmpty()) {
            TextView view = u.add(log, u.label("查看截图", 14, u.accent, true), M, ROW_HEIGHT);
            view.setOnClickListener(v -> screen.files.open(image));
            return;
        }
        String command = entry.optString("command"), output = entry.optString("output");
        if (!command.isEmpty()) code(log, (step.operation() ? "" : "$ ") + command, u.ink);
        if (!output.isEmpty()) code(log, output, step.failed() ? u.danger : u.muted);
        if (command.isEmpty() && output.isEmpty()) code(log, "暂无详情", u.muted);
    }

    /** Append selectable text without clipping the requested log. */
    private void code(LinearLayout log, String line, int color) {
        TextView value = u.add(log, u.text(line, 13, color, false), M, W);
        value.setTypeface(Typeface.MONOSPACE);
        value.setTextIsSelectable(true);
        u.pad(value, 0, 6, 0, 0);
    }
}
