package cn.pidesktop.remote;

import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.annotation.SuppressLint;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.graphics.Typeface;
import android.os.Build;
import android.text.SpannableString;
import android.text.Spanned;
import android.text.style.ForegroundColorSpan;
import android.view.Gravity;
import android.view.Menu;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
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

import io.noties.markwon.AbstractMarkwonPlugin;
import io.noties.markwon.Markwon;
import io.noties.markwon.MarkwonConfiguration;
import io.noties.markwon.ext.tables.TableAwareMovementMethod;
import io.noties.markwon.ext.tables.TablePlugin;
import io.noties.markwon.ext.tables.TableTheme;
import io.noties.markwon.movement.MovementMethodPlugin;

import static cn.pidesktop.remote.Ui.*;

final class Transcript extends RecyclerView.Adapter<Transcript.Cell> {
    private static final Object ACTIONS = new Object();
    private static final int MAX_RICH = 80000;
    final FrameLayout panel;
    private final RecyclerView list;
    private final ImageView jump;
    private final Chat screen;
    private final Ui u;
    private Markwon markdown;
    private final LinearLayoutManager layout;
    private final HistoryHeader historyHeader;
    private final Pending pending = new Pending();
    private final Speaker speaker;
    private boolean running;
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
        speaker = new Speaker(u.a, () -> u.toast("系统没有可用的朗读服务"));
        list = new RecyclerView(ui.a);
        layout = new LinearLayoutManager(ui.a);
        list.setLayoutManager(layout);
        list.setItemAnimator(null);
        list.setClipToPadding(false);
        u.pad(list, 0, 8, 0, 12);
        historyHeader = new HistoryHeader(older);
        list.setAdapter(new ConcatAdapter(historyHeader, this, pending));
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

    /** A pulsing dot below the last message while no text is arriving. */
    private final class Pending extends RecyclerView.Adapter<RecyclerView.ViewHolder> {
        private boolean visible;
        void show(boolean enabled) {
            if (visible == enabled) return;
            visible = enabled;
            if (visible) notifyItemInserted(0);
            else notifyItemRemoved(0);
            if (visible && following) scheduleBottom();
        }
        @Override public int getItemCount() { return visible ? 1 : 0; }
        @Override public RecyclerView.ViewHolder onCreateViewHolder(ViewGroup parent, int type) {
            FrameLayout row = new FrameLayout(u.a);
            row.setLayoutParams(new RecyclerView.LayoutParams(M, u.dp(34)));
            row.setContentDescription("正在处理");
            View dot = new View(u.a);
            dot.setBackground(u.shape(u.ink, 6, 0));
            FrameLayout.LayoutParams place = new FrameLayout.LayoutParams(u.dp(12), u.dp(12), Gravity.CENTER_VERTICAL);
            place.setMarginStart(u.dp(20));
            row.addView(dot, place);
            ObjectAnimator pulse = ObjectAnimator.ofPropertyValuesHolder(dot,
                    PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, .6f), PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, .6f),
                    PropertyValuesHolder.ofFloat(View.ALPHA, 1f, .4f));
            pulse.setDuration(650);
            pulse.setRepeatCount(ValueAnimator.INFINITE);
            pulse.setRepeatMode(ValueAnimator.REVERSE);
            dot.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
                @Override public void onViewAttachedToWindow(View v) { pulse.start(); }
                @Override public void onViewDetachedFromWindow(View v) { pulse.cancel(); }
            });
            return new RecyclerView.ViewHolder(row) {};
        }
        @Override public void onBindViewHolder(RecyclerView.ViewHolder holder, int index) {}
    }

    void update(boolean latest) {
        Conversation data = screen.data;
        historyHeader.show(data.hasMore);
        if (latest) following = true;
        int before = items.size();
        paint(data, latest);
        if (running != data.running || before != items.size()) {
            running = data.running;
            if (!items.isEmpty()) notifyItemRangeChanged(0, items.size(), ACTIONS);
            if (following) scheduleBottom();
        }
        Conversation.Row last = items.isEmpty() ? null : items.get(items.size() - 1);
        pending.show(running && last != null && (last.user
                || last.commands != null && last.commands.steps().stream().noneMatch(Conversation.Step::running)));
    }

    /** Only the last text of a finished turn carries the action buttons. */
    private boolean finalAnswer(int position) {
        Conversation.Row row = items.get(position);
        if (row.user || row.commands != null || row.text.isEmpty()) return false;
        for (int i = position + 1; i < items.size(); i++) {
            if (items.get(i).user) return true;
            if (items.get(i).commands == null) return false;
        }
        return !running;
    }

    private void copy(String value) {
        u.a.getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("PI Remote", value));
        // Newer versions show their own confirmation.
        if (Build.VERSION.SDK_INT < 33) u.toast("已复制");
    }

    private void share(String value) {
        u.a.startActivity(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, value), null));
    }

    private void speak(String value) { speaker.toggle(renderer().toMarkdown(value).toString()); }

    private void select(String value) {
        Ui.Sheet sheet = u.new Sheet("选择文字");
        TextView content = sheet.detail(value);
        content.setTextColor(u.ink);
        content.setTextIsSelectable(true);
        sheet.show();
    }

    private void paint(Conversation data, boolean latest) {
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
        list.scrollToPosition(lastPosition());
        // RecyclerView lays out the target after the animation callback. Measure
        // just before drawing so one tall reply lands on its last line.
        OneShotPreDrawListener.add(list, this::alignBottom);
    }

    private int lastPosition() { return items.size() - 1 + historyHeader.getItemCount() + pending.getItemCount(); }

    private void alignBottom() {
        if (!following || items.isEmpty()) return;
        View last = layout.findViewByPosition(lastPosition());
        if (last != null) list.scrollBy(0, Math.max(0, last.getBottom() - list.getHeight() + list.getPaddingBottom()));
        jump.setVisibility(View.GONE);
    }

    void dispose() {
        list.removeCallbacks(scrollLatest);
        list.setAdapter(null);
        speaker.close();
    }

    private Markwon renderer() {
        if (markdown == null) markdown = Markwon.builder(u.a).usePlugin(new AbstractMarkwonPlugin() {
            @Override public void configureConfiguration(MarkwonConfiguration.Builder builder) {
                builder.linkResolver((view, link) -> screen.link(link));
            }
        }).usePlugin(TablePlugin.create(TableTheme.buildWithDefaults(u.a)
                .tableBorderColor(u.line).tableBorderWidth(u.dp(1)).tableCellPadding(u.dp(8))
                .tableHeaderRowBackgroundColor(u.soft).tableOddRowBackgroundColor(0).build()))
                .usePlugin(MovementMethodPlugin.create(TableAwareMovementMethod.create())).build();
        return markdown;
    }

    @Override public int getItemCount() { return items.size(); }
    @Override public Cell onCreateViewHolder(ViewGroup parent, int type) { return new Cell(u.col()); }
    @Override public void onBindViewHolder(Cell cell, int position) {
        cell.bind(items.get(position));
        cell.actions.setVisibility(finalAnswer(position) ? View.VISIBLE : View.GONE);
    }
    @Override public void onBindViewHolder(Cell cell, int position, List<Object> payloads) {
        if (payloads.isEmpty() || payloads.stream().anyMatch(change -> change != ACTIONS)) onBindViewHolder(cell, position);
        else cell.actions.setVisibility(finalAnswer(position) ? View.VISIBLE : View.GONE);
    }
    @Override public void onViewRecycled(Cell cell) {
        cell.clear();
    }

    final class Cell extends RecyclerView.ViewHolder {
        final LinearLayout body;
        final TextView text;
        final LinearLayout actions;
        private final LinearLayout blocks;
        private final List<MarkdownBlocks.Block> shown = new ArrayList<>();
        Conversation.Row bound;
        private boolean menuOpened;
        Cell(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            u.pad(root, 19, 9);
            body = u.add(root, u.col(), W, W);
            text = u.add(body, prose(), W, W);
            blocks = u.add(body, u.col(), M, W);
            actions = u.add(root, u.row(), W, 40);
            u.margin(actions, -10, 0, 0, 0);
            button("copy", "复制", () -> copy(bound.text));
            button("speak", "朗读或停止", () -> speak(bound.text));
            button("share", "分享", () -> share(bound.text));
        }

        private void button(String icon, String hint, Runnable tap) {
            ImageView view = u.add(actions, u.action(icon, hint, tap), 40, 40);
            view.setImageDrawable(u.glyph(icon, u.muted, 18));
        }

        private TextView prose() {
            TextView view = u.text("", 16, u.ink, false);
            view.setLinkTextColor(u.accent);
            view.setLineSpacing(u.dp(4), 1.07f);
            view.setDefaultFocusHighlightEnabled(false);
            messageMenu(view);
            return view;
        }

        /** The system context menu opens at the finger and leaves the keyboard alone. */
        @SuppressLint("ClickableViewAccessibility")
        private void messageMenu(View view) {
            view.setOnCreateContextMenuListener((menu, v, info) -> {
                if (bound == null || bound.text.isEmpty()) return;
                menuOpened = true;
                String value = bound.text;
                menuItem(menu, "复制", () -> copy(value));
                menuItem(menu, "选择文字", () -> select(value));
                if (!bound.user) menuItem(menu, "朗读或停止", () -> speak(value));
                menuItem(menu, "分享", () -> share(value));
            });
            // Lifting the finger after a long press must not also open the link below it.
            view.setOnTouchListener((v, event) -> {
                if (event.getActionMasked() == MotionEvent.ACTION_DOWN) menuOpened = false;
                if (event.getActionMasked() != MotionEvent.ACTION_UP || !menuOpened) return false;
                v.setPressed(false);
                return true;
            });
        }

        private void menuItem(Menu menu, String title, Runnable tap) {
            menu.add(title).setOnMenuItemClickListener(item -> { tap.run(); return true; });
        }

        /** Finished blocks keep their views while the rest of the reply is streaming. */
        private void showBlocks(Conversation.Row row) {
            List<MarkdownBlocks.Block> next = row.text.length() > MAX_RICH
                    ? List.of(new MarkdownBlocks.Block(false, "", row.text)) : MarkdownBlocks.split(row.text);
            for (int i = 0; i < next.size(); i++) {
                MarkdownBlocks.Block block = next.get(i);
                MarkdownBlocks.Block old = i < shown.size() ? shown.get(i) : null;
                if (block.equals(old)) continue;
                if (old != null && (old.code() != block.code() || !old.language().equals(block.language()))) {
                    trim(i);
                    old = null;
                }
                View view = old != null ? blocks.getChildAt(i) : block.code() ? codeBlock(i, block.language()) : prose();
                if (old == null) {
                    u.add(blocks, view, M, W);
                    if (i > 0) u.margin(view, 0, 10, 0, 0);
                    shown.add(block);
                } else shown.set(i, block);
                if (block.code()) ((TextView) view.findViewWithTag("code")).setText(block.text());
                else markdown((TextView) view, block, i, row.error);
            }
            trim(next.size());
        }

        private void trim(int count) {
            while (shown.size() > count) {
                shown.remove(shown.size() - 1);
                blocks.removeViewAt(shown.size());
            }
        }

        private void markdown(TextView view, MarkdownBlocks.Block block, int index, boolean error) {
            view.setTextColor(error ? u.danger : u.ink);
            String source = block.text();
            if (source.length() > MAX_RICH) { view.setText(source); return; }
            Markwon parser = renderer();
            if (source.length() < 3200) { parser.setMarkdown(view, source); return; }
            view.setText(source);
            Photos.IO.execute(() -> {
                Spanned rich = parser.toMarkdown(source);
                view.post(() -> {
                    if (index >= shown.size() || shown.get(index) != block || blocks.getChildAt(index) != view) return;
                    parser.setParsedMarkdown(view, rich);
                    if (following) scheduleBottom();
                });
            });
        }

        private View codeBlock(int index, String language) {
            LinearLayout box = u.col();
            box.setBackground(u.shape(u.soft, 14, 0));
            LinearLayout header = u.add(box, u.row(), M, 40);
            u.pad(header, 14, 0, 2, 0);
            u.add(header, u.label(language.isEmpty() ? "代码" : language, 12, u.muted, false), 0, W, 1);
            ImageView copy = u.add(header, u.action("copy", "复制代码", () -> copy(shown.get(index).text())), 40, 40);
            copy.setImageDrawable(u.glyph("copy", u.muted, 16));
            HorizontalScrollView scroll = u.add(box, new HorizontalScrollView(u.a), M, W);
            scroll.setHorizontalScrollBarEnabled(false);
            TextView code = u.text("", 13, u.ink, false);
            code.setTag("code");
            code.setTypeface(Typeface.MONOSPACE);
            u.pad(code, 14, 0, 14, 14);
            messageMenu(code);
            scroll.addView(code, new FrameLayout.LayoutParams(W, W));
            return box;
        }
        void clear() {
            bound = null;
            if (body.getChildCount() > 2) body.removeViews(2, body.getChildCount() - 2);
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
            body.getLayoutParams().width = row.user ? W : M;
            u.pad(body, row.user ? 15 : 0, row.user ? 11 : 2);
            text.setTextColor(row.error ? u.danger : u.ink);
            text.setVisibility(!row.user || row.text.isEmpty() ? View.GONE : View.VISIBLE);
            blocks.setVisibility(row.user || row.text.isEmpty() ? View.GONE : View.VISIBLE);
            if (row.commands != null) { text.setText(""); commands(row.commands); return; }
            for (String name : row.attachments) {
                TextView file = u.add(body, u.label(name, 14, u.ink, true), W, 40);
                file.setBackground(u.shape(u.bg, 12, u.line));
                file.setEllipsize(android.text.TextUtils.TruncateAt.MIDDLE);
                file.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("document", u.accent, 18), null, null, null);
                file.setCompoundDrawablePadding(u.dp(7));
                file.setTooltipText(name);
                u.pad(file, 10, 0);
                if (body.getChildCount() > 3 || !row.text.isEmpty()) u.margin(file, 0, 6, 0, 0);
            }
            for (Conversation.Picture picture : row.pictures) {
                screen.files.attach(body, picture, row.user, () -> {
                    if (following) scheduleBottom();
                });
            }
            if (row.user) text.setText(row.text);
            else showBlocks(row);
        }
    }
}
