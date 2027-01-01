package cn.pidesktop.remote;

import android.text.Editable;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.EditorInfo;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;

import androidx.recyclerview.widget.DiffUtil;
import androidx.recyclerview.widget.LinearLayoutManager;
import androidx.recyclerview.widget.ListAdapter;
import androidx.recyclerview.widget.RecyclerView;

import org.json.JSONArray;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.time.ZoneId;
import java.util.ArrayList;
import java.util.Date;
import java.util.HashMap;
import java.util.List;
import java.util.Locale;
import java.util.Map;

import static cn.pidesktop.remote.Ui.*;

/** The sidebar: debounced search, sessions grouped by state and day with kernel badges, preview & unread dots. */
final class Inbox {
    private static final int SEARCH_DEBOUNCE_MS = 120;
    private static final SimpleDateFormat FMT_YEAR = new SimpleDateFormat("yy/MM/dd", Locale.CHINA);
    private static final SimpleDateFormat FMT_DAY = new SimpleDateFormat("M 月 d 日", Locale.CHINA);

    private record DisplayRow(String title, JSONObject session, boolean unread) {}

    final LinearLayout layout;
    private final MainActivity a;
    private final Ui u;
    private final EditText query;
    private final TextView host, project, status, empty;
    private final View dot;
    private final RecyclerView list;
    private final Adapter adapter = new Adapter();
    private final Map<String, String> searchLabels = new HashMap<>();
    private final Runnable debouncedRender = this::render;
    private JSONObject source;
    private String open = "";
    private Boolean cachedDotUsable;

    Inbox(MainActivity activity) {
        a = activity;
        u = a.ui;
        layout = u.col();
        LinearLayout bar = u.add(layout, u.row(), M, W);
        u.pad(bar, 14, 10, 8, 4);
        LinearLayout search = u.add(bar, u.row(), 0, 46, 1);
        search.setBackground(u.shape(u.soft, 23, 0));
        u.pad(search, 14, 0, 12, 0);
        u.add(search, u.icon("search", u.muted, 18), 20, 24);
        u.gap(search, 10);
        query = u.add(search, u.input("搜索会话"), 0, M, 1);
        query.setSingleLine(true);
        query.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        query.setText(a.query);
        query.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int from, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) {
                a.query = s.toString();
                a.main.removeCallbacks(debouncedRender);
                if (a.query.isEmpty()) render();
                else a.main.postDelayed(debouncedRender, SEARCH_DEBOUNCE_MS);
            }
        });
        u.gap(bar, 4);
        u.add(bar, u.action("new", "新建会话", a::newChatFromHere), 46, 46);

        project = u.add(layout, u.label("", 13, u.muted, true), W, 36);
        u.margin(project, 14, 4, 14, 4);
        project.setMaxWidth(u.dp(260));
        project.setCompoundDrawablesRelativeWithIntrinsicBounds(u.glyph("folder", u.muted, 15), null, u.glyph("down", u.muted, 14), null);
        project.setCompoundDrawablePadding(u.dp(5));
        project.setBackground(u.ripple(u.soft, 18, 0));
        u.pad(project, 12, 0);
        project.setOnClickListener(v -> a.filterProject());

        empty = u.add(layout, u.text("", 15, u.muted, false), M, 0, 1);
        empty.setGravity(Gravity.CENTER);
        empty.setLineSpacing(u.dp(6), 1);
        u.pad(empty, 28, 0);
        empty.setOnClickListener(v -> { if (a.usable()) a.refresh(); else a.connect(); });
        list = u.add(layout, new RecyclerView(a), M, 0, 1);
        list.setLayoutManager(new LinearLayoutManager(a));
        list.setHasFixedSize(true);
        list.setItemAnimator(null);
        list.setAdapter(adapter);
        query.setOnEditorActionListener((view, id, event) -> {
            if (id != EditorInfo.IME_ACTION_SEARCH) return false;
            a.main.removeCallbacks(debouncedRender);
            render();
            a.dismissKeyboard();
            list.scrollToPosition(0);
            return true;
        });

        LinearLayout computer = u.add(layout, u.row(), M, 60);
        u.margin(computer, 8, 4, 8, 6);
        computer.setBackground(u.ripple(0, 16, 0));
        u.pad(computer, 8, 0);
        computer.setContentDescription("电脑与设置");
        computer.setOnClickListener(v -> a.devices());
        View icon = u.add(computer, u.icon("computer", u.ink, 20), 36, 36);
        icon.setBackground(u.shape(u.soft, 18, 0));
        u.gap(computer, 10);
        LinearLayout info = u.add(computer, u.col(), 0, W, 1);
        host = u.add(info, u.label("", 15, u.ink, true), M, W);
        u.gap(info, 3);
        LinearLayout line = u.add(info, u.row(), M, W);
        dot = u.add(line, new View(a), 7, 7);
        u.gap(line, 5);
        status = u.add(line, u.label("", 12, u.muted, false), 0, W, 1);
        u.add(computer, u.icon("more", u.muted, 20), 28, 36);
        a.updates.addBanner(layout, 0);
    }

    boolean closeSearch() {
        if (query.length() == 0) return false;
        a.main.removeCallbacks(debouncedRender);
        query.setText("");
        return true;
    }

    void render() {
        a.main.removeCallbacks(debouncedRender);
        host.setText(a.selected.name);
        boolean usable = a.usable();
        if (cachedDotUsable == null || cachedDotUsable != usable) {
            cachedDotUsable = usable;
            dot.setBackground(u.shape(usable ? u.accent : u.muted, 4, 0));
        }
        status.setText(a.connectionLabel());
        project.setText(a.project.isEmpty() ? "全部项目" : MainActivity.basename(a.project));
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
            if (!a.project.isEmpty() && !a.project.equals(item.optString("cwd"))) continue;
            if (!needle.isEmpty() && !searchLabels.computeIfAbsent(item.optString("file"), file ->
                    (item.optString("title") + " " + item.optString("cwd") + " "
                            + item.optString("preview") + " " + Conversation.kernel(item.optString("backend"))).toLowerCase(Locale.ROOT)).contains(needle)) continue;
            entries.add(item);
        }
        list.setVisibility(entries.isEmpty() ? View.GONE : View.VISIBLE);
        empty.setVisibility(entries.isEmpty() ? View.VISIBLE : View.GONE);
        empty.setText(!usable ? a.connectionLabel() + "\n轻触重试或在下方切换电脑"
                : a.index == null ? "正在同步会话…"
                : !needle.isEmpty() ? "没有匹配的会话" : "这里还没有会话");
        List<SessionGroups.Row> grouped = SessionGroups.arrange(entries, System.currentTimeMillis(), ZoneId.systemDefault());
        List<DisplayRow> rows = new ArrayList<>(grouped.size());
        for (SessionGroups.Row r : grouped) {
            JSONObject s = r.session();
            rows.add(new DisplayRow(r.title(), s, s != null && a.isUnread(s.optString("file"))));
        }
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

    private final class Section extends RecyclerView.ViewHolder {
        Section(TextView label) {
            super(label);
            label.setLayoutParams(new RecyclerView.LayoutParams(M, W));
            u.pad(label, 22, 18, 22, 6);
        }
    }

    private final class Item extends RecyclerView.ViewHolder {
        private final TextView title, preview, meta, kernelTag;
        private final View ball;
        private final LinearLayout row;
        private JSONObject bound;
        private Boolean lastSelected;
        private int lastTone = Integer.MIN_VALUE;

        Item(LinearLayout root) {
            super(root);
            root.setLayoutParams(new RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT));
            row = u.add(root, u.col(), M, W);
            u.margin(row, 8, 1, 8, 1);
            u.pad(row, 14, 10);
            LinearLayout top = u.add(row, u.row(), M, W);
            title = u.add(top, u.label("", 15, u.ink, false), 0, W, 1);
            kernelTag = u.add(top, u.label("", 10, u.muted, true), W, W);
            kernelTag.setBackground(u.shape(u.soft, 6, 0));
            u.pad(kernelTag, 5, 2);
            u.margin(kernelTag, 6, 0, 0, 0);
            preview = u.add(row, u.label("", 12, u.muted, false), M, W);
            u.margin(preview, 0, 3, 0, 0);
            LinearLayout info = u.add(row, u.row(), M, W);
            u.margin(info, 0, 4, 0, 0);
            ball = u.add(info, new View(a), 7, 7);
            u.margin(ball, 0, 0, 6, 0);
            meta = u.add(info, u.label("", 12, u.muted, false), 0, W, 1);
            row.setOnClickListener(v -> { if (bound != null) a.open(bound); });
        }

        void bind(JSONObject item) {
            bound = item;
            String file = item.optString("file");
            boolean isSelected = file.equals(open);
            if (lastSelected == null || lastSelected != isSelected) {
                lastSelected = isSelected;
                row.setBackground(u.ripple(isSelected ? u.soft : 0, 14, 0));
            }
            String name = item.optString("title");
            title.setText(name.isEmpty() ? "新会话" : name);
            String k = Conversation.kernel(item.optString("backend"));
            if (k.isEmpty()) {
                kernelTag.setVisibility(View.GONE);
            } else {
                kernelTag.setVisibility(View.VISIBLE);
                kernelTag.setText("Antigravity".equals(k) ? "AGY" : k);
                kernelTag.setTextColor("Antigravity".equals(k) ? u.accent : u.muted);
            }
            String snippet = item.optString("preview").replaceAll("\\s+", " ").trim();
            preview.setVisibility(snippet.isEmpty() || snippet.equals(name) ? View.GONE : View.VISIBLE);
            if (preview.getVisibility() == View.VISIBLE) preview.setText(snippet);
            boolean unread = a.isUnread(file);
            String state = switch (item.optString("state")) {
                case "running" -> "运行中";
                case "attention" -> "需要确认";
                case "error" -> "出现错误";
                default -> unread ? "新回复" : item.optBoolean("active") ? "电脑当前会话" : "";
            };
            String detail = item.optString("project", MainActivity.basename(item.optString("cwd")));
            String time = relative(item.optLong("updatedAt"));
            if (!time.isEmpty()) detail += "  ·  " + time;
            meta.setText(state.isEmpty() ? detail : state + "  ·  " + detail);
            int tone = item.optBoolean("attention") ? u.warn
                    : (item.optBoolean("running") || unread) ? u.accent
                    : "error".equals(item.optString("state")) ? u.danger : u.muted;
            meta.setTextColor(tone);
            ball.setVisibility(tone == u.muted ? View.GONE : View.VISIBLE);
            if (tone != u.muted && lastTone != tone) {
                lastTone = tone;
                ball.setBackground(u.shape(tone, 5, 0));
            }
        }
    }

    private final class Adapter extends ListAdapter<DisplayRow, RecyclerView.ViewHolder> {
        private static final int SECTION = 0, SESSION = 1;

        Adapter() {
            super(new DiffUtil.ItemCallback<>() {
                @Override public boolean areItemsTheSame(DisplayRow x, DisplayRow y) {
                    if (x.session() == null || y.session() == null) return java.util.Objects.equals(x.title(), y.title());
                    return x.session().optString("file").equals(y.session().optString("file"));
                }
                @Override public boolean areContentsTheSame(DisplayRow x, DisplayRow y) {
                    JSONObject a = x.session(), b = y.session();
                    if (a == null || b == null) return x.equals(y);
                    if (x.unread() != y.unread()) return false;
                    for (String key : new String[]{"updatedAt", "active", "attention", "running", "state", "title", "cwd", "project", "backend", "preview"}) {
                        if (!a.optString(key).equals(b.optString(key))) return false;
                    }
                    return true;
                }
            });
        }
        @Override public int getItemViewType(int index) { return getItem(index).session() != null ? SESSION : SECTION; }
        @Override public RecyclerView.ViewHolder onCreateViewHolder(ViewGroup parent, int type) {
            return type == SESSION ? new Item(u.col()) : new Section(u.label("", 13, u.muted, true));
        }
        @Override public void onBindViewHolder(RecyclerView.ViewHolder view, int index) {
            if (view instanceof Item item) item.bind(getItem(index).session());
            else ((TextView) view.itemView).setText(getItem(index).title());
        }
    }
}
