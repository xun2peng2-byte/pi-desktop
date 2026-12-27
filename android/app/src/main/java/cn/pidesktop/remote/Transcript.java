package cn.pidesktop.remote;

import android.graphics.Typeface;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.core.view.OneShotPreDrawListener;
import androidx.recyclerview.widget.ConcatAdapter;
import androidx.recyclerview.widget.DiffUtil;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.RecyclerView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Set;
import java.util.List;
import java.util.concurrent.Future;

import io.noties.markwon.AbstractMarkwonPlugin;
import io.noties.markwon.Markwon;
import io.noties.markwon.MarkwonConfiguration;

import static cn.pidesktop.remote.Ui.*;

final class Transcript extends RecyclerView.Adapter<Transcript.Cell> {
    final FrameLayout panel;
    private final RecyclerView list;
    private final ImageView jump;
    private final Chat screen;
    private final Ui u;
    private Markwon markdown;
    private final LinearLayoutManager layout;
    private final HistoryHeader historyHeader;
    private List<Conversation.Row> items = new ArrayList<>();
    private int historyVersion = -1;
    private boolean following = true;
    private final Set<String> expanded = new HashSet<>();
    private final LinkedHashMap<String, JSONObject> details = new LinkedHashMap<>();
    private final Runnable scrollLatest = this::bottom;

    Transcript(Chat page, Ui ui, View older) {
        screen = page;
        u = ui;
        panel = new FrameLayout(u.a);
        list = new RecyclerView(ui.a);
        layout = new LinearLayoutManager(ui.a);
        list.setLayoutManager(layout);
        list.setItemAnimator(null);
        list.setClipToPadding(false);
        u.pad(list, 0, 8, 0, 12);
        historyHeader = new HistoryHeader(older);
        list.setAdapter(new ConcatAdapter(historyHeader, this));
        panel.addView(list, new FrameLayout.LayoutParams(M, M));
        jump = u.action("arrow", "回到最新消息", () -> {
            list.stopScroll();
            following = true;
            scheduleBottom();
        });
        jump.setRotation(180);
        jump.setElevation(u.dp(4));
        jump.setBackground(u.ripple(u.bg, 24, u.line));
        jump.setVisibility(View.GONE);
        FrameLayout.LayoutParams button = new FrameLayout.LayoutParams(u.dp(44), u.dp(44),
                Gravity.CENTER_HORIZONTAL | Gravity.BOTTOM);
        button.bottomMargin = u.dp(10);
        panel.addView(jump, button);
        list.addOnScrollListener(new RecyclerView.OnScrollListener() {
            @Override public void onScrollStateChanged(RecyclerView view, int state) {
                if (state == RecyclerView.SCROLL_STATE_DRAGGING) following = false;
                if (state == RecyclerView.SCROLL_STATE_IDLE) following = !view.canScrollVertically(1);
            }
            @Override public void onScrolled(RecyclerView view, int dx, int dy) {
                boolean below = view.canScrollVertically(1);
                if (dy < 0 && view.getScrollState() != RecyclerView.SCROLL_STATE_IDLE) following = false;
                if (!below && view.getScrollState() == RecyclerView.SCROLL_STATE_IDLE) following = true;
                jump.setVisibility(!following && below ? View.VISIBLE : View.GONE);
            }
        });
        list.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (following && b - t != ob - ot) scheduleBottom();
        });
    }

    void headerHeight(int height) {
        u.pad(list, 0, height + 4, 0, 12);
        if (following) scheduleBottom();
    }

    // Keep the history action at the start of the conversation, outside the
    // viewport when the user is reading the most recent messages.
    private static final class HistoryHeader extends RecyclerView.Adapter<RecyclerView.ViewHolder> {
        private final View view;
        private boolean visible;
        HistoryHeader(View action) { view = action; }
        void show(boolean enabled) {
            if (visible == enabled) return;
            visible = enabled;
            if (visible) notifyItemInserted(0);
            else notifyItemRemoved(0);
        }
        @Override public int getItemCount() { return visible ? 1 : 0; }
        @Override public RecyclerView.ViewHolder onCreateViewHolder(ViewGroup parent, int type) {
            view.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            return new RecyclerView.ViewHolder(view) {};
        }
        @Override public void onBindViewHolder(RecyclerView.ViewHolder holder, int index) {}
    }

    void update(boolean latest) {
        Conversation data = screen.data;
        historyHeader.show(data.hasMore);
        if (latest) following = true;
        if (historyVersion != data.historyVersion) {
            historyVersion = data.historyVersion;
            replaceHistory(new ArrayList<>(data.rows));
        } else {
            // Between snapshots and prepends, events only replace the last row or append.
            int count = items.size();
            boolean replaced = count > 0 && items.get(count - 1) != data.rows.get(count - 1);
            int appended = data.rows.size() - count;
            if (!replaced && appended == 0 && !latest) return;
            if (replaced) items.set(count - 1, data.rows.get(count - 1));
            if (appended > 0) items.addAll(data.rows.subList(count, data.rows.size()));
            if (replaced) notifyItemChanged(count - 1);
            if (appended > 0) notifyItemRangeInserted(count, appended);
        }
        if (following) scheduleBottom();
    }

    private void replaceHistory(List<Conversation.Row> next) {
        List<Conversation.Row> old = items;
        DiffUtil.DiffResult diff = DiffUtil.calculateDiff(new DiffUtil.Callback() {
            @Override public int getOldListSize() { return old.size(); }
            @Override public int getNewListSize() { return next.size(); }
            @Override public boolean areItemsTheSame(int i, int j) {
                Conversation.Row x = old.get(i), y = next.get(j);
                return x == y || (x.user == y.user && x.time > 0 && x.time == y.time);
            }
            @Override public boolean areContentsTheSame(int i, int j) {
                Conversation.Row x = old.get(i), y = next.get(j);
                return x == y || (x.text.equals(y.text) && x.pictures.equals(y.pictures) && x.error == y.error);
            }
        }, false);
        items = next;
        diff.dispatchUpdatesTo(this);
    }

    private void scheduleBottom() {
        if (items.isEmpty()) return;
        list.removeCallbacks(scrollLatest);
        list.post(scrollLatest);
    }

    private void bottom() {
        if (!following || items.isEmpty()) return;
        list.scrollToPosition(items.size() - 1 + historyHeader.getItemCount());
        // RecyclerView lays out the target after the animation callback. Measure
        // just before drawing so one tall reply lands on its last line.
        OneShotPreDrawListener.add(list, this::alignBottom);
    }

    private void alignBottom() {
        if (!following || items.isEmpty()) return;
        View last = layout.findViewByPosition(items.size() - 1 + historyHeader.getItemCount());
        if (last != null) list.scrollBy(0, Math.max(0, last.getBottom() - list.getHeight() + list.getPaddingBottom()));
        jump.setVisibility(View.GONE);
    }

    void dispose() {
        list.removeCallbacks(scrollLatest);
        list.setAdapter(null);
    }

    private Markwon renderer() {
        if (markdown == null) markdown = Markwon.builder(u.a).usePlugin(new AbstractMarkwonPlugin() {
            @Override public void configureConfiguration(MarkwonConfiguration.Builder builder) {
                builder.linkResolver((view, link) -> screen.link(link));
            }
        }).build();
        return markdown;
    }

    @Override public int getItemCount() { return items.size(); }
    @Override public Cell onCreateViewHolder(ViewGroup parent, int type) { return new Cell(u.col()); }
    @Override public void onBindViewHolder(Cell cell, int position) { cell.bind(items.get(position)); }
    @Override public void onViewRecycled(Cell cell) {
        cell.clear();
    }

    final class Cell extends RecyclerView.ViewHolder {
        final LinearLayout body;
        final TextView text;
        Conversation.Row bound;
        private Future<?> format;
        Cell(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            u.pad(root, 19, 9);
            body = u.add(root, u.col(), W, W);
            text = u.add(body, u.text("", 16, u.ink, false), W, W);
            text.setTextIsSelectable(true);
            text.setLinkTextColor(u.accent);
            text.setLineSpacing(u.dp(4), 1.07f);
        }
        void clear() {
            if (format != null) format.cancel(false);
            format = null;
            bound = null;
            if (body.getChildCount() > 1) body.removeViews(1, body.getChildCount() - 1);
        }

        private void commands(Conversation.Commands group) {
            String key = group.steps().get(0).ref();
            String title = group.label();
            TextView button = u.add(body, u.label(title, 14, u.muted, false), W, 42);
            int divider = title.indexOf(" · ");
            if (group.failed() > 0 && divider > 0) {
                SpannableString styled = new SpannableString(title);
                styled.setSpan(new ForegroundColorSpan(u.danger), divider + 3, title.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
                button.setText(styled);
            }
            button.setBackground(u.ripple(0, 12, 0));
            button.setCompoundDrawablePadding(u.dp(7));
            LinearLayout panel = u.add(body, u.col(), M, W);
            boolean open = !key.isEmpty() && expanded.contains(key);
            setExpanded(group, button, panel, open);
            button.setOnClickListener(v -> {
                boolean expand = panel.getVisibility() == View.GONE;
                if (expand) {
                    following = false;
                    if (!key.isEmpty()) expanded.add(key);
                } else expanded.remove(key);
                setExpanded(group, button, panel, expand);
            });
        }

        private void setExpanded(Conversation.Commands group, TextView button, LinearLayout panel, boolean expand) {
            panel.setVisibility(expand ? View.VISIBLE : View.GONE);
            button.setContentDescription(group.label() + (expand ? "，收起详情" : "，展开详情"));
            button.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("command", u.muted, 16), null,
                    u.glyph(expand ? "down" : "right", u.muted, 15), null);
            if (!expand) { panel.removeAllViews(); return; }
            JSONArray refs = new JSONArray();
            for (Conversation.Step step : group.steps()) {
                JSONObject entry = details.get(step.ref());
                if (!step.ref().isEmpty() && (entry == null || entry.optInt("revision") < step.revision())) refs.put(step.ref());
            }
            if (refs.length() == 0) { paintSteps(group, panel, false); return; }
            paintSteps(group, panel, true);
            screen.commandDetails(refs, response -> {
                if (bound == null || bound.commands != group || panel.getParent() != body
                        || panel.getVisibility() != View.VISIBLE) return;
                JSONObject data = response == null ? null : response.optJSONObject("data");
                JSONArray entries = Conversation.array(data, "entries");
                for (int i = 0; i < entries.length(); i++) {
                    JSONObject item = entries.optJSONObject(i);
                    if (item == null) continue;
                    details.put(item.optString("ref"), item);
                    if (details.size() > 128) details.remove(details.keySet().iterator().next());
                }
                paintSteps(group, panel, false);
                if (data == null) {
                    TextView retry = u.add(panel, u.label("详情暂不可用，点此重试", 14, u.accent, false), M, 44);
                    retry.setOnClickListener(v -> setExpanded(group, button, panel, true));
                }
            });
        }

        private void paintSteps(Conversation.Commands group, LinearLayout panel, boolean loading) {
            panel.removeAllViews();
            if (group.steps().stream().allMatch(step -> step.ref().isEmpty())) {
                group.kinds().forEach((name, count) -> u.add(panel, u.text(name + "　" + count + " 条", 14, u.muted, false), M, W));
                return;
            }
            for (Conversation.Step step : group.steps()) {
                JSONObject entry = details.get(step.ref());
                LinearLayout box = u.add(panel, u.col(), M, W);
                box.setBackground(u.shape(u.soft, 12, 0));
                u.pad(box, 12, 11);
                u.margin(box, 0, 0, 0, 7);
                LinearLayout header = u.add(box, u.row(), M, W);
                int color = step.failed() ? u.danger : step.running() ? u.accent : u.muted;
                u.add(header, u.text(step.label(), 13, color, true), 0, W, 1);
                String status = step.stopped() ? "已停止" : step.failed() ? "失败" : step.running() ? "运行中" : "完成";
                if (entry != null && entry.has("elapsed")) {
                    long ms = entry.optLong("elapsed");
                    status += " · " + (ms >= 1000 ? String.format(Locale.ROOT, "%.1f 秒", ms / 1000.0) : ms + " ms");
                }
                u.add(header, u.label(status, 12, color, false), W, W);
                if (entry == null) {
                    code(box, loading ? "正在读取…" : "暂无详情", u.muted);
                    continue;
                }
                String cmd = entry.optString("command"), output = entry.optString("output"), image = entry.optString("image");
                if (!cmd.isEmpty() && image.isEmpty()) code(box, (step.operation() ? "" : "$ ") + cmd, u.ink);
                if (!output.isEmpty() && image.isEmpty()) code(box, output, step.failed() ? color : u.muted);
                if (!image.isEmpty()) {
                    TextView view = u.add(box, u.label("查看截图", 14, u.accent, true), M, 44);
                    view.setOnClickListener(v -> screen.files.open(image));
                }
            }
        }

        private void code(LinearLayout parent, String line, int color) {
            TextView value = u.add(parent, u.text(line, 13, color, false), M, W);
            value.setTypeface(Typeface.MONOSPACE);
            value.setTextIsSelectable(true);
            u.pad(value, 0, 6, 0, 0);
        }

        void bind(Conversation.Row row) {
            clear();
            bound = row;
            LinearLayout root = (LinearLayout) itemView;
            root.setGravity(row.user ? Gravity.END : Gravity.START);
            u.pad(root, row.user ? 59 : 19, 9, 19, 9);
            body.setBackground(row.user ? u.shape(u.soft, 20, 0) : null);
            body.getLayoutParams().width = row.commands != null || !row.user && !row.pictures.isEmpty() ? M : W;
            u.pad(body, row.user ? 15 : 0, row.user ? 11 : 2);
            text.setTextColor(row.error ? u.danger : u.ink);
            text.setVisibility(row.text.isEmpty() ? View.GONE : View.VISIBLE);
            if (row.commands != null) { text.setText(""); commands(row.commands); return; }
            for (String name : row.attachments) {
                TextView file = u.add(body, u.label(name, 14, u.ink, true), W, 40);
                file.setBackground(u.shape(u.bg, 12, u.line));
                file.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
                file.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("document", u.accent, 18), null, null, null);
                file.setCompoundDrawablePadding(u.dp(7));
                file.setTooltipText(name);
                u.pad(file, 10, 0);
                if (body.getChildCount() > 2 || !row.text.isEmpty()) u.margin(file, 0, 6, 0, 0);
            }
            for (Conversation.Picture picture : row.pictures) {
                screen.files.attach(body, picture, row.user, () -> {
                    if (following) scheduleBottom();
                });
            }
            if (row.user || row.text.length() > 80000) text.setText(row.text);
            else if (row.text.length() < 3200) renderer().setMarkdown(text, row.text);
            else {
                text.setText(row.text);
                Markwon parser = renderer();
                format = Photos.IO.submit(() -> {
                    Spanned rich = parser.toMarkdown(row.text);
                    text.post(() -> {
                        if (bound != row) return;
                        parser.setParsedMarkdown(text, rich);
                        if (following) scheduleBottom();
                    });
                });
            }
        }
    }
}
