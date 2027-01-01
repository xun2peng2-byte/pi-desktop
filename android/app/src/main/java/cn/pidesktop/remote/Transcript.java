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
import android.text.TextUtils;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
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

import org.json.JSONObject;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import io.noties.markwon.AbstractMarkwonPlugin;
import io.noties.markwon.Markwon;
import io.noties.markwon.MarkwonConfiguration;
import io.noties.markwon.ext.tables.TableAwareMovementMethod;
import io.noties.markwon.ext.tables.TablePlugin;
import io.noties.markwon.ext.tables.TableTheme;
import io.noties.markwon.movement.MovementMethodPlugin;

import static cn.pidesktop.remote.Ui.*;

/**
 * 120fps transcript renderer with split ViewTypes, incremental Markdown/table splitting,
 * zero-flicker async Markwon pool, collapsible live thinking accordion, and stable scroll following.
 */
final class Transcript extends RecyclerView.Adapter<RecyclerView.ViewHolder> {
    private static final int TYPE_USER = 0, TYPE_ASSISTANT = 1, TYPE_COMMANDS = 2;
    private static final Object ACTIONS = new Object();
    private static final Object STREAM_PAYLOAD = new Object();
    private static final Object COMMANDS_PAYLOAD = new Object();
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
    private final Queue queue = new Queue();
    private final Speaker speaker;
    private final CommandPanel commands;
    private final MarkwonPool markwonPool = new MarkwonPool();
    private final Map<String, Boolean> thinkingExpanded = new HashMap<>();
    private final Runnable scrollLatest = this::bottom;

    private List<Conversation.Row> items = new ArrayList<>();
    private int historyVersion = -1;
    private int lastFinalPos = -1;
    private boolean running;
    private boolean following = true;
    private boolean preDrawPending;

    Transcript(Chat page, Ui ui, View older, LinkedHashMap<String, JSONObject> sharedCommandDetails) {
        screen = page;
        commands = new CommandPanel(page, ui, () -> following = false, sharedCommandDetails);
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
        list.setAdapter(new ConcatAdapter(historyHeader, this, pending, queue));
        panel.addView(list, new FrameLayout.LayoutParams(M, M));
        jump = u.action("arrow", "回到最新消息", () -> {
            panel.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY);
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
                if (state == RecyclerView.SCROLL_STATE_IDLE) {
                    following = !view.canScrollVertically(1);
                    jump.setVisibility(following ? View.GONE : View.VISIBLE);
                }
            }
            @Override public void onScrolled(RecyclerView view, int dx, int dy) {
                boolean below = view.canScrollVertically(1);
                if (dy < 0 && view.getScrollState() != RecyclerView.SCROLL_STATE_IDLE) following = false;
                if (!below && view.getScrollState() == RecyclerView.SCROLL_STATE_IDLE) following = true;
                jump.setVisibility(!following && below ? View.VISIBLE : View.GONE);
            }
        });
        list.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            if (following && b - t != ob - ot && list.getScrollState() == RecyclerView.SCROLL_STATE_IDLE)
                scheduleBottom();
        });
    }

    LinkedHashMap<String, JSONObject> commandDetailsCache() { return commands.detailsCache(); }

    void headerHeight(int height) {
        u.pad(list, 0, height + 4, 0, 12);
        if (following) scheduleBottom();
    }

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

    /** Pulsing indicator + live Antigravity phase & elapsed timer below the last message while waiting. */
    private final class Pending extends RecyclerView.Adapter<Pending.Holder> {
        private boolean visible;
        private String phaseText = "";
        private long startedAt;

        void show(boolean enabled, String label, long sinceMs) {
            String nextLabel = label == null ? "" : label;
            boolean wasVisible = visible;
            boolean changed = wasVisible != enabled || !nextLabel.equals(phaseText) || startedAt != sinceMs;
            visible = enabled;
            phaseText = nextLabel;
            startedAt = sinceMs;
            if (!changed) return;
            if (wasVisible == enabled) {
                if (enabled) notifyItemChanged(0, Boolean.TRUE);
            } else if (enabled) {
                notifyItemInserted(0);
            } else {
                notifyItemRemoved(0);
            }
            if (visible && following) scheduleBottom();
        }

        @Override public int getItemCount() { return visible ? 1 : 0; }

        @Override public Holder onCreateViewHolder(ViewGroup parent, int type) {
            LinearLayout row = u.row();
            row.setLayoutParams(new RecyclerView.LayoutParams(M, u.dp(36)));
            u.pad(row, 20, 0);
            View dot = new View(u.a);
            dot.setBackground(u.shape(u.accent, 5, 0));
            u.add(row, dot, 10, 10);
            u.gap(row, 9);
            TextView label = u.add(row, u.label("", 13, u.muted, false), 0, W, 1);
            return new Holder(row, dot, label);
        }

        @Override public void onBindViewHolder(Holder holder, int index) { holder.bind(phaseText, startedAt); }
        @Override public void onBindViewHolder(Holder holder, int index, List<Object> payloads) { holder.bind(phaseText, startedAt); }

        final class Holder extends RecyclerView.ViewHolder {
            final TextView label;
            final ObjectAnimator pulse;
            private String currentText = "";
            private long currentStart;
            private boolean attached;
            private final Runnable ticker = new Runnable() {
                @Override public void run() {
                    if (!attached) return;
                    renderLabel();
                    label.postDelayed(this, 250);
                }
            };

            Holder(LinearLayout row, View dot, TextView label) {
                super(row);
                this.label = label;
                pulse = ObjectAnimator.ofPropertyValuesHolder(dot,
                        PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, .55f),
                        PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, .55f),
                        PropertyValuesHolder.ofFloat(View.ALPHA, 1f, .35f));
                pulse.setDuration(650);
                pulse.setRepeatCount(ValueAnimator.INFINITE);
                pulse.setRepeatMode(ValueAnimator.REVERSE);
                row.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
                    @Override public void onViewAttachedToWindow(View v) {
                        attached = true;
                        pulse.start();
                        label.removeCallbacks(ticker);
                        label.post(ticker);
                    }
                    @Override public void onViewDetachedFromWindow(View v) {
                        attached = false;
                        pulse.cancel();
                        label.removeCallbacks(ticker);
                    }
                });
            }

            void bind(String text, long since) {
                currentText = text;
                currentStart = since;
                renderLabel();
            }

            private void renderLabel() {
                String base = currentText.isEmpty() ? "正在处理" : currentText;
                if (currentStart > 0) {
                    long elapsed = Math.max(0, System.currentTimeMillis() - currentStart);
                    if (elapsed >= 1000) {
                        String secs = String.format(Locale.ROOT, "%.1fs", elapsed / 1000.0);
                        label.setText(base.endsWith("…") ? base.substring(0, base.length() - 1) + " · " + secs : base + " · " + secs);
                        itemView.setContentDescription(label.getText());
                        return;
                    }
                }
                label.setText(base.endsWith("…") ? base : base + "…");
                itemView.setContentDescription(label.getText());
            }
        }
    }

    /** Optimistic outbox & mid-turn steers rendered seamlessly at the bottom with inline retry/edit/remove. */
    private final class Queue extends RecyclerView.Adapter<Queue.ItemHolder> {
        private List<MessageQueue.Item> waiting = List.of();

        void show(List<MessageQueue.Item> next) {
            if (waiting.equals(next)) return;
            waiting = next;
            notifyDataSetChanged();
            if (following) scheduleBottom();
        }

        @Override public int getItemCount() { return waiting.size(); }

        @Override public ItemHolder onCreateViewHolder(ViewGroup parent, int type) {
            return new ItemHolder(u.col());
        }

        @Override public void onBindViewHolder(ItemHolder holder, int position) {
            holder.bind(waiting.get(position));
        }

        @Override public void onViewRecycled(ItemHolder holder) { holder.clear(); }

        final class ItemHolder extends RecyclerView.ViewHolder {
            final UserCell bubble;
            final LinearLayout footer;
            final TextView state, retryBtn, editBtn, removeBtn;

            ItemHolder(LinearLayout root) {
                super(root);
                root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
                root.setGravity(Gravity.END);
                bubble = new UserCell(u.col());
                root.addView(bubble.itemView, new LinearLayout.LayoutParams(M, W));
                footer = u.add(root, u.row(), W, W);
                u.pad(footer, 19, 0, 22, 4);
                state = u.add(footer, u.label("", 12, u.muted, false), W, W);
                retryBtn = actionChip(footer, "重试", u.accent);
                editBtn = actionChip(footer, "编辑", u.muted);
                removeBtn = actionChip(footer, "移除", u.muted);
            }

            private TextView actionChip(LinearLayout parent, String text, int color) {
                u.gap(parent, 10);
                TextView btn = u.add(parent, u.label(text, 12, color, true), W, 30);
                btn.setBackground(u.ripple(0, 10, 0));
                u.pad(btn, 6, 0);
                return btn;
            }

            void bind(MessageQueue.Item item) {
                bubble.bind(item.row());
                state.setText(item.displayLabel(screen.isAcp()));
                int color = item.state() == MessageQueue.State.FAILED ? u.danger
                        : item.state() == MessageQueue.State.MISSED ? u.warn : u.muted;
                state.setTextColor(color);
                boolean actionable = item.state() == MessageQueue.State.FAILED || item.state() == MessageQueue.State.MISSED;
                retryBtn.setVisibility(actionable ? View.VISIBLE : View.GONE);
                editBtn.setVisibility(actionable ? View.VISIBLE : View.GONE);
                removeBtn.setVisibility(actionable ? View.VISIBLE : View.GONE);
                if (actionable) {
                    retryBtn.setOnClickListener(v -> screen.retryQueued(item));
                    editBtn.setOnClickListener(v -> screen.editQueued(item));
                    removeBtn.setOnClickListener(v -> screen.removeQueued(item));
                }
            }

            void clear() { bubble.clear(); }
        }
    }

    void update(boolean latest) {
        Conversation data = screen.data;
        historyHeader.show(data.hasMore);
        if (latest) following = true;
        int before = items.size();
        paint(data, latest);
        int nextFinal = findLastFinalAnswerPos(data.running);
        if (running != data.running || before != items.size() || nextFinal != lastFinalPos) {
            int oldFinal = lastFinalPos;
            running = data.running;
            lastFinalPos = nextFinal;
            if (oldFinal >= 0 && oldFinal < items.size() && oldFinal != nextFinal) {
                notifyItemChanged(oldFinal, ACTIONS);
            }
            if (nextFinal >= 0 && nextFinal < items.size()) {
                notifyItemChanged(nextFinal, ACTIONS);
            }
            if (following) scheduleBottom();
        }
        Conversation.Row last = items.isEmpty() ? null : items.get(items.size() - 1);
        boolean activeThinkingRow = last != null && !last.user && last.thinkingActive;
        boolean activeStreamingText = last != null && !last.user && last.commands == null && !last.text.isEmpty();
        boolean waitingForReply = (running || data.queue.hasActive()) && !activeThinkingRow
                && (last == null || last.user || !data.phaseLabel.isEmpty()
                || (last.commands != null && last.commands.steps().stream().noneMatch(Conversation.Step::running))
                || (!activeStreamingText && last.commands == null));
        String pendingLabel = !data.phaseLabel.isEmpty() ? data.phaseLabel
                : (!running && data.queue.hasActive()) ? "正在连接模型" : "正在处理";
        long pendingSince = data.phaseStartedAt > 0 ? data.phaseStartedAt : 0;
        pending.show(waitingForReply, pendingLabel, pendingSince);
        queue.show(data.queue.items());
    }

    /** Preserve exact viewport anchor when loading older messages at the top of the transcript. */
    void prependWithAnchor(Runnable applyPrepend) {
        int firstPos = layout.findFirstVisibleItemPosition();
        View firstView = firstPos >= 0 ? layout.findViewByPosition(firstPos) : null;
        int topOffset = firstView != null ? firstView.getTop() - list.getPaddingTop() : 0;
        int oldHeaderCount = historyHeader.getItemCount();
        int oldSize = items.size();
        applyPrepend.run();
        int added = screen.data.rows.size() - oldSize;
        following = false;
        update(false);
        if (firstPos >= 0 && added > 0) {
            int newHeaderCount = historyHeader.getItemCount();
            int targetPos = Math.max(0, firstPos + added + (newHeaderCount - oldHeaderCount));
            layout.scrollToPositionWithOffset(targetPos, topOffset);
        }
    }

    private int findLastFinalAnswerPos(boolean isRunning) {
        if (isRunning) return -1;
        for (int i = items.size() - 1; i >= 0; i--) {
            Conversation.Row r = items.get(i);
            if (r.user) return -1;
            if (r.commands == null && !r.text.isEmpty()) return i;
        }
        return -1;
    }

    /** Only the last text of a finished turn carries the action buttons. */
    private boolean finalAnswer(int position) {
        if (position < 0 || position >= items.size()) return false;
        Conversation.Row row = items.get(position);
        if (row.user || row.commands != null || row.text.isEmpty()) return false;
        for (int i = position + 1; i < items.size(); i++) {
            if (items.get(i).user) return true;
            if (items.get(i).commands == null) return false;
        }
        return !running;
    }

    private void copy(String value, View anchor) {
        u.a.getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("PI Remote", value));
        if (anchor != null) {
            anchor.performHapticFeedback(Build.VERSION.SDK_INT >= 30
                    ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY);
        }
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

    private static int viewTypeOf(Conversation.Row row) {
        if (row.user) return TYPE_USER;
        if (row.commands != null) return TYPE_COMMANDS;
        return TYPE_ASSISTANT;
    }

    private void paint(Conversation data, boolean latest) {
        if (historyVersion != data.historyVersion) {
            historyVersion = data.historyVersion;
            replaceHistory(new ArrayList<>(data.rows));
        } else {
            // Between snapshots and prepends, events only replace the last row or append.
            int count = items.size();
            boolean replaced = count > 0 && count <= data.rows.size() && items.get(count - 1) != data.rows.get(count - 1);
            int appended = data.rows.size() - count;
            if (!replaced && appended == 0 && !latest) return;
            Conversation.Row prevLast = replaced ? items.get(count - 1) : null;
            Conversation.Row nextLast = replaced ? data.rows.get(count - 1) : null;
            if (replaced) items.set(count - 1, nextLast);
            if (appended > 0) items.addAll(data.rows.subList(count, data.rows.size()));
            if (replaced) {
                int prevType = viewTypeOf(prevLast);
                int nextType = viewTypeOf(nextLast);
                if (prevType == TYPE_ASSISTANT && nextType == TYPE_ASSISTANT
                        && prevLast.pictures.equals(nextLast.pictures)
                        && prevLast.attachments.equals(nextLast.attachments)) {
                    notifyItemChanged(count - 1, STREAM_PAYLOAD);
                } else if (prevType == TYPE_COMMANDS && nextType == TYPE_COMMANDS) {
                    notifyItemChanged(count - 1, COMMANDS_PAYLOAD);
                } else {
                    notifyItemChanged(count - 1);
                }
            }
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
                if (x == y) return true;
                if (viewTypeOf(x) != viewTypeOf(y)) return false;
                String kx = x.stableKey(), ky = y.stableKey();
                if (!kx.isEmpty() && kx.equals(ky)) return true;
                return x.commands != null && y.commands != null && i == j;
            }
            @Override public boolean areContentsTheSame(int i, int j) {
                Conversation.Row x = old.get(i), y = next.get(j);
                if (x == y) return true;
                return x.user == y.user && x.error == y.error
                        && x.thinkingActive == y.thinkingActive
                        && x.text.equals(y.text) && x.thinking.equals(y.thinking)
                        && x.pictures.equals(y.pictures) && x.attachments.equals(y.attachments)
                        && java.util.Objects.equals(x.commands, y.commands);
            }
        }, false);
        items = next;
        diff.dispatchUpdatesTo(this);
    }

    private void scheduleBottom() {
        if (lastPosition() < 0) return;
        list.removeCallbacks(scrollLatest);
        list.post(scrollLatest);
    }

    private void bottom() {
        if (!following || lastPosition() < 0 || list.getScrollState() != RecyclerView.SCROLL_STATE_IDLE) return;
        list.scrollToPosition(lastPosition());
        if (!preDrawPending) {
            preDrawPending = true;
            OneShotPreDrawListener.add(list, this::alignBottom);
        }
    }

    private int lastPosition() {
        return items.size() - 1 + historyHeader.getItemCount() + pending.getItemCount() + queue.getItemCount();
    }

    private void alignBottom() {
        preDrawPending = false;
        if (!following || lastPosition() < 0 || list.getScrollState() != RecyclerView.SCROLL_STATE_IDLE) return;
        View last = layout.findViewByPosition(lastPosition());
        if (last != null) {
            int delta = last.getBottom() - list.getHeight() + list.getPaddingBottom();
            if (delta > 0) list.scrollBy(0, delta);
        }
        jump.setVisibility(View.GONE);
    }

    void dispose() {
        list.removeCallbacks(scrollLatest);
        list.setAdapter(null);
        markwonPool.evictAll();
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

    @Override public int getItemViewType(int position) { return viewTypeOf(items.get(position)); }
    @Override public int getItemCount() { return items.size(); }

    @Override public RecyclerView.ViewHolder onCreateViewHolder(ViewGroup parent, int type) {
        return switch (type) {
            case TYPE_USER -> new UserCell(u.col());
            case TYPE_COMMANDS -> new CommandCell(u.col());
            default -> new AssistantCell(u.col());
        };
    }

    @Override public void onBindViewHolder(RecyclerView.ViewHolder holder, int position) {
        Conversation.Row row = items.get(position);
        if (holder instanceof UserCell cell) cell.bind(row);
        else if (holder instanceof CommandCell cell) cell.bind(row);
        else if (holder instanceof AssistantCell cell) cell.bind(row, finalAnswer(position), false);
    }

    @Override public void onBindViewHolder(RecyclerView.ViewHolder holder, int position, List<Object> payloads) {
        if (payloads.isEmpty()) { onBindViewHolder(holder, position); return; }
        Conversation.Row row = items.get(position);
        if (holder instanceof AssistantCell cell) {
            boolean streamOnly = payloads.stream().allMatch(p -> p == STREAM_PAYLOAD || p == ACTIONS);
            if (streamOnly && payloads.contains(STREAM_PAYLOAD)) {
                cell.bind(row, finalAnswer(position), true);
                return;
            }
            if (payloads.stream().allMatch(p -> p == ACTIONS)) {
                cell.updateActions(row, finalAnswer(position));
                return;
            }
        } else if (holder instanceof CommandCell cell && payloads.stream().allMatch(p -> p == COMMANDS_PAYLOAD || p == ACTIONS)) {
            cell.bind(row);
            return;
        }
        onBindViewHolder(holder, position);
    }

    @Override public void onViewRecycled(RecyclerView.ViewHolder holder) {
        if (holder instanceof UserCell cell) cell.clear();
        else if (holder instanceof AssistantCell cell) cell.clear();
    }

    @SuppressLint("ClickableViewAccessibility")
    private void attachMessageMenu(View view, java.util.function.Supplier<Conversation.Row> rowSupplier) {
        final boolean[] opened = new boolean[]{false};
        view.setOnCreateContextMenuListener((menu, v, info) -> {
            Conversation.Row row = rowSupplier.get();
            if (row == null || row.text.isEmpty()) return;
            opened[0] = true;
            String value = row.text;
            menuItem(menu, "复制", () -> copy(value, v));
            menuItem(menu, "选择文字", () -> select(value));
            if (!row.user) menuItem(menu, "朗读或停止", () -> speak(value));
            menuItem(menu, "分享", () -> share(value));
        });
        view.setOnTouchListener((v, event) -> {
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN) opened[0] = false;
            if (event.getActionMasked() != MotionEvent.ACTION_UP || !opened[0]) return false;
            v.setPressed(false);
            return true;
        });
    }

    private void menuItem(Menu menu, String title, Runnable tap) {
        menu.add(title).setOnMenuItemClickListener(item -> { tap.run(); return true; });
    }

    /** Dedicated ViewHolder for user messages (bubble, file pills, thumbnails). */
    final class UserCell extends RecyclerView.ViewHolder {
        final LinearLayout body;
        final TextView text;
        Conversation.Row bound;

        UserCell(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            root.setGravity(Gravity.END);
            u.pad(root, 59, 9, 19, 9);
            body = u.add(root, u.col(), W, W);
            body.setBackground(u.shape(u.soft, 20, 0));
            u.pad(body, 15, 11);
            text = u.add(body, u.text("", 16, u.ink, false), W, W);
            text.setLinkTextColor(u.accent);
            text.setLineSpacing(u.dp(4), 1.07f);
            text.setDefaultFocusHighlightEnabled(false);
            attachMessageMenu(text, () -> bound);
        }

        void clear() {
            bound = null;
            if (body.getChildCount() > 1) body.removeViews(1, body.getChildCount() - 1);
        }

        void bind(Conversation.Row row) {
            clear();
            bound = row;
            text.setTextColor(row.error ? u.danger : u.ink);
            text.setVisibility(row.text.isEmpty() ? View.GONE : View.VISIBLE);
            if (!row.text.isEmpty()) text.setText(row.text);
            for (String name : row.attachments) {
                TextView file = u.add(body, u.label(name, 14, u.ink, true), W, 40);
                file.setBackground(u.shape(u.bg, 12, u.line));
                file.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                file.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("document", u.accent, 18), null, null, null);
                file.setCompoundDrawablePadding(u.dp(7));
                file.setTooltipText(name);
                u.pad(file, 10, 0);
                if (body.getChildCount() > 2 || !row.text.isEmpty()) u.margin(file, 0, 6, 0, 0);
            }
            for (Conversation.Picture picture : row.pictures) {
                screen.files.attach(body, picture, true, () -> { if (following) scheduleBottom(); });
            }
        }
    }

    /** Dedicated ViewHolder for tool/command groups, updated in-place by CommandPanel. */
    final class CommandCell extends RecyclerView.ViewHolder {
        final LinearLayout body;
        CommandCell(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            u.pad(root, 19, 6);
            body = u.add(root, u.col(), M, W);
        }
        void bind(Conversation.Row row) {
            if (row.commands != null) commands.bind(body, row.commands);
        }
    }

    /** Dedicated ViewHolder for assistant replies with collapsible thinking accordion, incremental Markdown, tables & code. */
    final class AssistantCell extends RecyclerView.ViewHolder {
        final LinearLayout thinkingBox, blocks, media, actions;
        final TextView thinkingHeader, thinkingBody, retryChip;
        private final List<MarkdownBlocks.Block> shown = new ArrayList<>();
        private final MarkdownBlocks.Incremental incremental = new MarkdownBlocks.Incremental();
        Conversation.Row bound;
        private boolean thinkingTicking;
        private final Runnable thinkingTicker = new Runnable() {
            @Override public void run() {
                if (!thinkingTicking || bound == null || !bound.thinkingActive) { thinkingTicking = false; return; }
                updateThinkingHeader(bound);
                thinkingHeader.postDelayed(this, 250);
            }
        };

        AssistantCell(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            u.pad(root, 19, 9);

            thinkingBox = u.add(root, u.col(), M, W);
            thinkingBox.setBackground(u.shape(u.soft, 14, 0));
            u.pad(thinkingBox, 12, 8);
            u.margin(thinkingBox, 0, 0, 0, 8);
            thinkingBox.setVisibility(View.GONE);
            thinkingHeader = u.add(thinkingBox, u.label("", 13, u.muted, true), M, 28);
            thinkingHeader.setCompoundDrawablePadding(u.dp(6));
            thinkingBody = u.add(thinkingBox, u.text("", 13, u.muted, false), M, W);
            thinkingBody.setLineSpacing(u.dp(3), 1.05f);
            u.margin(thinkingBody, 0, 4, 0, 2);
            thinkingBox.setOnClickListener(v -> toggleThinking());

            blocks = u.add(root, u.col(), M, W);
            media = u.add(root, u.col(), M, W);

            actions = u.add(root, u.row(), W, 40);
            u.margin(actions, -10, 2, 0, 0);
            actionBtn("copy", "复制", v -> { if (bound != null) copy(bound.text, v); });
            actionBtn("speak", "朗读或停止", v -> { if (bound != null) speak(bound.text); });
            actionBtn("share", "分享", v -> { if (bound != null) share(bound.text); });
            retryChip = u.add(actions, u.label("重试", 13, u.accent, true), W, 32);
            retryChip.setBackground(u.ripple(u.tint, 14, 0));
            u.pad(retryChip, 12, 0);
            u.margin(retryChip, 8, 0, 0, 0);
            retryChip.setOnClickListener(v -> screen.retryLast());
            retryChip.setVisibility(View.GONE);

            root.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
                @Override public void onViewAttachedToWindow(View v) {
                    if (bound != null && bound.thinkingActive) startThinkingTicker();
                }
                @Override public void onViewDetachedFromWindow(View v) {
                    stopThinkingTicker();
                }
            });
        }

        private void actionBtn(String icon, String hint, View.OnClickListener tap) {
            ImageView view = u.add(actions, u.action(icon, hint, () -> {}), 40, 40);
            view.setImageDrawable(u.glyph(icon, u.muted, 18));
            view.setOnClickListener(tap);
        }

        private String thinkingKey(Conversation.Row row) {
            String k = row.stableKey();
            return k.isEmpty() ? "pos:" + getBindingAdapterPosition() : k;
        }

        private void toggleThinking() {
            if (bound == null || !bound.hasThinking()) return;
            String key = thinkingKey(bound);
            boolean currentlyOpen = isThinkingExpanded(bound, key);
            thinkingExpanded.put(key, !currentlyOpen);
            if (!currentlyOpen) following = false;
            bindThinking(bound);
        }

        private boolean isThinkingExpanded(Conversation.Row row, String key) {
            Boolean explicit = thinkingExpanded.get(key);
            if (explicit != null) return explicit;
            // Auto-show compact live preview while thinking; auto-collapse once answer starts.
            return row.thinkingActive;
        }

        private void startThinkingTicker() {
            if (thinkingTicking) return;
            thinkingTicking = true;
            thinkingHeader.removeCallbacks(thinkingTicker);
            thinkingHeader.postDelayed(thinkingTicker, 250);
        }

        private void stopThinkingTicker() {
            thinkingTicking = false;
            thinkingHeader.removeCallbacks(thinkingTicker);
        }

        private void updateThinkingHeader(Conversation.Row row) {
            boolean open = isThinkingExpanded(row, thinkingKey(row));
            long ms = row.thinkingActive && row.thinkingStartMs > 0
                    ? Math.max(row.thinkingMs, System.currentTimeMillis() - row.thinkingStartMs) : row.thinkingMs;
            String secs = ms >= 100 ? String.format(Locale.ROOT, "%.1fs", ms / 1000.0) : "";
            String label = row.thinkingActive
                    ? (secs.isEmpty() ? "思考中…" : "思考中 · " + secs)
                    : (secs.isEmpty() ? "已思考" : "已思考 " + secs);
            thinkingHeader.setText(label);
            thinkingHeader.setTextColor(row.thinkingActive ? u.accent : u.muted);
            thinkingHeader.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null,
                    u.glyph(open ? "down" : "right", row.thinkingActive ? u.accent : u.muted, 14), null);
        }

        private void bindThinking(Conversation.Row row) {
            if (!row.hasThinking()) {
                stopThinkingTicker();
                thinkingBox.setVisibility(View.GONE);
                return;
            }
            thinkingBox.setVisibility(View.VISIBLE);
            String key = thinkingKey(row);
            boolean explicit = thinkingExpanded.containsKey(key);
            boolean open = isThinkingExpanded(row, key);
            updateThinkingHeader(row);
            if (row.thinkingActive) startThinkingTicker();
            else stopThinkingTicker();
            if (!open || row.thinking.isEmpty()) {
                thinkingBody.setVisibility(View.GONE);
                return;
            }
            thinkingBody.setVisibility(View.VISIBLE);
            if (row.thinkingActive && !explicit) {
                // Show compact rolling tail snippet (last 3 lines) while actively reasoning.
                thinkingBody.setMaxLines(3);
                thinkingBody.setEllipsize(TextUtils.TruncateAt.START);
                thinkingBody.setTextIsSelectable(false);
                String t = row.thinking;
                thinkingBody.setText(t.length() > 360 ? "…" + t.substring(t.length() - 360) : t);
            } else {
                thinkingBody.setMaxLines(Integer.MAX_VALUE);
                thinkingBody.setEllipsize(null);
                thinkingBody.setTextIsSelectable(true);
                thinkingBody.setText(row.thinking);
            }
        }

        void updateActions(Conversation.Row row, boolean isFinal) {
            boolean showErrorRetry = row.error && !running;
            actions.setVisibility((isFinal || showErrorRetry) ? View.VISIBLE : View.GONE);
            retryChip.setVisibility(showErrorRetry ? View.VISIBLE : View.GONE);
        }

        void clear() {
            stopThinkingTicker();
            bound = null;
            incremental.reset();
            trim(0);
            media.removeAllViews();
        }

        private void clearBlockView(View child) {
            if (child instanceof TextView tv) MarkwonPool.clearView(tv);
            else if (child instanceof HorizontalScrollView hsv && hsv.getChildCount() > 0 && hsv.getChildAt(0) instanceof TextView tv)
                MarkwonPool.clearView(tv);
        }

        void bind(Conversation.Row row, boolean isFinal, boolean streamInPlace) {
            bound = row;
            bindThinking(row);
            blocks.setVisibility(row.text.isEmpty() ? View.GONE : View.VISIBLE);
            if (!row.text.isEmpty()) showBlocks(row, streamInPlace);
            else trim(0);
            if (!streamInPlace) {
                media.removeAllViews();
                media.setVisibility(row.pictures.isEmpty() ? View.GONE : View.VISIBLE);
                for (Conversation.Picture picture : row.pictures) {
                    screen.files.attach(media, picture, false, () -> { if (following) scheduleBottom(); });
                }
            }
            updateActions(row, isFinal);
        }

        private TextView prose() {
            TextView view = u.text("", 16, u.ink, false);
            view.setLinkTextColor(u.accent);
            view.setLineSpacing(u.dp(4), 1.07f);
            view.setDefaultFocusHighlightEnabled(false);
            attachMessageMenu(view, () -> bound);
            return view;
        }

        /** Horizontally scrollable table container so wide GFM tables never crush into 1-char columns. */
        private View tableBlock() {
            HorizontalScrollView scroll = new HorizontalScrollView(u.a);
            scroll.setHorizontalScrollBarEnabled(true);
            TextView tv = prose();
            tv.setTag("table");
            scroll.addView(tv, new FrameLayout.LayoutParams(W, W));
            return scroll;
        }

        private View codeBlock(String language) {
            LinearLayout box = u.col();
            box.setBackground(u.shape(u.soft, 14, 0));
            LinearLayout header = u.add(box, u.row(), M, 38);
            u.pad(header, 14, 0, 4, 0);
            TextView langLabel = u.add(header, u.label(language.isEmpty() ? "代码" : language, 12, u.muted, false), 0, W, 1);
            langLabel.setTag("lang");
            TextView copyBtn = u.add(header, u.label("", 12, u.muted, true), W, 34);
            copyBtn.setBackground(u.ripple(0, 12, 0));
            copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("copy", u.muted, 15), null, null, null);
            copyBtn.setCompoundDrawablePadding(u.dp(4));
            copyBtn.setContentDescription("复制代码");
            u.pad(copyBtn, 10, 0);
            HorizontalScrollView scroll = u.add(box, new HorizontalScrollView(u.a), M, W);
            scroll.setHorizontalScrollBarEnabled(false);
            TextView code = u.text("", 13, u.ink, false);
            code.setTag("code");
            code.setTypeface(Typeface.MONOSPACE);
            u.pad(code, 14, 0, 14, 14);
            attachMessageMenu(code, () -> bound);
            scroll.addView(code, new FrameLayout.LayoutParams(W, W));
            // Bounds-safe copy: reads directly from the code TextView instead of capturing a list index.
            Runnable resetCopy = () -> {
                copyBtn.setText("");
                copyBtn.setTextColor(u.muted);
                copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("copy", u.muted, 15), null, null, null);
            };
            copyBtn.setOnClickListener(v -> {
                copy(code.getText().toString(), copyBtn);
                copyBtn.removeCallbacks(resetCopy);
                copyBtn.setText("已复制");
                copyBtn.setTextColor(u.accent);
                copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("check", u.accent, 15), null, null, null);
                copyBtn.postDelayed(resetCopy, 1500);
            });
            return box;
        }

        private int blockKind(MarkdownBlocks.Block b) {
            return b.code() ? 2 : b.table() ? 1 : 0;
        }

        /** Finished blocks keep their views while only the active tail block updates during streaming. */
        private void showBlocks(Conversation.Row row, boolean streamInPlace) {
            if (!streamInPlace) incremental.reset();
            List<MarkdownBlocks.Block> next = row.text.length() > MAX_RICH
                    ? List.of(new MarkdownBlocks.Block(false, "", row.text))
                    : incremental.update(row.text);
            for (int i = 0; i < next.size(); i++) {
                MarkdownBlocks.Block block = next.get(i);
                MarkdownBlocks.Block old = i < shown.size() ? shown.get(i) : null;
                if (block.equals(old)) continue;
                if (old != null && (blockKind(old) != blockKind(block) || !old.language().equals(block.language()))) {
                    trim(i);
                    old = null;
                }
                View view = old != null ? blocks.getChildAt(i)
                        : block.code() ? codeBlock(block.language())
                        : block.table() ? tableBlock() : prose();
                if (old == null) {
                    u.add(blocks, view, M, W);
                    if (i > 0) u.margin(view, 0, 10, 0, 0);
                    shown.add(block);
                } else {
                    shown.set(i, block);
                }
                if (block.code()) {
                    TextView codeView = view.findViewWithTag("code");
                    if (!TextUtils.equals(codeView.getText(), block.text())) codeView.setText(block.text());
                } else if (block.table()) {
                    TextView tv = (TextView) ((HorizontalScrollView) view).getChildAt(0);
                    tv.setTextColor(row.error ? u.danger : u.ink);
                    markwonPool.render(tv, renderer(), u.dark, block.text(), true, () -> { if (following) scheduleBottom(); });
                } else {
                    TextView tv = (TextView) view;
                    tv.setTextColor(row.error ? u.danger : u.ink);
                    if (block.text().length() > MAX_RICH) tv.setText(block.text());
                    else markwonPool.render(tv, renderer(), u.dark, block.text(), false, () -> { if (following) scheduleBottom(); });
                }
            }
            trim(next.size());
        }

        private void trim(int count) {
            while (shown.size() > count) {
                shown.remove(shown.size() - 1);
                View removed = blocks.getChildAt(shown.size());
                clearBlockView(removed);
                blocks.removeViewAt(shown.size());
            }
        }
    }
}
