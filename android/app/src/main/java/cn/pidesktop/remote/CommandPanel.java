package cn.pidesktop.remote;

import android.animation.ObjectAnimator;
import android.animation.ValueAnimator;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.graphics.Typeface;
import android.os.Build;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.TextUtils;
import android.text.style.ForegroundColorSpan;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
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

/**
 * ChatGPT-grade collapsible tool activity pills.
 * Renders a compact 32dp pill with monochrome tool icons, active pulse, summary + duration,
 * and 180ms rotating chevron expanding a compact vertical tool list whose rows open a Ui.Sheet
 * stdout/stderr inspector with one-tap copy.
 */
final class CommandPanel {
    private static final int CACHE_SIZE = 128, ROW_HEIGHT = 44, MS_PER_SECOND = 1000;
    private static final String SEPARATOR = " · ";
    private final Set<String> groups = new HashSet<>();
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
        LinearLayout pill;
        View liveDot;
        ImageView icon1, icon2, chevron;
        TextView title;
        LinearLayout panel;
        ObjectAnimator pulse;
        boolean attached;
        boolean lastRunning;
        final Map<String, StepViews> stepViews = new HashMap<>();
    }

    private static final class StepViews {
        final LinearLayout row;
        final FrameLayout iconSlot;
        final TextView summary, state;
        final ImageView arrow;
        boolean lastRunning, lastFailed;
        StepViews(LinearLayout row, FrameLayout iconSlot, TextView summary, TextView state, ImageView arrow) {
            this.row = row;
            this.iconSlot = iconSlot;
            this.summary = summary;
            this.state = state;
            this.arrow = arrow;
        }
    }

    /** Bind or update the group in-place, preserving expansion and avoiding view churn during streaming. */
    void bind(LinearLayout body, Conversation.Commands group) {
        String firstRef = group.steps().isEmpty() ? "" : group.steps().get(0).ref();
        String key = !firstRef.isEmpty() ? firstRef : (group.steps().isEmpty() ? "" : "anon:" + group.label());
        Holder holder = body.getTag() instanceof Holder h && body.getChildCount() >= 2 ? h : null;
        if (holder == null) {
            body.removeAllViews();
            holder = createHolder(body);
            body.setTag(holder);
        }
        boolean keyChanged = !key.equals(holder.key);
        holder.key = key;
        holder.group = group;
        updatePill(holder, group);
        boolean open = !key.isEmpty() && groups.contains(key);
        holder.panel.setVisibility(open ? View.VISIBLE : View.GONE);
        holder.chevron.animate().cancel();
        holder.chevron.setRotation(open ? 180f : 0f);
        display(holder, keyChanged);
    }

    private Holder createHolder(LinearLayout body) {
        Holder holder = new Holder();

        // Compact 32dp inline pill (wrapped in 40dp touch-friendly vertical padding container via cell)
        holder.pill = u.add(body, u.row(), W, 32);
        holder.pill.setBackground(u.ripple(u.pillBg, 16, u.hairline));
        u.pad(holder.pill, 12, 0);

        holder.liveDot = u.add(holder.pill, new View(u.a), 6, 6);
        holder.liveDot.setBackground(u.circle(u.ok, 0));
        u.margin(holder.liveDot, 0, 0, 6, 0);
        holder.liveDot.setVisibility(View.GONE);

        holder.icon1 = u.add(holder.pill, u.icon("terminal", u.textSecondary, 14), 15, 15);
        holder.icon2 = u.add(holder.pill, u.icon("document", u.textSecondary, 14), 15, 15);
        u.margin(holder.icon2, 4, 0, 0, 0);
        holder.icon2.setVisibility(View.GONE);

        u.gap(holder.pill, 6);
        holder.title = u.add(holder.pill, u.label("", 12.5f, u.textSecondary, true), W, W);
        holder.title.setMaxWidth(u.dp(240));

        u.gap(holder.pill, 4);
        holder.chevron = u.add(holder.pill, u.icon("down", u.textSecondary, 14), 16, 16);

        holder.pulse = ObjectAnimator.ofFloat(holder.liveDot, View.ALPHA, 1f, 0.3f);
        holder.pulse.setDuration(680);
        holder.pulse.setRepeatCount(ValueAnimator.INFINITE);
        holder.pulse.setRepeatMode(ValueAnimator.REVERSE);

        holder.pill.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
            @Override public void onViewAttachedToWindow(View v) {
                holder.attached = true;
                syncPulse(holder);
            }
            @Override public void onViewDetachedFromWindow(View v) {
                holder.attached = false;
                holder.pulse.cancel();
            }
        });

        // Collapsible compact tool list card
        holder.panel = u.add(body, u.col(), M, W);
        holder.panel.setBackground(u.shape(u.surface, 14, u.hairline));
        u.pad(holder.panel, 6, 4);
        u.margin(holder.panel, 0, 8, 0, 2);
        holder.panel.setVisibility(View.GONE);

        holder.pill.setOnClickListener(v -> {
            if (holder.group == null) return;
            u.hapticTap(v);
            boolean expand = holder.panel.getVisibility() == View.GONE;
            if (expand) {
                pauseFollowing.run();
                if (!holder.key.isEmpty()) groups.add(holder.key);
            } else {
                groups.remove(holder.key);
            }
            holder.panel.setVisibility(expand ? View.VISIBLE : View.GONE);
            holder.chevron.animate().rotation(expand ? 180f : 0f).setDuration(180).start();
            display(holder, true);
        });

        return holder;
    }

    private void syncPulse(Holder holder) {
        if (!holder.attached) return;
        if (holder.lastRunning) {
            if (!holder.pulse.isStarted()) holder.pulse.start();
        } else {
            holder.pulse.cancel();
            holder.liveDot.setAlpha(1f);
        }
    }

    private void updatePill(Holder holder, Conversation.Commands group) {
        boolean anyRunning = false;
        boolean hasTerminal = false;
        boolean hasFile = false;
        long totalMs = 0L;
        boolean hasDuration = false;
        for (Conversation.Step s : group.steps()) {
            if (s.running()) anyRunning = true;
            if (isFileStep(s)) hasFile = true;
            else hasTerminal = true;
            if (s.elapsedMs() >= 0) {
                totalMs += s.elapsedMs();
                hasDuration = true;
            }
        }
        holder.lastRunning = anyRunning;
        holder.liveDot.setVisibility(anyRunning ? View.VISIBLE : View.GONE);
        if (hasTerminal && hasFile) {
            holder.icon1.setImageDrawable(u.glyph("terminal", u.textSecondary, 14));
            holder.icon2.setImageDrawable(u.glyph("document", u.textSecondary, 14));
            holder.icon2.setVisibility(View.VISIBLE);
        } else {
            holder.icon1.setImageDrawable(u.glyph(hasFile ? "document" : "terminal", u.textSecondary, 14));
            holder.icon2.setVisibility(View.GONE);
        }
        syncPulse(holder);

        String title = buildSummary(group, anyRunning, hasDuration ? totalMs : -1L);
        int divider = title.indexOf(SEPARATOR);
        if (group.failed() > 0 && divider > 0) {
            int failIdx = title.indexOf("失败");
            if (failIdx > 0) {
                int start = title.lastIndexOf(SEPARATOR, failIdx);
                int spanStart = start >= 0 ? start + SEPARATOR.length() : 0;
                SpannableString styled = new SpannableString(title);
                styled.setSpan(new ForegroundColorSpan(u.danger), spanStart, failIdx + 2,
                        Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                holder.title.setText(styled);
            } else {
                holder.title.setText(title);
            }
        } else {
            holder.title.setText(title);
        }
    }

    private static String buildSummary(Conversation.Commands group, boolean anyRunning, long totalMs) {
        String base = group.label();
        if (anyRunning || totalMs < 0) return base;
        return base + SEPARATOR + formatDuration(totalMs);
    }

    private static boolean isFileStep(Conversation.Step step) {
        String label = step.label() == null ? "" : step.label().toLowerCase(Locale.ROOT);
        return label.contains("文件") || label.contains("读取") || label.contains("编辑")
                || label.contains("搜索") || label.contains("read") || label.contains("file")
                || label.contains("edit") || label.contains("write") || label.contains("search");
    }

    private static String formatDuration(long ms) {
        if (ms >= MS_PER_SECOND) return String.format(Locale.ROOT, "%.1fs", (double) ms / MS_PER_SECOND);
        return ms + "ms";
    }

    /** Refresh the group toggle and fetch only missing or revised entries when open. */
    private void display(Holder holder, boolean resetViews) {
        Conversation.Commands group = holder.group;
        LinearLayout panel = holder.panel;
        boolean open = panel.getVisibility() == View.VISIBLE;
        holder.pill.setContentDescription(group.label() + (open ? "，收起工具列表" : "，展开工具列表"));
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
            group.kinds().forEach((name, count) -> {
                TextView row = u.add(panel, u.text(name + " · " + count + " 次", 13, u.textSecondary, false), M, W);
                u.pad(row, 10, 8);
            });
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
            TextView retry = u.add(panel, u.label("详情暂不可用，点此重试", 13, u.accent, true), M, ROW_HEIGHT);
            retry.setBackground(u.ripple(0, 10, 0));
            u.pad(retry, 10, 0);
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

    /** Update compact tool list rows in-place by ref without losing scroll position. */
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
                LinearLayout row = u.row();
                row.setMinimumHeight(u.dp(ROW_HEIGHT));
                row.setBackground(u.ripple(0, 10, 0));
                u.pad(row, 10, 8);
                FrameLayout iconSlot = u.add(row, new FrameLayout(u.a), 16, 16);
                u.gap(row, 10);
                TextView summary = u.add(row, u.label("", 13, u.ink, false), 0, W, 1);
                summary.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                u.gap(row, 8);
                TextView state = u.add(row, u.label("", 12, u.textSecondary, false), W, W);
                u.gap(row, 4);
                ImageView arrow = u.add(row, u.icon("right", u.muted, 13), 14, 14);
                sv = new StepViews(row, iconSlot, summary, state, arrow);
                sv.lastRunning = !step.running(); // Force initial icon draw
                holder.stepViews.put(ref, sv);
                panel.addView(row, Math.min(i, panel.getChildCount()), new LinearLayout.LayoutParams(M, W));
            }
            if (sv.lastRunning != step.running() || sv.lastFailed != step.failed() || sv.iconSlot.getChildCount() == 0) {
                sv.lastRunning = step.running();
                sv.lastFailed = step.failed();
                sv.iconSlot.removeAllViews();
                if (step.running()) {
                    View dot = new View(u.a);
                    dot.setBackground(u.circle(u.ok, 0));
                    sv.iconSlot.addView(dot, new FrameLayout.LayoutParams(u.dp(7), u.dp(7), Gravity.CENTER));
                } else if (step.failed()) {
                    sv.iconSlot.addView(u.icon("close", u.danger, 13),
                            new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
                } else {
                    sv.iconSlot.addView(u.icon(isFileStep(step) ? "document" : "terminal", u.textSecondary, 14),
                            new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
                }
            }
            int color = step.failed() ? u.danger : step.running() ? u.ok : u.textSecondary;
            sv.summary.setText(preview(step, entry));
            String statusText = entry == null ? (loading ? "读取中…" : inlineStatus(step)) : status(step, entry);
            sv.state.setText(statusText);
            sv.state.setTextColor(color);
            sv.arrow.setVisibility(entry != null ? View.VISIBLE : View.INVISIBLE);
            final JSONObject boundEntry = entry;
            sv.row.setOnClickListener(v -> {
                u.hapticTap(v);
                if (boundEntry != null) {
                    openDetailSheet(step, boundEntry);
                } else {
                    display(holder, false);
                }
            });
        }
        // Remove any stale retry labels or removed refs.
        for (int i = panel.getChildCount() - 1; i >= 0; i--) {
            View child = panel.getChildAt(i);
            boolean keep = false;
            for (String ref : activeRefs) {
                StepViews sv = holder.stepViews.get(ref);
                if (sv != null && sv.row == child) { keep = true; break; }
            }
            if (!keep) panel.removeViewAt(i);
        }
        holder.stepViews.keySet().retainAll(activeRefs);
    }

    /** Opens a sleek ChatGPT-style Ui.Sheet displaying full command + stdout/stderr with one-tap copy. */
    private void openDetailSheet(Conversation.Step step, JSONObject entry) {
        Ui.Sheet sheet = u.new Sheet(step.label().isEmpty() ? "工具输出" : step.label());
        String statusText = status(step, entry);
        int pillBg = step.failed() ? u.errorSurface : step.running() ? u.accentTint : u.pillBg;
        int pillFg = step.failed() ? u.danger : step.running() ? u.accentChipText : u.textSecondary;
        TextView badge = u.add(sheet.body, u.label(statusText, 12.5f, pillFg, true), W, W);
        badge.setBackground(u.shape(pillBg, 10, 0));
        u.pad(badge, 10, 4);
        u.margin(badge, 0, 2, 0, 12);

        String image = entry.optString("image");
        if (!image.isEmpty()) {
            u.add(sheet.body, u.button("查看截图", true, () -> {
                sheet.dialog.dismiss();
                screen.files.open(image);
            }), M, W);
            sheet.show();
            return;
        }

        String command = entry.optString("command");
        String output = entry.optString("output");
        StringBuilder fullCopy = new StringBuilder();
        if (!command.isEmpty()) {
            String cmdLine = (step.operation() ? "" : "$ ") + command;
            fullCopy.append(cmdLine);
            addCodeSection(sheet.body, "命令", cmdLine, u.ink);
        }
        if (!output.isEmpty()) {
            if (fullCopy.length() > 0) fullCopy.append("\n\n");
            fullCopy.append(output);
            addCodeSection(sheet.body, step.failed() ? "错误输出" : "输出", output, step.failed() ? u.danger : u.ink);
        }
        if (command.isEmpty() && output.isEmpty()) {
            sheet.detail("暂无输出详情");
        } else {
            u.gap(sheet.body, 12);
            String copyPayload = fullCopy.toString();
            u.add(sheet.body, u.button("复制输出", true, () -> {
                copyText(copyPayload, sheet.surface);
                sheet.dismiss();
            }), M, W);
        }
        sheet.show();
    }

    private void addCodeSection(LinearLayout parent, String heading, String content, int color) {
        LinearLayout card = u.add(parent, u.col(), M, W);
        card.setBackground(u.shape(u.codeBg, 12, u.hairline));
        card.setClipToOutline(true);
        u.margin(card, 0, 0, 0, 10);

        LinearLayout hdr = u.add(card, u.row(), M, 34);
        hdr.setBackgroundColor(u.codeHeaderBg);
        u.pad(hdr, 12, 0, 6, 0);
        u.add(hdr, u.label(heading, 12, u.textSecondary, true), 0, W, 1);

        TextView copyBtn = u.add(hdr, u.label("复制", 12, u.textSecondary, true), W, 30);
        copyBtn.setBackground(u.ripple(0, 8, 0));
        copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("copy", u.textSecondary, 13), null, null, null);
        copyBtn.setCompoundDrawablePadding(u.dp(4));
        u.pad(copyBtn, 8, 0);
        Runnable reset = () -> {
            copyBtn.setText("复制");
            copyBtn.setTextColor(u.textSecondary);
            copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("copy", u.textSecondary, 13), null, null, null);
        };
        copyBtn.setOnClickListener(v -> {
            copyText(content, copyBtn);
            copyBtn.removeCallbacks(reset);
            copyBtn.setText("已复制");
            copyBtn.setTextColor(u.ok);
            copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("check", u.ok, 13), null, null, null);
            copyBtn.postDelayed(reset, 1500);
        });

        View sep = u.add(card, new View(u.a), M, 1);
        sep.setBackgroundColor(u.hairline);

        HorizontalScrollView scroll = u.add(card, new HorizontalScrollView(u.a), M, W);
        scroll.setHorizontalScrollBarEnabled(true);
        TextView value = u.text(content, 13, color, false);
        value.setTypeface(Typeface.MONOSPACE);
        value.setTextIsSelectable(true);
        value.setLineSpacing(u.dp(3), 1.05f);
        u.pad(value, 12, 10);
        scroll.addView(value, new FrameLayout.LayoutParams(W, W));
    }

    private void copyText(String value, View anchor) {
        u.a.getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("PI Remote", value));
        if (anchor != null) {
            anchor.performHapticFeedback(Build.VERSION.SDK_INT >= 30
                    ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY);
        }
        if (Build.VERSION.SDK_INT < 33) u.toast("已复制");
    }

    private String inlineStatus(Conversation.Step step) {
        String s = step.stopped() ? "已停止" : step.failed() ? "失败" : step.running() ? "运行中" : "完成";
        if (step.elapsedMs() >= 0) return s + SEPARATOR + formatDuration(step.elapsedMs());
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
        return status + SEPARATOR + formatDuration(ms);
    }
}
