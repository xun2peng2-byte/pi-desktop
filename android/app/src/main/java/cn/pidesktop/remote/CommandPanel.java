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

import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import java.util.Set;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;

/** Per-transcript command groups. Updates expanded steps in-place by ref without losing selection or refetching unchanged details. */
final class CommandPanel {
    private static final int CACHE_SIZE = 128, ROW_HEIGHT = 44, MS_PER_SECOND = 1000;
    private static final String SEPARATOR = " · ";
    private final Set<String> groups = new HashSet<>(), steps = new HashSet<>();
    private final LinkedHashMap<String, JSONObject> details;
    private final Chat screen;
    private final Ui u;
    private final Runnable pauseFollowing;

    CommandPanel(Chat screen, Ui ui, Runnable pauseFollowing, LinkedHashMap<String, JSONObject> sharedDetails) {
        this.screen = screen;
        this.u = ui;
        this.pauseFollowing = pauseFollowing;
        this.details = sharedDetails != null ? sharedDetails : new LinkedHashMap<>();
    }

    CommandPanel(Chat screen, Ui ui, Runnable pauseFollowing) {
        this(screen, ui, pauseFollowing, null);
    }

    LinkedHashMap<String, JSONObject> detailsCache() { return details; }

    private static final class Holder {
        String key;
        Conversation.Commands group;
        TextView button;
        LinearLayout panel;
        final Map<String, StepViews> stepViews = new HashMap<>();
    }

    private static final class StepViews {
        final LinearLayout box;
        final TextView summary, state;
        int renderedRevision = -1;
        boolean hadEntry;
        boolean renderedOpen;
        StepViews(LinearLayout box, TextView summary, TextView state) {
            this.box = box;
            this.summary = summary;
            this.state = state;
        }
    }

    /** Bind or update the group in-place, preserving expansion and avoiding view churn during streaming. */
    void bind(LinearLayout body, Conversation.Commands group) {
        String key = group.steps().isEmpty() ? "" : group.steps().get(0).ref();
        Holder holder = body.getTag() instanceof Holder h && body.getChildCount() >= 2 ? h : null;
        if (holder == null) {
            body.removeAllViews();
            holder = new Holder();
            holder.button = createGroupButton(body);
            holder.panel = u.add(body, u.col(), M, W);
            body.setTag(holder);
            final Holder target = holder;
            holder.button.setOnClickListener(v -> {
                if (target.group == null) return;
                boolean expand = target.panel.getVisibility() == View.GONE;
                if (expand) {
                    pauseFollowing.run();
                    if (!target.key.isEmpty()) groups.add(target.key);
                } else {
                    groups.remove(target.key);
                    for (Conversation.Step step : target.group.steps()) steps.remove(step.ref());
                }
                target.panel.setVisibility(expand ? View.VISIBLE : View.GONE);
                display(target, true);
            });
        }
        boolean keyChanged = !key.equals(holder.key);
        holder.key = key;
        holder.group = group;
        updateGroupButton(holder.button, group);
        holder.panel.setVisibility(!key.isEmpty() && groups.contains(key) ? View.VISIBLE : View.GONE);
        display(holder, keyChanged);
    }

    private TextView createGroupButton(LinearLayout body) {
        TextView button = u.add(body, u.label("", 14, u.muted, false), W, ROW_HEIGHT);
        button.setBackground(u.ripple(0, 12, 0));
        button.setCompoundDrawablePadding(u.dp(7));
        return button;
    }

    /** Highlight failure counts separately from the group title. */
    private void updateGroupButton(TextView button, Conversation.Commands group) {
        String title = group.label();
        int divider = title.indexOf(SEPARATOR);
        if (group.failed() > 0 && divider > 0) {
            SpannableString styled = new SpannableString(title);
            styled.setSpan(new ForegroundColorSpan(u.danger), divider + SEPARATOR.length(),
                    title.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
            button.setText(styled);
        } else {
            button.setText(title);
        }
    }

    /** Refresh the group toggle and fetch only missing or revised entries when open. */
    private void display(Holder holder, boolean resetViews) {
        Conversation.Commands group = holder.group;
        TextView button = holder.button;
        LinearLayout panel = holder.panel;
        boolean open = panel.getVisibility() == View.VISIBLE;
        button.setContentDescription(group.label() + (open ? "，收起详情" : "，展开详情"));
        button.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("command", u.muted, 16), null,
                u.glyph(open ? "down" : "right", u.muted, 15), null);
        if (!open) {
            if (panel.getChildCount() > 0) {
                panel.removeAllViews();
                holder.stepViews.clear();
            }
            return;
        }
        if (group.steps().stream().allMatch(step -> step.ref().isEmpty())) {
            panel.removeAllViews();
            holder.stepViews.clear();
            group.kinds().forEach((name, count) -> u.add(panel, u.text(name + "　" + count + " 条", 14, u.muted, false), M, W));
            return;
        }
        if (resetViews) {
            panel.removeAllViews();
            holder.stepViews.clear();
        }
        JSONArray refs = new JSONArray();
        StringBuilder reqKeyBuilder = new StringBuilder();
        for (Conversation.Step step : group.steps()) {
            JSONObject entry = details.get(step.ref());
            if (!step.ref().isEmpty() && (entry == null || entry.optInt("revision") < step.revision())) {
                refs.put(step.ref());
                reqKeyBuilder.append(step.ref()).append(':').append(step.revision()).append(';');
            }
        }
        paintInPlace(holder, refs.length() > 0);
        if (refs.length() == 0) return;
        // Deduplicate in-flight request for the exact same (ref, revision) set.
        String reqKey = reqKeyBuilder.toString();
        if (reqKey.equals(panel.getTag())) return;
        panel.setTag(reqKey);
        screen.commandDetails(refs, response -> {
            if (panel.getParent() == null || panel.getVisibility() != View.VISIBLE || !reqKey.equals(panel.getTag())) return;
            panel.setTag(null);
            JSONObject data = response == null ? null : response.optJSONObject("data");
            remember(Conversation.array(data, "entries"));
            paintInPlace(holder, false);
            if (data != null) return;
            TextView retry = u.add(panel, u.label("详情暂不可用，点此重试", 14, u.accent, false), M, ROW_HEIGHT);
            retry.setOnClickListener(v -> display(holder, true));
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

    /** Update step cards in-place by ref so open logs don't flash or lose selection while streaming. */
    private void paintInPlace(Holder holder, boolean loading) {
        LinearLayout panel = holder.panel;
        Conversation.Commands group = holder.group;
        Set<String> activeRefs = new HashSet<>();
        for (int i = 0; i < group.steps().size(); i++) {
            Conversation.Step step = group.steps().get(i);
            String ref = step.ref();
            activeRefs.add(ref);
            JSONObject entry = details.get(ref);
            StepViews sv = holder.stepViews.get(ref);
            if (sv == null) {
                LinearLayout box = u.col();
                box.setBackground(u.shape(u.soft, 12, 0));
                u.pad(box, 12, 0);
                LinearLayout header = u.add(box, u.row(), M, ROW_HEIGHT);
                TextView summary = u.add(header, u.label("", 13, u.ink, false), 0, M, 1);
                summary.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                u.gap(header, 8);
                TextView state = u.add(header, u.label("", 12, u.muted, false), W, M);
                sv = new StepViews(box, summary, state);
                holder.stepViews.put(ref, sv);
                panel.addView(box, Math.min(i, panel.getChildCount()), new LinearLayout.LayoutParams(M, W));
                u.margin(box, 0, 0, 0, 4);
            }
            int color = step.failed() ? u.danger : step.running() ? u.accent : u.muted;
            sv.summary.setText(preview(step, entry));
            String statusText = entry == null ? (loading ? "正在读取…" : inlineStatus(step)) : status(step, entry);
            sv.state.setText(statusText);
            sv.state.setTextColor(color);
            boolean hasEntry = entry != null;
            boolean open = steps.contains(ref);
            if (hasEntry && (!sv.hadEntry || sv.renderedRevision != step.revision() || sv.renderedOpen != open)) {
                sv.hadEntry = true;
                sv.renderedRevision = step.revision();
                sv.renderedOpen = open;
                disclosure(sv, step, entry);
            }
        }
        // Remove any stale retry labels or removed refs.
        for (int i = panel.getChildCount() - 1; i >= 0; i--) {
            View child = panel.getChildAt(i);
            boolean keep = false;
            for (String ref : activeRefs) {
                StepViews sv = holder.stepViews.get(ref);
                if (sv != null && sv.box == child) { keep = true; break; }
            }
            if (!keep) panel.removeViewAt(i);
        }
        holder.stepViews.keySet().retainAll(activeRefs);
    }

    private String inlineStatus(Conversation.Step step) {
        String s = step.stopped() ? "已停止" : step.failed() ? "失败" : step.running() ? "运行中" : "暂无详情";
        if (step.elapsedMs() >= 0) {
            return s + SEPARATOR + (step.elapsedMs() >= MS_PER_SECOND
                    ? String.format(Locale.ROOT, "%.1f 秒", (double) step.elapsedMs() / MS_PER_SECOND)
                    : step.elapsedMs() + " ms");
        }
        return s;
    }

    /** Normalize whitespace only in the summary. The detail view keeps the original formatting. */
    static String preview(Conversation.Step step, JSONObject entry) {
        if (entry == null || step.operation()) {
            String hint = step.inlineHint();
            return hint.isEmpty() ? step.label() : hint;
        }
        String command = entry.optString("command").trim();
        return command.isEmpty() ? step.label() : "$ " + command.replaceAll("\\s+", " ");
    }

    /** Combine the outcome and optional desktop duration on the right of the summary. */
    private String status(Conversation.Step step, JSONObject entry) {
        String status = step.stopped() ? "已停止" : step.failed() ? "失败" : step.running() ? "运行中" : "完成";
        long ms = entry.has("elapsed") ? entry.optLong("elapsed", -1) : step.elapsedMs();
        if (ms < 0) return status;
        return status + SEPARATOR + (ms >= MS_PER_SECOND
                ? String.format(Locale.ROOT, "%.1f 秒", (double) ms / MS_PER_SECOND) : ms + " ms");
    }

    /** Toggle only the selected step, leaving unrelated summaries and the editor untouched. */
    private void disclosure(StepViews sv, Conversation.Step step, JSONObject entry) {
        View header = (View) sv.state.getParent();
        sv.state.setCompoundDrawablePadding(u.dp(4));
        header.setBackground(u.ripple(0, 10, 0));
        Runnable render = () -> {
            boolean open = steps.contains(step.ref());
            sv.renderedOpen = open;
            sv.state.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, u.glyph(open ? "down" : "right", u.muted, 14), null);
            sv.state.setContentDescription(sv.state.getText() + (open ? "，收起详情" : "，展开详情"));
            if (sv.box.getChildCount() > 1) sv.box.removeViewAt(1);
            if (open) showLog(sv.box, step, entry);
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
