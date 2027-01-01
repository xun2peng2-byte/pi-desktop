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
import android.util.TypedValue;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.MotionEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.ViewParent;
import android.view.animation.DecelerateInterpolator;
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
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Objects;
import java.util.function.Consumer;

import io.noties.markwon.AbstractMarkwonPlugin;
import io.noties.markwon.Markwon;
import io.noties.markwon.MarkwonConfiguration;
import io.noties.markwon.core.MarkwonTheme;
import io.noties.markwon.ext.tables.TableAwareMovementMethod;
import io.noties.markwon.ext.tables.TablePlugin;
import io.noties.markwon.ext.tables.TableTheme;
import io.noties.markwon.movement.MovementMethodPlugin;

import static cn.pidesktop.remote.Ui.*;

/**
 * 120fps ChatGPT-grade transcript renderer with editorial typography, custom MarkwonTheme,
 * syntax-highlighted code cards, bordered scrollable tables, throttled zero-flicker streaming,
 * DiffUtil optimistic outbox, reusable Swarm/Plan accordions, and animated floating scroll FAB.
 */
final class Transcript extends RecyclerView.Adapter<RecyclerView.ViewHolder> {
    private static final int TYPE_USER = 0, TYPE_ASSISTANT = 1, TYPE_COMMANDS = 2;
    private static final Object ACTIONS = new Object();
    private static final Object STREAM_PAYLOAD = new Object();
    private static final Object COMMANDS_PAYLOAD = new Object();
    private static final Object SPEAKER_PAYLOAD = new Object();
    private static final int MAX_RICH = 80000;

    final FrameLayout panel;
    private final RecyclerView list;
    private final FrameLayout jumpWrap;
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
    private final Runnable scrollLatest = this::bottom;

    private List<Conversation.Row> items = new ArrayList<>();
    private int historyVersion = -1;
    private int lastFinalPos = -1;
    private boolean running;
    private boolean following = true;
    private boolean preDrawPending;
    private int alignRetries;
    private boolean jumpVisible;
    private boolean scrolledPastTop;
    private String speakingKey = "";
    private Consumer<Boolean> onScrolledTopChange;

    Transcript(Chat page, Ui ui, View older, LinkedHashMap<String, JSONObject> sharedCommandDetails) {
        screen = page;
        commands = new CommandPanel(page, ui, () -> following = false, sharedCommandDetails);
        u = ui;
        panel = new FrameLayout(u.a);
        speaker = new Speaker(u.a, () -> u.toast("系统没有可用的朗读服务"));
        speaker.setListener((active, key) -> {
            String nextKey = active ? key : "";
            if (nextKey.equals(speakingKey)) return;
            String prevKey = speakingKey;
            speakingKey = nextKey;
            notifySpeakerKey(prevKey);
            notifySpeakerKey(nextKey);
        });

        list = new RecyclerView(ui.a);
        layout = new LinearLayoutManager(ui.a);
        list.setLayoutManager(layout);
        list.setItemAnimator(null);
        list.setClipToPadding(false);
        u.pad(list, 0, 8, 0, 14);
        historyHeader = new HistoryHeader(older);
        list.setAdapter(new ConcatAdapter(historyHeader, this, pending, queue));
        panel.addView(list, new FrameLayout.LayoutParams(M, M));

        // 36dp visual circular FAB inside 44dp touch target, centered 12dp above composer.
        jumpWrap = new FrameLayout(u.a);
        jumpWrap.setContentDescription("回到最新消息");
        jumpWrap.setTooltipText("回到最新消息");
        jumpWrap.setOnClickListener(v -> {
            u.hapticTap(v);
            list.stopScroll();
            following = true;
            setJumpVisible(false);
            scheduleBottom();
        });
        ImageView jumpCircle = u.icon("arrow_down", u.ink, 18);
        jumpCircle.setBackground(u.rippleCircle(u.fabBg, u.elevatedBorder));
        jumpCircle.setElevation(u.dp(u.dark ? 2 : 3));
        jumpCircle.setClickable(false);
        jumpCircle.setFocusable(false);
        jumpWrap.addView(jumpCircle, new FrameLayout.LayoutParams(u.dp(36), u.dp(36), Gravity.CENTER));
        jumpWrap.setVisibility(View.GONE);
        jumpWrap.setAlpha(0f);
        jumpWrap.setScaleX(0.85f);
        jumpWrap.setScaleY(0.85f);
        FrameLayout.LayoutParams fabLp = new FrameLayout.LayoutParams(u.dp(44), u.dp(44),
                Gravity.CENTER_HORIZONTAL | Gravity.BOTTOM);
        fabLp.bottomMargin = u.dp(12);
        panel.addView(jumpWrap, fabLp);

        list.addOnScrollListener(new RecyclerView.OnScrollListener() {
            @Override public void onScrollStateChanged(RecyclerView view, int state) {
                if (state == RecyclerView.SCROLL_STATE_DRAGGING) following = false;
                if (state == RecyclerView.SCROLL_STATE_IDLE) {
                    boolean below = view.canScrollVertically(1);
                    following = !below;
                    setJumpVisible(!following && below);
                }
            }
            @Override public void onScrolled(RecyclerView view, int dx, int dy) {
                boolean below = view.canScrollVertically(1);
                if (dy < 0 && view.getScrollState() != RecyclerView.SCROLL_STATE_IDLE) following = false;
                if (!below && view.getScrollState() == RecyclerView.SCROLL_STATE_IDLE) following = true;
                setJumpVisible(!following && below);
                boolean above = view.canScrollVertically(-1);
                if (above != scrolledPastTop) {
                    scrolledPastTop = above;
                    if (onScrolledTopChange != null) onScrolledTopChange.accept(above);
                }
            }
        });
        list.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> {
            int w = r - l;
            if (w != or - ol && w > 0) {
                int extraH = Math.max(0, (w - u.dp(792)) / 2);
                if (list.getPaddingLeft() != extraH) {
                    list.setPadding(extraH, list.getPaddingTop(), extraH, list.getPaddingBottom());
                }
            }
            if (following && list.getScrollState() == RecyclerView.SCROLL_STATE_IDLE
                    && (b - t != ob - ot || list.canScrollVertically(1))) {
                scheduleBottom();
            }
        });
    }

    boolean canScrollUp() { return list.canScrollVertically(-1); }

    void setOnScrolledTopChange(Consumer<Boolean> listener) {
        onScrolledTopChange = listener;
        if (listener != null) listener.accept(list.canScrollVertically(-1));
    }

    private void setJumpVisible(boolean show) {
        if (jumpVisible == show) return;
        jumpVisible = show;
        jumpWrap.animate().cancel();
        if (show) {
            jumpWrap.setVisibility(View.VISIBLE);
            jumpWrap.animate()
                    .alpha(1f)
                    .scaleX(1f)
                    .scaleY(1f)
                    .setDuration(140)
                    .setInterpolator(new DecelerateInterpolator())
                    .withEndAction(null)
                    .start();
        } else {
            jumpWrap.animate()
                    .alpha(0f)
                    .scaleX(0.85f)
                    .scaleY(0.85f)
                    .setDuration(140)
                    .setInterpolator(new DecelerateInterpolator())
                    .withEndAction(() -> {
                        if (!jumpVisible) jumpWrap.setVisibility(View.GONE);
                    })
                    .start();
        }
    }

    private void notifySpeakerKey(String key) {
        if (key == null || key.isEmpty()) return;
        for (int i = 0; i < items.size(); i++) {
            if (key.equals(rowSpeakKey(items.get(i)))) {
                notifyItemChanged(i, SPEAKER_PAYLOAD);
                break;
            }
        }
    }

    private static String rowSpeakKey(Conversation.Row row) {
        if (row == null) return "";
        String stable = row.stableKey();
        return !stable.isEmpty() ? stable : "r:" + System.identityHashCode(row);
    }

    LinkedHashMap<String, JSONObject> commandDetailsCache() { return commands.detailsCache(); }

    void headerHeight(int height) {
        int extraH = list.getPaddingLeft();
        list.setPadding(extraH, u.dp(height + 4), extraH, u.dp(14));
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

    /**
     * Minimalist pulsing emerald waiting dot (with halo + shimmering phase text),
     * compact collapsible live Plan checklist pill, and reusable Swarm Live Activity card.
     */
    private final class Pending extends RecyclerView.Adapter<Pending.Holder> {
        private static final int MAX_VISIBLE_SWARM_STEPS = 6;
        private static final int MAX_VISIBLE_PLAN_STEPS = 8;
        private boolean visible;
        private boolean waitingActive;
        private boolean swarmActive;
        private boolean swarmExpanded;
        private boolean planExpanded;
        private String phaseText = "";
        private List<Conversation.SwarmStep> steps = List.of();
        private List<Conversation.PlanStep> planItems = List.of();

        void show(boolean enabled, boolean swarmModeActive, String label,
                  List<Conversation.SwarmStep> swarmSteps, List<Conversation.PlanStep> plan) {
            String nextLabel = label == null ? "" : label;
            List<Conversation.SwarmStep> nextSteps = swarmSteps == null || swarmSteps.isEmpty()
                    ? List.of() : new ArrayList<>(swarmSteps);
            List<Conversation.PlanStep> nextPlan = plan == null || plan.isEmpty()
                    ? List.of() : new ArrayList<>(plan);
            boolean showAny = enabled || !nextPlan.isEmpty();
            if (!enabled || !swarmModeActive) swarmExpanded = false;
            if (nextPlan.isEmpty()) planExpanded = false;
            boolean wasVisible = visible;
            boolean changed = wasVisible != showAny || waitingActive != enabled
                    || swarmActive != (enabled && swarmModeActive)
                    || !nextLabel.equals(phaseText) || !steps.equals(nextSteps) || !planItems.equals(nextPlan);
            visible = showAny;
            waitingActive = enabled;
            swarmActive = enabled && swarmModeActive;
            phaseText = enabled ? nextLabel : "";
            steps = enabled ? nextSteps : List.of();
            planItems = nextPlan;
            if (!changed) return;
            if (wasVisible == showAny) {
                if (showAny) notifyItemChanged(0, Boolean.TRUE);
            } else if (showAny) {
                notifyItemInserted(0);
            } else {
                notifyItemRemoved(0);
            }
            if (visible && following) scheduleBottom();
        }

        @Override public int getItemCount() { return visible ? 1 : 0; }

        @Override public Holder onCreateViewHolder(ViewGroup parent, int type) {
            LinearLayout root = u.col();
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));

            // 1. Live Plan checklist pill (collapsible, shown when planSteps exist)
            LinearLayout planCard = u.add(root, u.col(), M, W);
            planCard.setBackground(u.shape(u.pillBg, 16, u.hairline));
            u.margin(planCard, 16, 4, 16, 6);
            u.pad(planCard, 12, 8);
            LinearLayout planHeader = u.add(planCard, u.row(), M, W);
            planHeader.setMinimumHeight(u.dp(28));
            planHeader.setBackground(u.ripple(0, 10, 0));
            u.add(planHeader, u.icon("plan", u.accent, 15), 16, 16);
            u.gap(planHeader, 8);
            TextView planTitle = u.add(planHeader, u.label("任务计划", 13, u.ink, true), 0, W, 1);
            TextView planBadge = u.add(planHeader, u.label("", 11.5f, u.accentChipText, true), W, W);
            planBadge.setBackground(u.shape(u.accentTint, 10, 0));
            u.pad(planBadge, 8, 3);
            u.gap(planHeader, 6);
            ImageView planChevron = u.add(planHeader, u.icon("down", u.textSecondary, 14), 16, 16);
            View planDivider = u.add(planCard, new View(u.a), M, 1);
            planDivider.setBackgroundColor(u.divider);
            u.margin(planDivider, 0, 8, 0, 4);
            LinearLayout planList = u.add(planCard, u.col(), M, W);

            // 2. Simple pulsing emerald dot + halo + shimmering phase label
            LinearLayout simpleRow = u.add(root, u.row(), M, 38);
            u.pad(simpleRow, 16, 0);
            FrameLayout dotWrap = u.add(simpleRow, new FrameLayout(u.a), 18, 18);
            View halo = new View(u.a);
            halo.setBackground(u.circle((u.ok & 0x00FFFFFF) | 0x47000000, 0));
            dotWrap.addView(halo, new FrameLayout.LayoutParams(u.dp(16), u.dp(16), Gravity.CENTER));
            View dot = new View(u.a);
            dot.setBackground(u.circle(u.ok, 0));
            dotWrap.addView(dot, new FrameLayout.LayoutParams(u.dp(8), u.dp(8), Gravity.CENTER));
            u.gap(simpleRow, 8);
            TextView simpleLabel = u.add(simpleRow, u.label("思考中…", 13, u.textSecondary, false), 0, W, 1);

            // 3. Swarm collapsible card with pre-allocated reusable step rows (no removeAllViews)
            LinearLayout swarmCard = u.add(root, u.col(), M, W);
            swarmCard.setBackground(u.shape(u.pillBg, 16, u.hairline));
            u.margin(swarmCard, 16, 6, 16, 6);
            u.pad(swarmCard, 14, 10);
            LinearLayout swarmHeader = u.add(swarmCard, u.row(), M, W);
            swarmHeader.setMinimumHeight(u.dp(28));
            swarmHeader.setBackground(u.ripple(0, 10, 0));
            ImageView swarmIcon = u.add(swarmHeader, u.icon("swarm", u.accent, 16), 18, 18);
            u.gap(swarmHeader, 8);
            TextView swarmLabel = u.add(swarmHeader, u.label("蜂群协作中", 13.5f, u.ink, true), 0, W, 1);
            LinearLayout stepBadge = u.add(swarmHeader, u.row(), W, W);
            stepBadge.setBackground(u.shape(u.accentTint, 12, u.accentBorder));
            u.pad(stepBadge, 9, 4);
            u.margin(stepBadge, 8, 0, 0, 0);
            TextView stepPillText = u.add(stepBadge, u.label("", 11.5f, u.accentChipText, true), W, W);
            u.gap(stepBadge, 3);
            ImageView stepChevron = u.add(stepBadge, u.icon("down", u.accentChipText, 12), 13, 13);
            View swarmDivider = u.add(swarmCard, new View(u.a), M, 1);
            swarmDivider.setBackgroundColor(u.divider);
            u.margin(swarmDivider, 0, 8, 0, 6);
            LinearLayout swarmTimeline = u.add(swarmCard, u.col(), M, W);

            return new Holder(root, planCard, planHeader, planTitle, planBadge, planChevron, planDivider, planList,
                    simpleRow, dot, halo, simpleLabel,
                    swarmCard, swarmHeader, swarmIcon, swarmLabel, stepBadge, stepPillText, stepChevron,
                    swarmDivider, swarmTimeline);
        }

        @Override public void onBindViewHolder(Holder holder, int index) { holder.bind(); }
        @Override public void onBindViewHolder(Holder holder, int index, List<Object> payloads) { holder.bind(); }

        final class StepRowViews {
            final LinearLayout row;
            final View runningDot;
            final ImageView stateIcon;
            final TextView label;

            StepRowViews(LinearLayout parent) {
                row = u.add(parent, u.row(), M, W);
                u.pad(row, 0, 3);
                FrameLayout slot = u.add(row, new FrameLayout(u.a), 14, 14);
                runningDot = new View(u.a);
                runningDot.setBackground(u.circle(u.ok, 0));
                slot.addView(runningDot, new FrameLayout.LayoutParams(u.dp(7), u.dp(7), Gravity.CENTER));
                stateIcon = new ImageView(u.a);
                stateIcon.setScaleType(ImageView.ScaleType.CENTER);
                slot.addView(stateIcon, new FrameLayout.LayoutParams(M, M, Gravity.CENTER));
                u.gap(row, 8);
                label = u.add(row, u.label("", 12.5f, u.textSecondary, false), 0, W, 1);
                row.setVisibility(View.GONE);
            }

            void bindSwarmStep(Conversation.SwarmStep step) {
                row.setVisibility(View.VISIBLE);
                if (step.running()) {
                    runningDot.setVisibility(View.VISIBLE);
                    stateIcon.setVisibility(View.GONE);
                } else if (step.failed()) {
                    runningDot.setVisibility(View.GONE);
                    stateIcon.setVisibility(View.VISIBLE);
                    stateIcon.setImageDrawable(u.glyph("close", u.danger, 11));
                } else {
                    runningDot.setVisibility(View.GONE);
                    stateIcon.setVisibility(View.VISIBLE);
                    stateIcon.setImageDrawable(u.glyph("check", u.ok, 12));
                }
                int color = step.failed() ? u.danger : step.running() ? u.ink : u.textSecondary;
                label.setText(step.label());
                label.setTextColor(color);
                label.setTypeface(step.running() ? Typeface.create("sans-serif-medium", Typeface.NORMAL) : Typeface.DEFAULT);
            }

            void bindPlanStep(Conversation.PlanStep item) {
                row.setVisibility(View.VISIBLE);
                if (item.inProgress()) {
                    runningDot.setVisibility(View.VISIBLE);
                    runningDot.setBackground(u.circle(u.ok, 0));
                    stateIcon.setVisibility(View.GONE);
                } else if (item.completed()) {
                    runningDot.setVisibility(View.GONE);
                    stateIcon.setVisibility(View.VISIBLE);
                    stateIcon.setImageDrawable(u.glyph("check", u.ok, 12));
                } else {
                    runningDot.setVisibility(View.VISIBLE);
                    runningDot.setBackground(u.circle(0, u.muted));
                    stateIcon.setVisibility(View.GONE);
                }
                label.setText(item.content());
                label.setTextColor(item.inProgress() ? u.ink : u.textSecondary);
                label.setTypeface(item.inProgress() ? Typeface.create("sans-serif-medium", Typeface.NORMAL) : Typeface.DEFAULT);
            }
        }

        final class Holder extends RecyclerView.ViewHolder {
            final LinearLayout planCard, planHeader, planList;
            final TextView planTitle, planBadge;
            final ImageView planChevron;
            final View planDivider;
            final StepRowViews[] planRows = new StepRowViews[MAX_VISIBLE_PLAN_STEPS];

            final LinearLayout simpleRow, swarmCard, swarmHeader, stepBadge, swarmTimeline;
            final View swarmDivider;
            final TextView simpleLabel, swarmLabel, stepPillText;
            final ImageView stepChevron;
            final StepRowViews[] swarmRows = new StepRowViews[MAX_VISIBLE_SWARM_STEPS];

            final ObjectAnimator dotPulse, haloPulse, labelShimmer, swarmPulse;
            private boolean attached;

            Holder(LinearLayout root,
                   LinearLayout planCard, LinearLayout planHeader, TextView planTitle, TextView planBadge,
                   ImageView planChevron, View planDivider, LinearLayout planList,
                   LinearLayout simpleRow, View dot, View halo, TextView simpleLabel,
                   LinearLayout swarmCard, LinearLayout swarmHeader, ImageView swarmIcon, TextView swarmLabel,
                   LinearLayout stepBadge, TextView stepPillText, ImageView stepChevron,
                   View swarmDivider, LinearLayout swarmTimeline) {
                super(root);
                this.planCard = planCard;
                this.planHeader = planHeader;
                this.planTitle = planTitle;
                this.planBadge = planBadge;
                this.planChevron = planChevron;
                this.planDivider = planDivider;
                this.planList = planList;
                for (int i = 0; i < MAX_VISIBLE_PLAN_STEPS; i++) planRows[i] = new StepRowViews(planList);

                this.simpleRow = simpleRow;
                this.simpleLabel = simpleLabel;
                this.swarmCard = swarmCard;
                this.swarmHeader = swarmHeader;
                this.swarmLabel = swarmLabel;
                this.stepBadge = stepBadge;
                this.stepPillText = stepPillText;
                this.stepChevron = stepChevron;
                this.swarmDivider = swarmDivider;
                this.swarmTimeline = swarmTimeline;
                for (int i = 0; i < MAX_VISIBLE_SWARM_STEPS; i++) swarmRows[i] = new StepRowViews(swarmTimeline);

                dotPulse = ObjectAnimator.ofPropertyValuesHolder(dot,
                        PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, 0.72f),
                        PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, 0.72f),
                        PropertyValuesHolder.ofFloat(View.ALPHA, 1f, 0.65f));
                dotPulse.setDuration(720);
                dotPulse.setRepeatCount(ValueAnimator.INFINITE);
                dotPulse.setRepeatMode(ValueAnimator.REVERSE);

                haloPulse = ObjectAnimator.ofPropertyValuesHolder(halo,
                        PropertyValuesHolder.ofFloat(View.SCALE_X, 0.65f, 1.25f),
                        PropertyValuesHolder.ofFloat(View.SCALE_Y, 0.65f, 1.25f),
                        PropertyValuesHolder.ofFloat(View.ALPHA, 0.85f, 0.1f));
                haloPulse.setDuration(900);
                haloPulse.setRepeatCount(ValueAnimator.INFINITE);
                haloPulse.setRepeatMode(ValueAnimator.REVERSE);

                labelShimmer = ObjectAnimator.ofFloat(simpleLabel, View.ALPHA, 1f, 0.48f);
                labelShimmer.setDuration(950);
                labelShimmer.setRepeatCount(ValueAnimator.INFINITE);
                labelShimmer.setRepeatMode(ValueAnimator.REVERSE);

                swarmPulse = ObjectAnimator.ofFloat(swarmIcon, View.ALPHA, 1f, 0.42f);
                swarmPulse.setDuration(750);
                swarmPulse.setRepeatCount(ValueAnimator.INFINITE);
                swarmPulse.setRepeatMode(ValueAnimator.REVERSE);

                planHeader.setOnClickListener(v -> {
                    if (planItems.isEmpty()) return;
                    u.hapticTap(v);
                    planExpanded = !planExpanded;
                    planChevron.animate().rotation(planExpanded ? 180f : 0f).setDuration(180).start();
                    bindPlan(false);
                    if (planExpanded && following) scheduleBottom();
                });

                swarmHeader.setOnClickListener(v -> {
                    if (steps.isEmpty()) return;
                    u.hapticTap(v);
                    swarmExpanded = !swarmExpanded;
                    stepChevron.animate().rotation(swarmExpanded ? 180f : 0f).setDuration(180).start();
                    bindSwarm(false);
                    if (swarmExpanded && following) scheduleBottom();
                });

                root.addOnAttachStateChangeListener(new View.OnAttachStateChangeListener() {
                    @Override public void onViewAttachedToWindow(View v) {
                        attached = true;
                        syncAnimation();
                    }
                    @Override public void onViewDetachedFromWindow(View v) {
                        attached = false;
                        stopAnimations();
                    }
                });
            }

            private void stopAnimations() {
                dotPulse.cancel();
                haloPulse.cancel();
                labelShimmer.cancel();
                swarmPulse.cancel();
            }

            private void syncAnimation() {
                if (!attached) return;
                boolean waitingVisible = simpleRow.getVisibility() == View.VISIBLE;
                if (swarmActive) {
                    dotPulse.cancel();
                    haloPulse.cancel();
                    labelShimmer.cancel();
                    if (!swarmPulse.isStarted()) swarmPulse.start();
                } else if (waitingVisible) {
                    swarmPulse.cancel();
                    if (!dotPulse.isStarted()) dotPulse.start();
                    if (!haloPulse.isStarted()) haloPulse.start();
                    if (!labelShimmer.isStarted()) labelShimmer.start();
                } else {
                    stopAnimations();
                }
            }

            void bind() {
                bindPlan(true);
                boolean showWaiting = waitingActive && !swarmActive;
                simpleRow.setVisibility(showWaiting ? View.VISIBLE : View.GONE);
                swarmCard.setVisibility(swarmActive ? View.VISIBLE : View.GONE);
                if (swarmActive) {
                    bindSwarm(true);
                } else if (showWaiting) {
                    String text = !phaseText.isEmpty() ? phaseText : "思考中…";
                    simpleLabel.setText(text);
                    itemView.setContentDescription(text);
                }
                syncAnimation();
            }

            private void bindPlan(boolean snapChevron) {
                boolean hasPlan = !planItems.isEmpty();
                planCard.setVisibility(hasPlan ? View.VISIBLE : View.GONE);
                if (!hasPlan) return;
                int done = 0;
                String activeTitle = "";
                for (Conversation.PlanStep p : planItems) {
                    if (p.completed()) done++;
                    else if (p.inProgress() && activeTitle.isEmpty()) activeTitle = p.content();
                }
                planTitle.setText(!activeTitle.isEmpty() ? activeTitle
                        : (done == planItems.size() ? "任务计划已完成" : "任务计划"));
                planBadge.setText(String.format(Locale.ROOT, "%d/%d", done, planItems.size()));
                if (snapChevron) {
                    planChevron.animate().cancel();
                    planChevron.setRotation(planExpanded ? 180f : 0f);
                }
                planDivider.setVisibility(planExpanded ? View.VISIBLE : View.GONE);
                planList.setVisibility(planExpanded ? View.VISIBLE : View.GONE);
                if (planExpanded) {
                    int count = Math.min(planItems.size(), MAX_VISIBLE_PLAN_STEPS);
                    for (int i = 0; i < MAX_VISIBLE_PLAN_STEPS; i++) {
                        if (i < count) planRows[i].bindPlanStep(planItems.get(i));
                        else planRows[i].row.setVisibility(View.GONE);
                    }
                }
            }

            private void bindSwarm(boolean snapChevron) {
                String title = !phaseText.isEmpty() ? phaseText : "蜂群协作中";
                swarmLabel.setText(title);
                boolean hasSteps = !steps.isEmpty();
                swarmHeader.setClickable(hasSteps);
                stepBadge.setVisibility(hasSteps ? View.VISIBLE : View.GONE);
                if (hasSteps) {
                    stepPillText.setText(String.format(Locale.ROOT, "%d 步", steps.size()));
                    if (snapChevron) {
                        stepChevron.animate().cancel();
                        stepChevron.setRotation(swarmExpanded ? 180f : 0f);
                    }
                }
                boolean showList = swarmExpanded && hasSteps;
                swarmDivider.setVisibility(showList ? View.VISIBLE : View.GONE);
                swarmTimeline.setVisibility(showList ? View.VISIBLE : View.GONE);
                if (showList) {
                    int start = Math.max(0, steps.size() - MAX_VISIBLE_SWARM_STEPS);
                    int count = steps.size() - start;
                    for (int i = 0; i < MAX_VISIBLE_SWARM_STEPS; i++) {
                        if (i < count) swarmRows[i].bindSwarmStep(steps.get(start + i));
                        else swarmRows[i].row.setVisibility(View.GONE);
                    }
                }
                itemView.setContentDescription(hasSteps ? title + "，" + steps.size() + " 步" : title);
            }
        }
    }

    /** Optimistic outbox & mid-turn steers rendered seamlessly via DiffUtil with subtle status pill. */
    private final class Queue extends RecyclerView.Adapter<Queue.ItemHolder> {
        private List<MessageQueue.Item> waiting = List.of();

        void show(List<MessageQueue.Item> next) {
            List<MessageQueue.Item> copy = next == null || next.isEmpty() ? List.of() : new ArrayList<>(next);
            if (waiting.equals(copy)) return;
            List<MessageQueue.Item> old = waiting;
            DiffUtil.DiffResult diff = DiffUtil.calculateDiff(new DiffUtil.Callback() {
                @Override public int getOldListSize() { return old.size(); }
                @Override public int getNewListSize() { return copy.size(); }
                @Override public boolean areItemsTheSame(int i, int j) {
                    MessageQueue.Item a = old.get(i), b = copy.get(j);
                    if (a == b || a.row() == b.row()) return true;
                    String ka = a.row().clientMsgId, kb = b.row().clientMsgId;
                    return !ka.isEmpty() && ka.equals(kb);
                }
                @Override public boolean areContentsTheSame(int i, int j) {
                    MessageQueue.Item a = old.get(i), b = copy.get(j);
                    return a.state() == b.state()
                            && Objects.equals(a.displayLabel(screen.isAcp()), b.displayLabel(screen.isAcp()))
                            && a.row().text.equals(b.row().text)
                            && a.row().pictures.equals(b.row().pictures)
                            && a.row().attachments.equals(b.row().attachments);
                }
            }, false);
            waiting = copy;
            diff.dispatchUpdatesTo(this);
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
                u.pad(bubble.itemView, 16, 8, 16, 6);
                root.addView(bubble.itemView, new LinearLayout.LayoutParams(M, W));
                footer = u.add(root, u.row(), W, W);
                u.pad(footer, 16, 0, 16, 8);
                state = u.add(footer, u.label("", 11.5f, u.muted, true), W, W);
                state.setBackground(u.shape(u.pillBg, 10, 0));
                u.pad(state, 8, 3);
                retryBtn = actionChip(footer, "重试", u.accent);
                editBtn = actionChip(footer, "编辑", u.textSecondary);
                removeBtn = actionChip(footer, "移除", u.textSecondary);
            }

            private TextView actionChip(LinearLayout parent, String text, int color) {
                u.gap(parent, 8);
                TextView btn = u.add(parent, u.label(text, 12, color, true), W, 30);
                btn.setBackground(u.ripple(0, 10, 0));
                u.pad(btn, 6, 0);
                return btn;
            }

            void bind(MessageQueue.Item item) {
                bubble.bind(item.row());
                state.setText(item.displayLabel(screen.isAcp()));
                int fg = item.state() == MessageQueue.State.FAILED ? u.danger
                        : item.state() == MessageQueue.State.MISSED ? u.warn : u.muted;
                int bg = item.state() == MessageQueue.State.FAILED ? u.errorSurface
                        : item.state() == MessageQueue.State.MISSED ? u.warningSurface : u.pillBg;
                state.setTextColor(fg);
                state.setBackground(u.shape(bg, 10, 0));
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
        boolean activeStreamingText = last != null && !last.user && last.commands == null && !last.text.isEmpty();
        boolean swarmActive = (data.swarmMode && screen.isAcp() && running) || !data.swarmSteps.isEmpty();
        boolean waitingForReply = (running || data.queue.hasActive())
                && (last == null || last.user || !data.phaseLabel.isEmpty()
                || "thinking".equals(data.turnPhase) || !data.swarmSteps.isEmpty()
                || (last.commands != null && last.commands.steps().stream().noneMatch(Conversation.Step::running))
                || (!activeStreamingText && last.commands == null));
        List<Conversation.ActiveTool> activeTools = data.activeTools();
        String toolStatus = !activeTools.isEmpty() ? activeTools.get(activeTools.size() - 1).label() : "";
        String pendingLabel = !data.phaseLabel.isEmpty() ? data.phaseLabel
                : !toolStatus.isEmpty() ? toolStatus
                : (!running && data.queue.hasActive()) ? "正在连接模型…" : "思考中…";
        pending.show(waitingForReply, swarmActive, pendingLabel, data.swarmSteps, data.planSteps());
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

    private boolean isLatestAssistantTurn(int position) {
        return position >= 0 && position == lastFinalPos && !running;
    }

    private void copy(String value, View anchor) {
        u.a.getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("PI Remote", value));
        if (anchor != null) {
            anchor.performHapticFeedback(Build.VERSION.SDK_INT >= 30
                    ? HapticFeedbackConstants.CONFIRM : HapticFeedbackConstants.VIRTUAL_KEY);
        }
        if (Build.VERSION.SDK_INT < 33) u.toast("已复制");
    }

    private void copyPlainText(String markdownText, View anchor) {
        markwonPool.extractPlainTextAsync(renderer(), markdownText, plain -> copy(plain, anchor));
    }

    private void share(String value) {
        u.a.startActivity(Intent.createChooser(new Intent(Intent.ACTION_SEND).setType("text/plain")
                .putExtra(Intent.EXTRA_TEXT, value), null));
    }

    /** Offloads Markwon plain-text extraction off UI thread before starting TTS. */
    private void speak(Conversation.Row row) {
        if (row == null || row.text.isEmpty()) return;
        String key = rowSpeakKey(row);
        if (speaker.isSpeaking(key)) {
            speaker.stop();
            return;
        }
        markwonPool.extractPlainTextAsync(renderer(), row.text, plain -> {
            if (!plain.isEmpty()) speaker.toggle(key, plain);
        });
    }

    private void select(String value) {
        Ui.Sheet sheet = u.new Sheet("选择文字");
        TextView content = sheet.detail(value);
        content.setTextColor(u.ink);
        content.setTextSize(15);
        content.setTextIsSelectable(true);
        sheet.show();
    }

    private void openUserSheet(Conversation.Row row, View anchor) {
        if (row == null || row.text.isEmpty()) return;
        u.haptic(anchor, HapticFeedbackConstants.LONG_PRESS);
        Ui.Sheet sheet = u.new Sheet("消息操作");
        sheet.item("copy", "复制", "复制此消息内容", false, () -> copy(row.text, anchor));
        sheet.item("edit", "重新填入输入框", "放回底部输入框继续修改", false, () -> screen.reuseInComposer(row.text));
        if (screen.data.forkSupported && !screen.data.running) {
            sheet.item("refresh", "编辑并重发", "修改后从此处分支重新生成", false, () -> screen.editUserMessage(row));
        }
        sheet.item("document", "选择文字", "自由划选部分文字", false, () -> select(row.text));
        sheet.item("share", "分享", "分享到其他应用", false, () -> share(row.text));
        sheet.show();
    }

    private void openAssistantMoreSheet(Conversation.Row row, View anchor) {
        if (row == null || row.text.isEmpty()) return;
        Ui.Sheet sheet = u.new Sheet("更多操作");
        sheet.item("edit", "选择文字", "自由划选并复制部分内容", false, () -> select(row.text));
        sheet.item("copy", "复制 Markdown 原文", "保留原始格式与代码块", false, () -> copy(row.text, anchor));
        sheet.item("document", "复制纯文本", "去除 Markdown 标记", false, () -> copyPlainText(row.text, anchor));
        sheet.item("share", "分享", "发送给其他应用", false, () -> share(row.text));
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
                        && x.text.equals(y.text)
                        && x.pictures.equals(y.pictures) && x.attachments.equals(y.attachments)
                        && Objects.equals(x.commands, y.commands);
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
        int target = lastPosition();
        if (!following || target < 0 || list.getScrollState() != RecyclerView.SCROLL_STATE_IDLE) return;
        alignRetries = 0;
        View last = layout.findViewByPosition(target);
        if (last != null && list.getHeight() > 0) {
            int delta = last.getBottom() - (list.getHeight() - list.getPaddingBottom());
            if (delta > 0) list.scrollBy(0, delta);
        } else {
            list.scrollToPosition(target);
        }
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
        int target = lastPosition();
        if (!following || target < 0 || list.getScrollState() != RecyclerView.SCROLL_STATE_IDLE) return;
        if (list.getHeight() <= 0) {
            if (alignRetries < 4) {
                alignRetries++;
                preDrawPending = true;
                OneShotPreDrawListener.add(list, this::alignBottom);
            }
            return;
        }
        View last = layout.findViewByPosition(target);
        if (last == null) {
            list.scrollToPosition(target);
            if (alignRetries < 4) {
                alignRetries++;
                preDrawPending = true;
                OneShotPreDrawListener.add(list, this::alignBottom);
            }
            return;
        }
        int delta = last.getBottom() - (list.getHeight() - list.getPaddingBottom());
        if (delta > 0) {
            list.scrollBy(0, delta);
        }
        if (list.canScrollVertically(1) && alignRetries < 4) {
            alignRetries++;
            preDrawPending = true;
            OneShotPreDrawListener.add(list, this::alignBottom);
            return;
        }
        alignRetries = 0;
        setJumpVisible(false);
    }

    void dispose() {
        list.removeCallbacks(scrollLatest);
        list.setAdapter(null);
        markwonPool.evictAll();
        speaker.close();
    }

    private int spPx(float sp) {
        return Math.round(TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_SP, sp,
                u.a.getResources().getDisplayMetrics()));
    }

    private void applyEditorialLineHeight(TextView tv, float lineHeightSp) {
        if (Build.VERSION.SDK_INT >= 28) {
            tv.setLineHeight(spPx(lineHeightSp));
        } else {
            tv.setLineSpacing(u.dp(4), 1.12f);
        }
    }

    private Markwon renderer() {
        if (markdown == null) {
            final int inlineCodeSize = spPx(13.5f);
            final int quoteColor = u.dark ? 0xFF4A4A4A : 0xFFD0D0D0;
            markdown = Markwon.builder(u.a)
                    .usePlugin(new AbstractMarkwonPlugin() {
                        @Override public void configureConfiguration(MarkwonConfiguration.Builder builder) {
                            builder.linkResolver((view, link) -> screen.link(link));
                        }
                        @Override public void configureTheme(MarkwonTheme.Builder builder) {
                            builder.headingBreakHeight(0)
                                    .headingTextSizeMultipliers(new float[]{1.24f, 1.07f, 1.02f, 1.0f, 0.92f, 0.85f})
                                    .headingTypeface(Typeface.create("sans-serif-medium", Typeface.BOLD))
                                    .codeBackgroundColor(u.codeHeaderBg)
                                    .codeTextColor(u.ink)
                                    .codeTypeface(Typeface.MONOSPACE)
                                    .codeTextSize(inlineCodeSize)
                                    .blockQuoteWidth(u.dp(3))
                                    .blockQuoteColor(quoteColor)
                                    .blockMargin(u.dp(12))
                                    .bulletWidth(u.dp(5))
                                    .listItemColor(u.textSecondary)
                                    .thematicBreakColor(u.divider)
                                    .thematicBreakHeight(u.dp(1))
                                    .linkColor(u.accent);
                        }
                    })
                    .usePlugin(TablePlugin.create(TableTheme.buildWithDefaults(u.a)
                            .tableBorderColor(u.hairline)
                            .tableBorderWidth(u.dp(1))
                            .tableCellPadding(u.dp(10))
                            .tableHeaderRowBackgroundColor(u.tableHeaderBg)
                            .tableOddRowBackgroundColor(0)
                            .tableEvenRowBackgroundColor(0)
                            .build()))
                    .usePlugin(MovementMethodPlugin.create(TableAwareMovementMethod.create()))
                    .build();
        }
        return markdown;
    }

    /** Prevents parent DrawerLayout from hijacking horizontal scroll gestures inside code cards & tables. */
    @SuppressLint("ClickableViewAccessibility")
    private static void guardHorizontalScroll(HorizontalScrollView scroll) {
        scroll.setOnTouchListener((v, event) -> {
            if (event.getActionMasked() == MotionEvent.ACTION_DOWN || event.getActionMasked() == MotionEvent.ACTION_MOVE) {
                if (scroll.canScrollHorizontally(-1) || scroll.canScrollHorizontally(1)) {
                    ViewParent parent = scroll.getParent();
                    if (parent != null) parent.requestDisallowInterceptTouchEvent(true);
                }
            }
            return false;
        });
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
        else if (holder instanceof AssistantCell cell) cell.bind(row, finalAnswer(position), isLatestAssistantTurn(position), false);
    }

    @Override public void onBindViewHolder(RecyclerView.ViewHolder holder, int position, List<Object> payloads) {
        if (payloads.isEmpty()) { onBindViewHolder(holder, position); return; }
        Conversation.Row row = items.get(position);
        if (holder instanceof AssistantCell cell) {
            boolean streamOnly = payloads.stream().allMatch(p -> p == STREAM_PAYLOAD || p == ACTIONS || p == SPEAKER_PAYLOAD);
            if (streamOnly && payloads.contains(STREAM_PAYLOAD)) {
                cell.bind(row, finalAnswer(position), isLatestAssistantTurn(position), true);
                return;
            }
            if (payloads.stream().allMatch(p -> p == SPEAKER_PAYLOAD)) {
                cell.syncSpeakIcon(row);
                return;
            }
            if (payloads.stream().allMatch(p -> p == ACTIONS || p == SPEAKER_PAYLOAD)) {
                cell.updateActions(row, finalAnswer(position), isLatestAssistantTurn(position), true);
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

    /** Dedicated ViewHolder for right-aligned ChatGPT-style user pill bubbles (photo strip above, maxWidth 80%). */
    final class UserCell extends RecyclerView.ViewHolder {
        final HorizontalScrollView photoScroll;
        final LinearLayout photoStrip;
        final LinearLayout body;
        final TextView text;
        final LinearLayout files;
        Conversation.Row bound;

        UserCell(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            root.setGravity(Gravity.END);
            u.pad(root, 16, 8, 16, 16);

            photoScroll = u.add(root, new HorizontalScrollView(u.a), W, W);
            photoScroll.setHorizontalScrollBarEnabled(false);
            photoScroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
            guardHorizontalScroll(photoScroll);
            photoStrip = u.row();
            photoScroll.addView(photoStrip, new FrameLayout.LayoutParams(W, W));
            u.margin(photoScroll, 0, 0, 0, 6);
            photoScroll.setVisibility(View.GONE);

            body = u.add(root, u.col(), W, W);
            body.setBackground(u.shape(u.userBubble, 20, 0));
            u.pad(body, 16, 11);

            int maxBubbleW = Math.min((int) (u.a.getResources().getDisplayMetrics().widthPixels * 0.80f), u.dp(560));
            text = u.add(body, u.text("", 15.5f, u.ink, false), W, W);
            text.setMaxWidth(maxBubbleW - u.dp(32));
            text.setLinkTextColor(u.accent);
            applyEditorialLineHeight(text, 24f);
            text.setDefaultFocusHighlightEnabled(false);

            files = u.add(body, u.col(), W, W);
            files.setVisibility(View.GONE);

            View.OnLongClickListener longPress = v -> {
                if (bound == null || bound.text.isEmpty()) return false;
                openUserSheet(bound, v);
                return true;
            };
            body.setOnLongClickListener(longPress);
            text.setOnLongClickListener(longPress);
        }

        void clear() {
            bound = null;
            photoStrip.removeAllViews();
            photoScroll.setVisibility(View.GONE);
            files.removeAllViews();
            files.setVisibility(View.GONE);
        }

        void bind(Conversation.Row row) {
            clear();
            bound = row;
            if (!row.pictures.isEmpty()) {
                photoScroll.setVisibility(View.VISIBLE);
                for (Conversation.Picture picture : row.pictures) {
                    screen.files.attachUserThumb(photoStrip, picture, () -> { if (following) scheduleBottom(); });
                }
            }
            boolean hasText = !row.text.isEmpty();
            boolean hasFiles = !row.attachments.isEmpty();
            body.setVisibility(hasText || hasFiles ? View.VISIBLE : View.GONE);
            text.setTextColor(row.error ? u.danger : u.ink);
            text.setVisibility(hasText ? View.VISIBLE : View.GONE);
            if (hasText) text.setText(row.text);
            if (hasFiles) {
                files.setVisibility(View.VISIBLE);
                for (int i = 0; i < row.attachments.size(); i++) {
                    String name = row.attachments.get(i);
                    TextView file = u.add(files, u.label(name, 13, u.ink, true), W, 34);
                    file.setBackground(u.shape(u.bg, 10, u.hairline));
                    file.setEllipsize(TextUtils.TruncateAt.MIDDLE);
                    file.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("document", u.textSecondary, 15), null, null, null);
                    file.setCompoundDrawablePadding(u.dp(6));
                    file.setTooltipText(name);
                    u.pad(file, 10, 0);
                    if (i > 0 || hasText) u.margin(file, 0, 6, 0, 0);
                }
            }
        }
    }

    /** Dedicated ViewHolder for collapsible tool activity pills, updated in-place by CommandPanel. */
    final class CommandCell extends RecyclerView.ViewHolder {
        final LinearLayout body;
        CommandCell(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            u.pad(root, 16, 4, 16, 8);
            body = u.add(root, u.col(), M, W);
        }
        void bind(Conversation.Row row) {
            if (row.commands != null) commands.bind(body, row.commands);
        }
    }

    private static final class CodeCardHolder {
        final TextView langLabel;
        final TextView codeView;
        String rawCode = "";
        CodeCardHolder(TextView langLabel, TextView codeView) {
            this.langLabel = langLabel;
            this.codeView = codeView;
        }
    }

    /** Dedicated ViewHolder for edge-to-edge editorial assistant replies with incremental Markdown, tables & code cards. */
    final class AssistantCell extends RecyclerView.ViewHolder {
        final LinearLayout blocks, media, actions;
        final ImageView copyBtn, regenBtn, speakBtn, moreBtn;
        final TextView retryChip;
        private final List<MarkdownBlocks.Block> shown = new ArrayList<>();
        private final MarkdownBlocks.Incremental incremental = new MarkdownBlocks.Incremental();
        private final Runnable resetCopyIcon;
        private boolean actionsShown;
        Conversation.Row bound;

        AssistantCell(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            u.pad(root, 16, 4, 16, 4);

            blocks = u.add(root, u.col(), M, W);
            media = u.add(root, u.col(), M, W);

            actions = u.add(root, u.row(), W, 44);
            u.margin(actions, -11, 6, 0, 14);
            copyBtn = actionBtn("copy", "复制");
            regenBtn = actionBtn("refresh", "重新生成");
            speakBtn = actionBtn("speak", "朗读或停止");
            moreBtn = actionBtn("more", "更多操作");

            resetCopyIcon = () -> copyBtn.setImageDrawable(u.glyph("copy", u.textSecondary, 18));
            copyBtn.setOnClickListener(v -> {
                if (bound == null) return;
                copy(bound.text, copyBtn);
                copyBtn.removeCallbacks(resetCopyIcon);
                copyBtn.setImageDrawable(u.glyph("check", u.ok, 18));
                copyBtn.postDelayed(resetCopyIcon, 1500);
            });
            regenBtn.setOnClickListener(v -> {
                u.hapticTap(v);
                screen.regenerateLast();
            });
            speakBtn.setOnClickListener(v -> {
                u.hapticTap(v);
                if (bound != null) speak(bound);
            });
            moreBtn.setOnClickListener(v -> {
                u.hapticTap(v);
                if (bound != null) openAssistantMoreSheet(bound, v);
            });

            retryChip = u.add(actions, u.label("重试", 13, u.accentChipText, true), W, 32);
            retryChip.setBackground(u.ripple(u.accentTint, 16, u.accentBorder));
            u.pad(retryChip, 12, 0);
            u.margin(retryChip, 6, 0, 0, 0);
            retryChip.setOnClickListener(v -> {
                u.hapticTap(v);
                screen.retryLast();
            });
            retryChip.setVisibility(View.GONE);
            actions.setVisibility(View.GONE);
        }

        private ImageView actionBtn(String icon, String hint) {
            ImageView view = u.add(actions, u.icon(icon, u.textSecondary, 18), 40, 44);
            view.setContentDescription(hint);
            view.setTooltipText(hint);
            view.setBackground(u.rippleCircle(0, 0));
            u.pad(view, 2, 4);
            return view;
        }

        void syncSpeakIcon(Conversation.Row row) {
            boolean active = row != null && speaker.isSpeaking(rowSpeakKey(row));
            speakBtn.setImageDrawable(u.glyph("speak", active ? u.accent : u.textSecondary, 18));
            speakBtn.setBackground(u.rippleCircle(active ? u.accentTint : 0, 0));
        }

        void updateActions(Conversation.Row row, boolean isFinal, boolean isLatest, boolean animateFadeIn) {
            boolean showErrorRetry = row.error && !running;
            boolean shouldShow = isFinal || showErrorRetry;
            regenBtn.setVisibility((isLatest || showErrorRetry) && !running ? View.VISIBLE : View.GONE);
            retryChip.setVisibility(showErrorRetry ? View.VISIBLE : View.GONE);
            syncSpeakIcon(row);
            if (shouldShow && !actionsShown) {
                actionsShown = true;
                actions.animate().cancel();
                actions.setVisibility(View.VISIBLE);
                if (animateFadeIn) {
                    actions.setAlpha(0f);
                    actions.animate().alpha(1f).setDuration(150).start();
                } else {
                    actions.setAlpha(1f);
                }
            } else if (!shouldShow) {
                actionsShown = false;
                actions.animate().cancel();
                actions.setVisibility(View.GONE);
            }
        }

        void clear() {
            bound = null;
            actionsShown = false;
            copyBtn.removeCallbacks(resetCopyIcon);
            copyBtn.setImageDrawable(u.glyph("copy", u.textSecondary, 18));
            incremental.reset();
            trim(0);
            media.removeAllViews();
        }

        private void clearBlockView(View child) {
            if (child instanceof TextView tv) {
                MarkwonPool.clearView(tv);
            } else if (child instanceof FrameLayout fl && fl.getChildCount() > 0
                    && fl.getChildAt(0) instanceof HorizontalScrollView hsv
                    && hsv.getChildCount() > 0 && hsv.getChildAt(0) instanceof TextView tv) {
                MarkwonPool.clearView(tv);
            } else if (child.getTag() instanceof CodeCardHolder holder) {
                MarkwonPool.clearCodeView(holder.codeView);
            }
        }

        void bind(Conversation.Row row, boolean isFinal, boolean isLatest, boolean streamInPlace) {
            bound = row;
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
            updateActions(row, isFinal, isLatest, streamInPlace);
        }

        private TextView prose() {
            TextView view = u.text("", 15.5f, u.ink, false);
            view.setLinkTextColor(u.accent);
            applyEditorialLineHeight(view, 24f);
            view.setDefaultFocusHighlightEnabled(false);
            view.setOnLongClickListener(v -> {
                if (bound == null || bound.text.isEmpty()) return false;
                u.haptic(v, HapticFeedbackConstants.LONG_PRESS);
                openAssistantMoreSheet(bound, v);
                return true;
            });
            return view;
        }

        /** 12dp hairline-bordered horizontally scrollable container for GFM tables. */
        private View tableBlock() {
            FrameLayout card = new FrameLayout(u.a);
            card.setBackground(u.shape(u.bg, 12, u.hairline));
            card.setClipToOutline(true);
            HorizontalScrollView scroll = new HorizontalScrollView(u.a);
            scroll.setHorizontalScrollBarEnabled(true);
            scroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
            scroll.setFillViewport(true);
            guardHorizontalScroll(scroll);
            TextView tv = prose();
            tv.setTextSize(13.5f);
            applyEditorialLineHeight(tv, 19f);
            scroll.addView(tv, new FrameLayout.LayoutParams(M, W));
            card.addView(scroll, new FrameLayout.LayoutParams(M, W));
            return card;
        }

        /** ChatGPT-grade 12dp code card with 36dp header, always-visible Copy morph button, and syntax body. */
        private View codeBlock(String language) {
            LinearLayout box = u.col();
            box.setBackground(u.shape(u.codeBg, 12, u.hairline));
            box.setClipToOutline(true);

            LinearLayout header = u.add(box, u.row(), M, 36);
            header.setBackgroundColor(u.codeHeaderBg);
            u.pad(header, 14, 0, 6, 0);
            TextView langLabel = u.add(header, u.label(language.isEmpty() ? "code" : language, 12.5f, u.textSecondary, false), 0, W, 1);
            langLabel.setTypeface(Typeface.MONOSPACE);

            TextView copyBtn = u.add(header, u.label("复制", 12.5f, u.textSecondary, true), W, 32);
            copyBtn.setBackground(u.ripple(0, 8, 0));
            copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("copy", u.textSecondary, 14), null, null, null);
            copyBtn.setCompoundDrawablePadding(u.dp(5));
            copyBtn.setContentDescription("复制代码");
            u.pad(copyBtn, 8, 0);

            View sep = u.add(box, new View(u.a), M, 1);
            sep.setBackgroundColor(u.hairline);

            HorizontalScrollView scroll = u.add(box, new HorizontalScrollView(u.a), M, W);
            scroll.setHorizontalScrollBarEnabled(false);
            scroll.setOverScrollMode(View.OVER_SCROLL_NEVER);
            guardHorizontalScroll(scroll);

            TextView code = u.text("", 13f, u.ink, false);
            code.setTypeface(Typeface.MONOSPACE);
            applyEditorialLineHeight(code, 19f);
            u.pad(code, 14, 12, 14, 12);
            code.setOnLongClickListener(v -> {
                if (bound == null || bound.text.isEmpty()) return false;
                u.haptic(v, HapticFeedbackConstants.LONG_PRESS);
                openAssistantMoreSheet(bound, v);
                return true;
            });
            scroll.addView(code, new FrameLayout.LayoutParams(W, W));

            CodeCardHolder holder = new CodeCardHolder(langLabel, code);
            box.setTag(holder);

            Runnable resetCopy = () -> {
                copyBtn.setText("复制");
                copyBtn.setTextColor(u.textSecondary);
                copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("copy", u.textSecondary, 14), null, null, null);
            };
            copyBtn.setOnClickListener(v -> {
                copy(holder.rawCode, copyBtn);
                copyBtn.removeCallbacks(resetCopy);
                copyBtn.setText("已复制");
                copyBtn.setTextColor(u.ok);
                copyBtn.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("check", u.ok, 14), null, null, null);
                copyBtn.postDelayed(resetCopy, 1600);
            });
            return box;
        }

        private int blockKind(MarkdownBlocks.Block b) {
            return b.code() ? 2 : b.table() ? 1 : 0;
        }

        /** Finished blocks keep their views while only the active tail block throttles during streaming. */
        private void showBlocks(Conversation.Row row, boolean streamInPlace) {
            if (!streamInPlace) incremental.reset();
            List<MarkdownBlocks.Block> next = row.text.length() > MAX_RICH
                    ? List.of(new MarkdownBlocks.Block(false, "", row.text))
                    : incremental.update(row.text);
            int lastIdx = next.size() - 1;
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
                    if (i > 0) u.margin(view, 0, block.code() || block.table() ? 10 : 12, 0, 0);
                    else if (block.code() || block.table()) u.margin(view, 0, 4, 0, 0);
                    shown.add(block);
                } else {
                    shown.set(i, block);
                }
                boolean isLiveTail = streamInPlace && i == lastIdx;
                if (block.code()) {
                    CodeCardHolder holder = (CodeCardHolder) view.getTag();
                    holder.rawCode = block.text();
                    holder.langLabel.setText(block.language().isEmpty() ? "code" : block.language());
                    markwonPool.renderCode(holder.codeView, u.dark, block.language(), block.text(),
                            u.synKeyword, u.synString, u.synMethod, u.synType, u.synComment,
                            () -> { if (following) scheduleBottom(); });
                } else if (block.table()) {
                    FrameLayout card = (FrameLayout) view;
                    HorizontalScrollView hsv = (HorizontalScrollView) card.getChildAt(0);
                    TextView tv = (TextView) hsv.getChildAt(0);
                    tv.setTextColor(row.error ? u.danger : u.ink);
                    markwonPool.render(tv, renderer(), u.dark, block.text(), true, isLiveTail,
                            () -> { if (following) scheduleBottom(); });
                } else {
                    TextView tv = (TextView) view;
                    tv.setTextColor(row.error ? u.danger : u.ink);
                    if (block.text().length() > MAX_RICH) tv.setText(block.text());
                    else markwonPool.render(tv, renderer(), u.dark, block.text(), false, isLiveTail,
                            () -> { if (following) scheduleBottom(); });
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
