package cn.pidesktop.remote;

import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.graphics.Color;
import android.graphics.Typeface;
import android.text.Editable;
import android.text.SpannableStringBuilder;
import android.text.Spanned;
import android.text.TextWatcher;
import android.text.style.ForegroundColorSpan;
import android.view.Gravity;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.recyclerview.widget.DiffUtil;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.ListAdapter;
import androidx.recyclerview.widget.RecyclerView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.time.Instant;
import java.time.LocalDate;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Date;
import java.util.HashMap;
import java.util.HashSet;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Objects;
import java.util.Set;

import static cn.pidesktop.remote.Ui.*;

/**
 * ChatGPT-grade slide-out navigation drawer:
 * - 40dp rounded search pill with clear button & debounced instant filter
 * - 44dp Host Connection Switcher card with live status dot
 * - 48dp New Chat row
 * - Grouped sessions (Attention, Pinned, Today, Yesterday, Workspace Folders) with pulsing running dot
 * - Long-press session action bottom sheet
 * - Pinned 56dp 3-item bottom footer (Usage | Update + dot badge | Settings)
 */
final class Inbox {
    private static final int SEARCH_DEBOUNCE_MS = 100;
    private static final String PREF_PINS = "inbox_local_pins";
    private static final SimpleDateFormat FMT_YEAR = new SimpleDateFormat("yy/MM/dd", Locale.CHINA);
    private static final SimpleDateFormat FMT_DAY = new SimpleDateFormat("M 月 d 日", Locale.CHINA);

    private static final int KIND_SECTION = 0, KIND_FOLDER = 1, KIND_SESSION = 2;

    private record DisplayRow(int kind, String title, String folderKey, boolean collapsed,
                              JSONObject session, boolean nested, boolean unread, boolean pinned) {}

    final LinearLayout layout;
    private final MainActivity a;
    private final Ui u;
    private final EditText query;
    private final ImageView clearQuery;
    private final TextView hostLabel, projectChip, empty;
    private final LinearLayout projectChipWrap;
    private final View hostDot, updateDot;
    private final RecyclerView list;
    private final Adapter adapter = new Adapter();
    private final Map<String, String> searchLabels = new HashMap<>();
    private final Set<String> collapsedFolders = new HashSet<>();
    private final Set<String> localPinned = new HashSet<>();
    private final Runnable debouncedRender = this::render;
    private JSONObject source;
    private String open = "";
    private int lastHostDotColor = Integer.MIN_VALUE;
    private boolean renderedOnce, renderPending;

    Inbox(MainActivity activity) {
        a = activity;
        u = a.ui;
        loadLocalPins();
        layout = u.col();
        layout.setBackgroundColor(u.drawerBg);

        // 1. Top 40dp Search Pill (22dp radius)
        LinearLayout searchWrap = u.add(layout, u.row(), M, 40);
        u.margin(searchWrap, 14, 12, 14, 10);
        searchWrap.setBackground(u.shape(u.surface, 22, 0));
        u.pad(searchWrap, 14, 0, 6, 0);
        u.add(searchWrap, u.icon("search", u.muted, 16), 18, 18);
        u.gap(searchWrap, 10);
        query = u.add(searchWrap, u.input("搜索会话"), 0, M, 1);
        query.setTextSize(14.5f);
        query.setSingleLine(true);
        query.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        query.setText(a.query);
        clearQuery = u.add(searchWrap, u.icon("close", u.textSecondary, 14), 32, 32);
        clearQuery.setBackground(u.rippleCircle(0, 0));
        clearQuery.setContentDescription("清空搜索");
        clearQuery.setVisibility(a.query.isEmpty() ? View.GONE : View.VISIBLE);
        clearQuery.setOnClickListener(v -> {
            u.hapticTap(v);
            query.setText("");
        });
        query.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int from, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                a.query = s.toString();
                clearQuery.setVisibility(a.query.isEmpty() ? View.GONE : View.VISIBLE);
                a.main.removeCallbacks(debouncedRender);
                if (a.query.isEmpty()) render();
                else a.main.postDelayed(debouncedRender, SEARCH_DEBOUNCE_MS);
            }
        });

        // 2. Compact 44dp Host Connection Switcher Card
        LinearLayout hostCard = u.add(layout, u.row(), M, 44);
        u.margin(hostCard, 14, 0, 14, 6);
        hostCard.setBackground(u.ripple(u.surfaceElevated, 14, u.hairline));
        u.pad(hostCard, 12, 0, 10, 0);
        hostCard.setContentDescription("切换电脑");
        hostCard.setOnClickListener(v -> {
            u.hapticTap(v);
            a.devices();
        });
        u.add(hostCard, u.icon("laptop", u.textSecondary, 16), 20, 20);
        u.gap(hostCard, 9);
        hostLabel = u.add(hostCard, u.label("", 13.5f, u.ink, true), 0, W, 1);
        u.gap(hostCard, 8);
        hostDot = u.add(hostCard, new View(a), 7, 7);
        u.gap(hostCard, 8);
        u.add(hostCard, u.icon("chevron_down", u.textSecondary, 14), 16, 16);

        // 3. Prominent 48dp New Chat Row
        LinearLayout newChatRow = u.add(layout, u.row(), M, 48);
        u.margin(newChatRow, 8, 2, 8, 2);
        newChatRow.setBackground(u.ripple(0, 12, 0));
        u.pad(newChatRow, 12, 0);
        newChatRow.setContentDescription("新建会话");
        newChatRow.setOnClickListener(v -> {
            u.hapticTap(v);
            a.newChatFromHere();
        });
        u.add(newChatRow, u.icon("new_chat", u.ink, 18), 22, 22);
        u.gap(newChatRow, 12);
        u.add(newChatRow, u.label("新建会话", 15, u.ink, true), 0, W, 1);

        // Subtle 1dp hairline divider
        View topDivider = u.add(layout, u.dividerView(), M, 1);
        u.margin(topDivider, 14, 2, 14, 4);

        // Optional active project filter indicator chip (only visible when a workspace filter is applied)
        projectChipWrap = u.add(layout, u.row(), M, W);
        u.pad(projectChipWrap, 14, 4, 14, 2);
        projectChipWrap.setVisibility(View.GONE);
        LinearLayout chip = u.add(projectChipWrap, u.row(), W, 32);
        chip.setBackground(u.ripple(u.accentTint, 16, u.accentBorder));
        u.pad(chip, 10, 0, 8, 0);
        u.add(chip, u.icon("folder", u.accentChipText, 14), 16, 16);
        u.gap(chip, 6);
        projectChip = u.add(chip, u.label("", 12.5f, u.accentChipText, true), W, W);
        projectChip.setMaxWidth(u.dp(190));
        u.gap(chip, 6);
        u.add(chip, u.icon("close", u.accentChipText, 12), 16, 16);
        chip.setOnClickListener(v -> {
            u.hapticTap(v);
            a.project = "";
            render();
        });

        // 4. Empty state & Grouped Sessions RecyclerView
        empty = u.add(layout, u.text("", 14.5f, u.muted, false), M, 0, 1);
        empty.setGravity(Gravity.CENTER);
        empty.setLineSpacing(u.dp(6), 1);
        u.pad(empty, 28, 0);
        empty.setOnClickListener(v -> { if (a.usable()) a.refresh(); else a.connect(); });

        list = u.add(layout, new RecyclerView(a), M, 0, 1);
        list.setLayoutManager(new LinearLayoutManager(a));
        list.setHasFixedSize(true);
        list.setItemAnimator(null);
        list.setClipToPadding(false);
        u.pad(list, 0, 4, 0, 12);
        list.setAdapter(adapter);
        query.setOnEditorActionListener((view, id, event) -> {
            if (id != EditorInfo.IME_ACTION_SEARCH) return false;
            a.main.removeCallbacks(debouncedRender);
            render();
            a.dismissKeyboard();
            list.scrollToPosition(0);
            return true;
        });

        // 5. Pinned 56dp 3-item Bottom Footer (Usage | Update | Settings)
        u.add(layout, u.dividerView(), M, 1);
        LinearLayout footer = u.add(layout, u.row(), M, 56);
        footer.setBackgroundColor(u.drawerBg);
        u.pad(footer, 6, 4);
        addFooterButton(footer, "usage", "用量", false, () -> {
            a.tools.usage();
        });
        updateDot = addFooterButton(footer, "update", "更新", true, () -> {
            a.updates.show();
        });
        addFooterButton(footer, "settings", "设置", false, () -> {
            a.devices();
        });
        refreshUpdateBadge();
    }

    private View addFooterButton(LinearLayout footer, String iconKey, String label, boolean withBadge, Runnable tap) {
        LinearLayout col = u.add(footer, u.col(), 0, M, 1);
        col.setGravity(Gravity.CENTER);
        col.setBackground(u.ripple(0, 12, 0));
        col.setContentDescription(label);
        col.setOnClickListener(v -> {
            u.hapticTap(v);
            tap.run();
        });
        FrameLayout iconBox = new FrameLayout(a);
        ImageView iv = u.icon(iconKey, u.textSecondary, 19);
        iconBox.addView(iv, new FrameLayout.LayoutParams(u.dp(22), u.dp(22), Gravity.CENTER));
        View dot = null;
        if (withBadge) {
            dot = new View(a);
            dot.setBackground(u.circle(u.ok, 0));
            dot.setVisibility(View.GONE);
            FrameLayout.LayoutParams dlp = new FrameLayout.LayoutParams(u.dp(6), u.dp(6), Gravity.TOP | Gravity.END);
            dlp.topMargin = u.dp(1);
            dlp.rightMargin = u.dp(1);
            iconBox.addView(dot, dlp);
        }
        col.addView(iconBox, new LinearLayout.LayoutParams(u.dp(28), u.dp(24)));
        u.gap(col, 2);
        TextView tv = u.add(col, u.label(label, 11.5f, u.textSecondary, false), W, W);
        tv.setGravity(Gravity.CENTER);
        return dot;
    }

    void refreshUpdateBadge() {
        if (updateDot != null) {
            updateDot.setVisibility(a.updates.hasUpdate() ? View.VISIBLE : View.GONE);
        }
    }

    boolean closeSearch() {
        if (query.length() == 0) return false;
        a.main.removeCallbacks(debouncedRender);
        query.setText("");
        return true;
    }

    private void loadLocalPins() {
        localPinned.clear();
        SharedPreferences prefs = a.getSharedPreferences(PREF_PINS, Context.MODE_PRIVATE);
        Set<String> saved = prefs.getStringSet("files", null);
        if (saved != null) localPinned.addAll(saved);
    }

    private void toggleLocalPin(String file) {
        if (file == null || file.isEmpty()) return;
        if (localPinned.contains(file)) localPinned.remove(file);
        else localPinned.add(file);
        a.getSharedPreferences(PREF_PINS, Context.MODE_PRIVATE)
                .edit().putStringSet("files", new HashSet<>(localPinned)).apply();
        render();
    }

    private boolean isPinned(JSONObject item) {
        return item.optBoolean("pinned") || localPinned.contains(item.optString("file"));
    }

    void flushPendingRender() {
        if (!renderPending) return;
        renderPending = false;
        renderNow();
    }

    void render() {
        // Defer off-screen drawer sorting/grouping/DiffUtil while the slide-out drawer is closed.
        if (renderedOnce && !a.pinnedSidebar() && !a.isSidebarOpen()) {
            renderPending = true;
            return;
        }
        renderPending = false;
        renderNow();
    }

    private void renderNow() {
        renderedOnce = true;
        a.main.removeCallbacks(debouncedRender);
        refreshUpdateBadge();

        // Update Host Switcher Card
        boolean usable = a.usable();
        String hostName = a.selected != null ? a.selected.name : "PI Desktop";
        String conn = usable ? "在线" : a.connectionLabel();
        SpannableStringBuilder sb = new SpannableStringBuilder(hostName);
        int sepStart = sb.length();
        sb.append(" · ").append(conn);
        sb.setSpan(new ForegroundColorSpan(u.muted), sepStart, sb.length(), Spanned.SPAN_EXCLUSIVE_EXCLUSIVE);
        hostLabel.setText(sb);

        int dotColor = usable ? u.ok : a.connecting() ? u.warn : u.muted;
        if (lastHostDotColor != dotColor) {
            lastHostDotColor = dotColor;
            hostDot.setBackground(u.circle(dotColor, 0));
        }

        // Update optional active project filter chip
        if (a.project.isEmpty()) {
            projectChipWrap.setVisibility(View.GONE);
        } else {
            projectChipWrap.setVisibility(View.VISIBLE);
            projectChip.setText(MainActivity.basename(a.project));
        }

        if (source != a.index) {
            searchLabels.clear();
            source = a.index;
        }

        ArrayList<JSONObject> entries = new ArrayList<>();
        String needle = a.query.toLowerCase(Locale.ROOT).trim();
        JSONArray all = Conversation.array(a.index, "sessions");
        for (int i = 0; i < all.length(); i++) {
            JSONObject item = all.optJSONObject(i);
            if (item == null || item.optString("file").isEmpty()) continue;
            // Hide archived sessions by default (matches ChatGPT / #8 spec)
            if (item.optBoolean("archived")) continue;
            if (!a.project.isEmpty() && !a.project.equals(item.optString("cwd"))) continue;
            if (!needle.isEmpty() && !searchLabels.computeIfAbsent(item.optString("file"), file ->
                    (item.optString("title") + " " + item.optString("cwd") + " "
                            + item.optString("preview") + " " + Conversation.kernel(item.optString("backend"))).toLowerCase(Locale.ROOT)).contains(needle)) {
                continue;
            }
            entries.add(item);
        }

        list.setVisibility(entries.isEmpty() ? View.GONE : View.VISIBLE);
        empty.setVisibility(entries.isEmpty() ? View.VISIBLE : View.GONE);
        empty.setText(!usable ? a.connectionLabel() + "\n轻触重试或在上方切换电脑"
                : a.index == null ? "正在同步会话…"
                : !needle.isEmpty() ? "没有匹配的会话" : "这里还没有会话");

        List<DisplayRow> rows = buildRows(entries, !needle.isEmpty());
        String prevOpen = open;
        String current = a.openFile();
        boolean moved = !prevOpen.equals(current);
        open = current;
        adapter.submitList(rows, () -> {
            if (!moved) return;
            List<DisplayRow> listRows = adapter.getCurrentList();
            for (int i = 0; i < listRows.size(); i++) {
                JSONObject s = listRows.get(i).session();
                if (s == null) continue;
                String f = s.optString("file");
                if (f.equals(prevOpen) || f.equals(current)) adapter.notifyItemChanged(i);
            }
        });
    }

    /**
     * Groups sessions cleanly in ChatGPT order:
     * 1. 待确认 (attention)
     * 2. 已置顶 (pinned)
     * 3. 今天 (today + currently running)
     * 4. 昨天 (yesterday)
     * 5. Workspace folders (older sessions grouped by project folder with folder icon)
     */
    private List<DisplayRow> buildRows(List<JSONObject> entries, boolean searching) {
        List<JSONObject> sorted = new ArrayList<>(entries);
        sorted.sort((x, y) -> {
            boolean xr = x.optBoolean("running"), yr = y.optBoolean("running");
            if (xr != yr) return xr ? -1 : 1;
            return Long.compare(y.optLong("updatedAt"), x.optLong("updatedAt"));
        });

        ZoneId zone = ZoneId.systemDefault();
        LocalDate today = Instant.ofEpochMilli(System.currentTimeMillis()).atZone(zone).toLocalDate();
        LocalDate yesterday = today.minusDays(1);

        List<JSONObject> attention = new ArrayList<>();
        List<JSONObject> pinnedList = new ArrayList<>();
        List<JSONObject> todayList = new ArrayList<>();
        List<JSONObject> yesterdayList = new ArrayList<>();
        LinkedHashMap<String, List<JSONObject>> folders = new LinkedHashMap<>();
        List<JSONObject> earlierNoFolder = new ArrayList<>();

        for (JSONObject item : sorted) {
            if (item.optBoolean("attention")) {
                attention.add(item);
            } else if (isPinned(item)) {
                pinnedList.add(item);
            } else if (item.optBoolean("running")) {
                todayList.add(item);
            } else {
                long updatedAt = item.optLong("updatedAt");
                LocalDate d = updatedAt > 0 ? Instant.ofEpochMilli(updatedAt).atZone(zone).toLocalDate() : today;
                if (!d.isBefore(today)) {
                    todayList.add(item);
                } else if (d.equals(yesterday)) {
                    yesterdayList.add(item);
                } else {
                    String cwd = item.optString("cwd");
                    String folderName = item.optString("project");
                    if (folderName.isEmpty() && !cwd.isEmpty()) folderName = MainActivity.basename(cwd);
                    if (!folderName.isEmpty()) {
                        folders.computeIfAbsent(folderName, k -> new ArrayList<>()).add(item);
                    } else {
                        earlierNoFolder.add(item);
                    }
                }
            }
        }

        List<DisplayRow> out = new ArrayList<>();
        appendSection(out, "待确认", attention);
        appendSection(out, "已置顶", pinnedList);
        appendSection(out, "今天", todayList);
        appendSection(out, "昨天", yesterdayList);

        for (Map.Entry<String, List<JSONObject>> entry : folders.entrySet()) {
            String folderName = entry.getKey();
            boolean collapsed = !searching && collapsedFolders.contains(folderName);
            out.add(new DisplayRow(KIND_FOLDER, folderName, folderName, collapsed, null, false, false, false));
            if (!collapsed) {
                for (JSONObject s : entry.getValue()) {
                    out.add(new DisplayRow(KIND_SESSION, null, folderName, false, s, true,
                            a.isUnread(s.optString("file")), isPinned(s)));
                }
            }
        }
        appendSection(out, "更早", earlierNoFolder);
        return out;
    }

    private void appendSection(List<DisplayRow> out, String title, List<JSONObject> items) {
        if (items.isEmpty()) return;
        out.add(new DisplayRow(KIND_SECTION, title, null, false, null, false, false, false));
        for (JSONObject s : items) {
            out.add(new DisplayRow(KIND_SESSION, null, null, false, s, false,
                    a.isUnread(s.optString("file")), isPinned(s)));
        }
    }

    private void openSessionActions(JSONObject item) {
        if (item == null) return;
        String file = item.optString("file");
        String title = item.optString("title");
        if (title.isEmpty()) title = "新会话";
        String cwd = item.optString("cwd");
        String projectName = item.optString("project", cwd.isEmpty() ? "" : MainActivity.basename(cwd));
        String kernel = Conversation.kernel(item.optString("backend"));
        String time = relative(item.optLong("updatedAt"));

        StringBuilder sub = new StringBuilder();
        if (!projectName.isEmpty()) sub.append(projectName);
        if (!kernel.isEmpty()) {
            if (sub.length() > 0) sub.append(" · ");
            sub.append(kernel);
        }
        if (!time.isEmpty()) {
            if (sub.length() > 0) sub.append(" · ");
            sub.append(time);
        }

        Ui.Sheet sheet = u.new Sheet(title);
        if (sub.length() > 0) sheet.detail(sub.toString());

        boolean localPin = localPinned.contains(file);
        if (!item.optBoolean("pinned")) {
            sheet.item("pin", localPin ? "取消本机置顶" : "置顶会话",
                    localPin ? "从置顶分组移回时间列表" : "固定在侧边栏顶部便于快速切换",
                    localPin, () -> toggleLocalPin(file));
        }

        final String finalTitle = title;
        sheet.item("copy", "复制标题", finalTitle, false, () -> {
            ClipboardManager cm = (ClipboardManager) a.getSystemService(Context.CLIPBOARD_SERVICE);
            if (cm != null) {
                cm.setPrimaryClip(ClipData.newPlainText("session-title", finalTitle));
                u.toast("已复制会话标题");
            }
        });

        if (!cwd.isEmpty()) {
            boolean filtered = cwd.equals(a.project);
            sheet.item("folder", filtered ? "显示全部项目" : "仅看「" + MainActivity.basename(cwd) + "」",
                    cwd, filtered, () -> {
                        a.project = filtered ? "" : cwd;
                        render();
                    });
        }
        sheet.show();
    }

    private static String relative(long ms) {
        if (ms <= 0) return "";
        long d = Math.max(System.currentTimeMillis() - ms, 0) / 60000;
        if (d < 1) return "刚刚";
        if (d < 60) return d + " 分钟前";
        if (d < 1440) return (d / 60) + " 小时前";
        if (d < 10080) return (d / 1440) + " 天前";
        synchronized (FMT_DAY) {
            return (d > 525600 ? FMT_YEAR : FMT_DAY).format(new Date(ms));
        }
    }

    private final class SectionHolder extends RecyclerView.ViewHolder {
        private final TextView label;
        SectionHolder(TextView view) {
            super(view);
            label = view;
            label.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            label.setLetterSpacing(0.06f);
            u.pad(label, 20, 14, 16, 6);
        }
        void bind(String title) { label.setText(title); }
    }

    private final class FolderHolder extends RecyclerView.ViewHolder {
        private final LinearLayout row;
        private final TextView title;
        private final ImageView chevron;
        private String folderKey;

        FolderHolder(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            row = u.add(root, u.row(), M, 40);
            u.margin(row, 8, 8, 8, 2);
            u.pad(row, 12, 0);
            row.setBackground(u.ripple(0, 12, 0));
            u.add(row, u.icon("folder", u.textSecondary, 16), 20, 20);
            u.gap(row, 10);
            title = u.add(row, u.label("", 14, u.ink, true), 0, W, 1);
            chevron = u.add(row, u.icon("chevron_down", u.muted, 14), 20, 20);
            row.setOnClickListener(v -> {
                if (folderKey == null) return;
                u.hapticTap(v);
                if (collapsedFolders.contains(folderKey)) collapsedFolders.remove(folderKey);
                else collapsedFolders.add(folderKey);
                render();
            });
        }

        void bind(DisplayRow item) {
            folderKey = item.folderKey();
            title.setText(item.title());
            chevron.setRotation(item.collapsed() ? -90f : 0f);
        }
    }

    private final class SessionHolder extends RecyclerView.ViewHolder {
        private final LinearLayout row;
        private final FrameLayout statusWrap;
        private final View statusHalo, statusDot;
        private final TextView title;
        private final ImageView pinIcon;
        private ObjectAnimator pulse;
        private JSONObject bound;
        private Boolean lastSelected;
        private int lastTone = Integer.MIN_VALUE;

        SessionHolder(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            row = u.add(root, u.row(), M, W);
            row.setMinimumHeight(u.dp(44));
            u.margin(row, 8, 1, 8, 1);
            u.pad(row, 12, 10);

            statusWrap = new FrameLayout(a);
            statusHalo = new View(a);
            statusHalo.setBackground(u.circle(Color.argb(72, Color.red(u.ok), Color.green(u.ok), Color.blue(u.ok)), 0));
            statusWrap.addView(statusHalo, new FrameLayout.LayoutParams(u.dp(15), u.dp(15), Gravity.CENTER));
            statusDot = new View(a);
            statusWrap.addView(statusDot, new FrameLayout.LayoutParams(u.dp(7), u.dp(7), Gravity.CENTER));
            row.addView(statusWrap, new LinearLayout.LayoutParams(u.dp(16), u.dp(16)));
            u.margin(statusWrap, 0, 0, 8, 0);

            title = u.add(row, u.label("", 15, u.ink, false), 0, W, 1);
            pinIcon = u.add(row, u.icon("pin", u.muted, 13), 18, 18);
            u.margin(pinIcon, 6, 0, 0, 0);

            row.setOnClickListener(v -> {
                if (bound != null) {
                    u.hapticTap(v);
                    a.open(bound);
                }
            });
            row.setOnLongClickListener(v -> {
                if (bound == null) return false;
                u.haptic(v, HapticFeedbackConstants.LONG_PRESS);
                openSessionActions(bound);
                return true;
            });
        }

        void bind(DisplayRow dr) {
            JSONObject item = dr.session();
            bound = item;
            String file = item.optString("file");
            boolean isSelected = file.equals(open);
            if (lastSelected == null || lastSelected != isSelected) {
                lastSelected = isSelected;
                row.setBackground(u.ripple(isSelected ? u.rowSelected : 0, 12, 0));
                title.setTypeface(Typeface.create(isSelected ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
            }
            int leftPad = dr.nested() ? 24 : 12;
            u.pad(row, leftPad, 10, 12, 10);

            String name = item.optString("title");
            title.setText(name.isEmpty() ? "新会话" : name);
            pinIcon.setVisibility(dr.pinned() ? View.VISIBLE : View.GONE);

            boolean running = item.optBoolean("running");
            boolean attention = item.optBoolean("attention");
            boolean error = "error".equals(item.optString("state"));
            boolean unread = dr.unread();

            if (running || attention || error || unread) {
                statusWrap.setVisibility(View.VISIBLE);
                int tone = attention ? u.warn : running || unread ? u.ok : u.danger;
                if (lastTone != tone) {
                    lastTone = tone;
                    statusDot.setBackground(u.circle(tone, 0));
                }
                if (running) {
                    statusHalo.setVisibility(View.VISIBLE);
                    startPulse();
                } else {
                    stopPulse();
                    statusHalo.setVisibility(View.GONE);
                }
            } else {
                stopPulse();
                statusWrap.setVisibility(View.GONE);
            }
        }

        private void startPulse() {
            if (pulse != null && pulse.isRunning()) return;
            pulse = ObjectAnimator.ofPropertyValuesHolder(
                    statusHalo,
                    PropertyValuesHolder.ofFloat(View.SCALE_X, 0.85f, 1.35f),
                    PropertyValuesHolder.ofFloat(View.SCALE_Y, 0.85f, 1.35f),
                    PropertyValuesHolder.ofFloat(View.ALPHA, 0.9f, 0.2f));
            pulse.setDuration(1200);
            pulse.setRepeatCount(ValueAnimator.INFINITE);
            pulse.setRepeatMode(ValueAnimator.REVERSE);
            pulse.start();
        }

        void stopPulse() {
            if (pulse != null) {
                pulse.cancel();
                pulse = null;
            }
            statusHalo.setScaleX(1f);
            statusHalo.setScaleY(1f);
            statusHalo.setAlpha(1f);
        }
    }

    private final class Adapter extends ListAdapter<DisplayRow, RecyclerView.ViewHolder> {
        Adapter() {
            super(new DiffUtil.ItemCallback<>() {
                @Override public boolean areItemsTheSame(DisplayRow x, DisplayRow y) {
                    if (x.kind() != y.kind()) return false;
                    if (x.kind() != KIND_SESSION) return Objects.equals(x.title(), y.title());
                    return x.session().optString("file").equals(y.session().optString("file"));
                }

                @Override public boolean areContentsTheSame(DisplayRow x, DisplayRow y) {
                    if (x.kind() != y.kind()) return false;
                    if (x.kind() != KIND_SESSION) {
                        return Objects.equals(x.title(), y.title()) && x.collapsed() == y.collapsed();
                    }
                    if (x.unread() != y.unread() || x.pinned() != y.pinned() || x.nested() != y.nested()) return false;
                    JSONObject a = x.session(), b = y.session();
                    for (String key : new String[]{"updatedAt", "active", "attention", "running", "state", "title", "cwd", "project", "backend", "pinned", "archived"}) {
                        if (!a.optString(key).equals(b.optString(key))) return false;
                    }
                    return true;
                }
            });
        }

        @Override public int getItemViewType(int index) { return getItem(index).kind(); }

        @Override public RecyclerView.ViewHolder onCreateViewHolder(ViewGroup parent, int type) {
            return switch (type) {
                case KIND_SECTION -> new SectionHolder(u.label("", 11.5f, u.muted, true));
                case KIND_FOLDER -> new FolderHolder(u.col());
                default -> new SessionHolder(u.col());
            };
        }

        @Override public void onBindViewHolder(RecyclerView.ViewHolder holder, int index) {
            DisplayRow row = getItem(index);
            if (holder instanceof SessionHolder sh) sh.bind(row);
            else if (holder instanceof FolderHolder fh) fh.bind(row);
            else if (holder instanceof SectionHolder sec) sec.bind(row.title());
        }

        @Override public void onViewRecycled(RecyclerView.ViewHolder holder) {
            if (holder instanceof SessionHolder sh) sh.stopPulse();
        }

        @Override public void onViewDetachedFromWindow(RecyclerView.ViewHolder holder) {
            if (holder instanceof SessionHolder sh) sh.stopPulse();
        }
    }
}
