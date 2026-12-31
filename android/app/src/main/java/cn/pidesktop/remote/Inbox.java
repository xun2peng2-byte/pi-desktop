package cn.pidesktop.remote;

import android.content.Context;
import android.text.Editable;
import android.text.TextWatcher;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.inputmethod.InputMethodManager;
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
import java.util.ArrayList;
import java.util.Date;
import java.util.Locale;
import java.util.HashMap;
import java.util.Map;

import static cn.pidesktop.remote.Ui.*;

final class Inbox {
    final LinearLayout layout;
    private final MainActivity a;
    private final Ui u;
    private final LinearLayout search;
    private final EditText query;
    private final TextView host, project, status, empty, heading, action;
    private final View dot;
    private final RecyclerView list;
    private final Adapter adapter = new Adapter();
    private final Map<String, String> searchLabels = new HashMap<>();
    private JSONObject source;
    private final LinearLayoutManager manager;
    private boolean attention;

    record Position(String file, int offset, boolean attention) {}

    Position position() {
        int first = manager.findFirstVisibleItemPosition();
        if (first == RecyclerView.NO_POSITION) return null;
        View row = manager.findViewByPosition(first);
        return new Position(((Item) list.getChildViewHolder(row)).file, row.getTop(), attention);
    }

    void restore(Position anchor) {
        attention = anchor != null && anchor.attention;
        render();
        if (anchor == null) return;
        var entries = adapter.getCurrentList();
        for (int i = 0; i < entries.size(); i++) {
            if (anchor.file.equals(entries.get(i).optString("file"))) {
                manager.scrollToPositionWithOffset(i, anchor.offset);
                break;
            }
        }
    }

    Inbox(MainActivity activity) {
        a = activity;
        u = a.ui;
        layout = u.col();
        LinearLayout bar = u.add(layout, u.row(), M, 64);
        u.pad(bar, 12, 6, 8, 6);
        LinearLayout computer = u.add(bar, u.row(), 0, M, 1);
        computer.setBackground(u.ripple(0, 15, 0));
        u.pad(computer, 8, 0);
        computer.setOnClickListener(v -> a.devices());
        View icon = u.add(computer, u.icon("computer", u.ink, 20), 36, 36);
        icon.setBackground(u.shape(u.soft, 12, 0));
        u.gap(computer, 10);
        LinearLayout info = u.add(computer, u.col(), 0, W, 1);
        host = u.add(info, u.label("", 16, u.ink, true), M, W);
        host.setCompoundDrawablePadding(u.dp(5));
        u.gap(info, 3);
        LinearLayout line = u.add(info, u.row(), M, W);
        dot = u.add(line, new View(a), 7, 7);
        u.gap(line, 5);
        status = u.add(line, u.label("", 12, u.muted, false), 0, W, 1);
        u.add(bar, u.action("search", "搜索会话", this::toggleSearch), 46, 46);
        u.add(bar, u.action("more", "电脑与配对", a::devices), 46, 46);

        search = u.add(layout, u.row(), M, 48);
        search.setBackground(u.shape(u.soft, 16, 0));
        u.margin(search, 20, 6, 20, 4);
        u.pad(search, 16, 0, 0, 0);
        query = u.add(search, u.input("搜索项目、标题或消息"), 0, M, 1);
        query.setSingleLine(true);
        query.setImeOptions(EditorInfo.IME_ACTION_SEARCH);
        query.setText(a.query);
        query.setSelection(a.query.length());
        query.addTextChangedListener(new TextWatcher() {
            @Override public void beforeTextChanged(CharSequence s, int from, int count, int after) {}
            @Override public void onTextChanged(CharSequence s, int start, int before, int count) {}
            @Override public void afterTextChanged(Editable s) { a.query = s.toString(); render(); }
        });
        u.add(search, u.action("close", "退出搜索", this::closeSearch), 46, 46);
        search.setVisibility(a.query.isEmpty() ? View.GONE : View.VISIBLE);

        LinearLayout top = u.add(layout, u.row(), M, W);
        u.pad(top, 21, 20, 20, 12);
        heading = u.add(top, u.label("会话", 28, u.ink, true), 0, W, 1);
        project = u.add(top, u.label("", 14, u.muted, true), W, 40);
        project.setMaxWidth(u.dp(190));
        project.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, u.glyph("down", u.muted, 16), null);
        project.setCompoundDrawablePadding(u.dp(4));
        project.setBackground(u.ripple(u.soft, 20, 0));
        u.pad(project, 14, 0, 10, 0);
        project.setOnClickListener(v -> a.chooseProject(false));

        empty = u.add(layout, u.text("", 15, u.muted, false), M, 0, 1);
        empty.setGravity(Gravity.CENTER);
        empty.setLineSpacing(u.dp(6), 1);
        u.pad(empty, 28, 0);
        empty.setOnClickListener(v -> { if (a.usable()) a.refresh(); else a.connect(); });
        list = u.add(layout, new RecyclerView(a), M, 0, 1);
        manager = new LinearLayoutManager(a);
        list.setLayoutManager(manager);
        list.setHasFixedSize(true);
        list.setItemAnimator(null);
        list.setAdapter(adapter);
        query.setOnEditorActionListener((view, id, event) -> {
            if (id != EditorInfo.IME_ACTION_SEARCH) return false;
            a.dismissKeyboard();
            list.scrollToPosition(0);
            return true;
        });
        LinearLayout footer = u.add(layout, u.row(), M, W);
        u.pad(footer, 20, 10, 20, 14);
        action = u.add(footer, u.button("新建会话", true, () -> {
            if (a.usable()) a.chooseProject(true);
            else a.connect();
        }), 0, W, 1);
    }

    private void toggleSearch() {
        if (closeSearch()) return;
        search.setVisibility(View.VISIBLE);
        query.requestFocus();
        query.post(() -> ((InputMethodManager) a.getSystemService(Context.INPUT_METHOD_SERVICE))
                .showSoftInput(query, InputMethodManager.SHOW_IMPLICIT));
    }

    boolean closeSearch() {
        if (search.getVisibility() == View.GONE) return false;
        search.setVisibility(View.GONE);
        query.setText("");
        a.dismissKeyboard();
        return true;
    }

    void render() {
        host.setText(a.selected.name);
        dot.setBackground(u.shape(a.usable() ? u.accent : u.muted, 4, 0));
        status.setText(a.connectionLabel());
        project.setText(a.project.isEmpty() ? "全部项目" : MainActivity.basename(a.project));
        action.setText(a.usable() ? "＋  新建会话" : "重新连接");
        if (source != a.index) {
            searchLabels.clear();
            source = a.index;
        }
        ArrayList<JSONObject> entries = new ArrayList<>();
        String needle = a.query.toLowerCase(Locale.ROOT).trim();
        JSONArray all = Conversation.array(a.index, "sessions");
        int count = 0;
        for (int i = 0; i < all.length(); i++) {
            JSONObject item = all.optJSONObject(i);
            if (item == null || item.optString("file").isEmpty()) continue;
            if (!a.project.isEmpty() && !a.project.equals(item.optString("cwd"))) continue;
            if (!needle.isEmpty() && !searchLabels.computeIfAbsent(item.optString("file"), file ->
                    (item.optString("title") + " " + item.optString("cwd") + " "
                            + item.optString("preview")).toLowerCase(Locale.ROOT)).contains(needle)) continue;
            if (item.optBoolean("attention")) count++;
            entries.add(item);
        }
        if (count == 0) attention = false;
        if (attention) entries.removeIf(item -> !item.optBoolean("attention"));
        heading.setText(attention ? "待确认" : "会话");
        if (count > 0) {
            heading.setCompoundDrawablesRelativeWithIntrinsicBounds(null, null, null, null);
            heading.setOnClickListener(v -> { attention = !attention; render(); });
            heading.setText(attention ? "待确认  ›" : "会话  ·  " + count + " 待确认");
            heading.setTextSize(23);
        } else {
            heading.setOnClickListener(null);
            heading.setTextSize(28);
        }
        list.setVisibility(entries.isEmpty() ? View.GONE : View.VISIBLE);
        empty.setVisibility(entries.isEmpty() ? View.VISIBLE : View.GONE);
        empty.setText(!a.usable() ? a.connectionLabel() + "\n轻触重试或在顶部切换电脑"
                : a.index == null ? "正在同步会话…"
                : !needle.isEmpty() ? "没有匹配的会话" : "这里还没有会话\n新建一个，开始远程工作");
        adapter.submitList(entries);
    }

    private static String relative(long ms) {
        if (ms <= 0) return "";
        long d = Math.max(System.currentTimeMillis() - ms, 0) / 60000;
        if (d < 1) return "刚刚";
        if (d < 60) return d + " 分钟前";
        if (d < 1440) return (d / 60) + " 小时前";
        if (d < 10080) return (d / 1440) + " 天前";
        return new SimpleDateFormat(d > 525600 ? "yy/MM/dd" : "M 月 d 日", Locale.CHINA).format(new Date(ms));
    }

    final class Item extends RecyclerView.ViewHolder {
        String file;
        final TextView title, preview, meta, stamp;
        final View ball;
        Item(LinearLayout row) {
            super(row);
            row.setLayoutParams(new RecyclerView.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT));
            row.setBackground(u.ripple(0, 0, 0));
            u.pad(row, 21, 13, 21, 0);
            LinearLayout label = u.add(row, u.row(), M, W);
            title = u.add(label, u.label("", 16, u.ink, true), 0, W, 1);
            u.gap(label, 10);
            stamp = u.add(label, u.label("", 12, u.muted, false), W, W);
            preview = u.add(row, u.label("", 14, u.muted, false), M, W);
            u.margin(preview, 0, 5, 0, 0);
            LinearLayout info = u.add(row, u.row(), M, W);
            u.margin(info, 0, 8, 0, 14);
            ball = u.add(info, new View(a), 7, 7);
            u.gap(info, 7);
            meta = u.add(info, u.label("", 12, u.muted, false), 0, W, 1);
            u.add(row, new View(a), M, 1).setBackgroundColor(u.soft);
        }

        void bind(JSONObject item) {
            file = item.optString("file");
            String titleText = item.optString("title");
            String message = item.optString("preview").replaceAll("\\s+", " ").trim();
            title.setText(titleText.isEmpty() ? "新会话" : titleText);
            preview.setVisibility(message.isEmpty() || titleText.equals(message) ? View.GONE : View.VISIBLE);
            preview.setText(message);
            String folder = item.optString("project", MainActivity.basename(item.optString("cwd")));
            String kernel = Conversation.kernel(item.optString("backend"));
            String state = switch (item.optString("state")) {
                case "running" -> "运行中";
                case "attention" -> "需要确认";
                case "error" -> "出现错误";
                default -> item.optBoolean("active") ? "电脑当前会话" : "";
            };
            String detail = folder + (kernel.isEmpty() ? "" : "  ·  " + kernel);
            meta.setText(state.isEmpty() ? detail : state + "  ·  " + detail);
            int tone = item.optBoolean("attention") ? u.warn : item.optBoolean("running") ? u.accent
                    : "error".equals(item.optString("state")) ? u.danger : u.muted;
            meta.setTextColor(tone);
            ball.setBackground(u.shape(tone == u.muted ? u.line : tone, 5, 0));
            stamp.setText(relative(item.optLong("updatedAt")));
            itemView.setOnClickListener(v -> a.open(item));
        }
    }

    final class Adapter extends ListAdapter<JSONObject, Item> {
        Adapter() {
            super(new DiffUtil.ItemCallback<>() {
                @Override public boolean areItemsTheSame(JSONObject x, JSONObject y) {
                    return x.optString("file").equals(y.optString("file"));
                }
                @Override public boolean areContentsTheSame(JSONObject x, JSONObject y) {
                    return x.optLong("updatedAt") == y.optLong("updatedAt")
                            && x.optBoolean("active") == y.optBoolean("active")
                            && x.optBoolean("attention") == y.optBoolean("attention")
                            && x.optBoolean("running") == y.optBoolean("running")
                            && x.optString("state").equals(y.optString("state"))
                            && x.optString("title").equals(y.optString("title"))
                            && x.optString("preview").equals(y.optString("preview"))
                            && x.optString("cwd").equals(y.optString("cwd"))
                            && x.optString("backend").equals(y.optString("backend"))
                            && x.optString("project").equals(y.optString("project"));
                }
            });
        }
        @Override public Item onCreateViewHolder(ViewGroup parent, int type) { return new Item(u.col()); }
        @Override public void onBindViewHolder(Item view, int index) { view.bind(getItem(index)); }
    }
}
