package cn.pidesktop.remote;

import android.graphics.Typeface;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.HorizontalScrollView;
import android.widget.LinearLayout;
import android.widget.TextView;

import org.json.JSONException;
import org.json.JSONObject;

import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.List;
import java.util.Locale;
import java.util.function.BiConsumer;
import java.util.function.Consumer;

import static cn.pidesktop.remote.Ui.M;
import static cn.pidesktop.remote.Ui.W;
import static cn.pidesktop.remote.UsageReport.number;

/** A computer-wide usage sheet styled to the ChatGPT bottom-sheet design system. */
final class UsagePanel {
    private static final int BUTTON_HEIGHT = 38, BAR_HEIGHT = 64, BUCKET_WIDTH = 52;
    private final Ui u;
    private final Ui.Sheet sheet;
    private final String host;
    private final BiConsumer<String, Consumer<JSONObject>> query;
    private final LinearLayout content, ranges;
    private final TextView status;
    private final View refresh;
    private UsageReport.Range range = UsageReport.Range.TODAY;
    private long request;

    /** Build the persistent range controls. The caller supplies the active host and its read operation. */
    UsagePanel(Ui ui, String host, BiConsumer<String, Consumer<JSONObject>> query) {
        u = ui;
        this.host = host;
        this.query = query;
        sheet = ui.new Sheet("用量统计");
        LinearLayout body = sheet.body;
        LinearLayout heading = u.add(body, u.row(), M, W);
        u.pad(heading, 4, 0, 0, 8);
        status = u.add(heading, u.label(host, 13, u.textSecondary, false), 0, W, 1);
        refresh = u.add(heading, u.action("refresh", "刷新用量", () -> load(range)), 40, 40);
        ranges = u.add(body, u.row(), M, W);
        ranges.setBackground(u.card(u.surface, 19, u.hairline));
        u.pad(ranges, 3, 3);
        content = u.add(body, u.col(), M, W);
        u.margin(content, 0, 14, 0, 0);
    }

    /** Display today's report and release the owner reference when dismissed. */
    void show(Runnable dismissed) {
        sheet.dialog.setOnDismissListener(ignored -> dismissed.run());
        sheet.show();
        load(range);
    }

    void close() { sheet.dialog.dismiss(); }

    /** Keep the selectors interactive. A late reply must not overwrite a newer selection. */
    private void load(UsageReport.Range selected) {
        range = selected;
        long id = ++request;
        status.setText(host);
        ranges.removeAllViews();
        for (UsageReport.Range choice : UsageReport.Range.values()) {
            tab(ranges, choice.label, choice == range).setOnClickListener(v -> {
                if (choice != range) {
                    u.hapticTap(v);
                    load(choice);
                }
            });
        }
        u.enable(refresh, false);
        content.setMinimumHeight(content.getHeight());
        content.removeAllViews();
        note("正在读取电脑上的用量…", u.textSecondary);
        query.accept(range.id, result -> {
            if (!sheet.dialog.isShowing() || request != id) return;
            u.enable(refresh, true);
            content.setMinimumHeight(0);
            content.removeAllViews();
            receive(result);
        });
    }

    /** Distinguish an empty report from connection, protocol and source failures. */
    private void receive(JSONObject result) {
        if (result == null) { failure("没有收到电脑回复，请检查连接。"); return; }
        if (!result.optBoolean("success")) {
            failure(result.optString("error", "查询失败") + "\n请确认电脑端已支持手机查看用量。");
            return;
        }
        try {
            UsageReport report = new UsageReport(result.getJSONObject("data"), range);
            String time = new SimpleDateFormat("HH:mm", Locale.ROOT).format(new Date(report.generatedAt));
            status.setText(u.a.getString(R.string.usage_updated, host, time));
            if (!report.incomplete.isEmpty()) note("未能读取 " + report.incomplete + "，统计可能不完整。", u.warn);
            if (report.requests == 0) {
                note("所选时间内没有可显示的请求。", u.textSecondary);
                return;
            }
            overview(report);
            if (!report.trend.isEmpty()) chart(report.trend);
            performance(report);
            breakdown(report);
        } catch (JSONException error) {
            failure("用量数据格式有误，" + error.getMessage());
        }
    }

    private void failure(String reason) {
        note(reason, u.danger);
        u.add(content, u.button("重新读取", false, () -> load(range)), M, W);
    }

    private TextView tab(LinearLayout parent, String title, boolean active) {
        TextView view = u.add(parent, u.label(title, 13.5f, active ? u.ink : u.textSecondary, active), 0, BUTTON_HEIGHT, 1);
        view.setGravity(Gravity.CENTER);
        highlight(view, active);
        return view;
    }

    private void highlight(TextView view, boolean active) {
        view.setSelected(active);
        int activeFill = u.dark ? 0xFF333333 : u.surfaceElevated;
        view.setBackground(u.ripple(active ? activeFill : 0, 16, active && !u.dark ? u.hairline : 0));
        view.setTextColor(active ? u.ink : u.textSecondary);
        view.setTypeface(Typeface.create(active ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
    }

    private void overview(UsageReport report) {
        LinearLayout box = u.add(content, u.col(), M, W);
        box.setBackground(u.card(u.accentTint, 16, u.accentBorder));
        u.pad(box, 16, 14);
        u.add(box, u.label("Token 总量", 12.5f, u.accentChipText, true), M, W);
        u.gap(box, 4);
        u.add(box, u.text(number(report.total), 28, u.ink, true), M, W);
        u.gap(box, 12);
        LinearLayout row = u.add(box, u.row(), M, W);
        metric(row, "请求次数", number(report.requests));
        metric(row, "成功率", report.successRate);
        metric(row, "估算费用", report.price);
        u.gap(content, 12);
        pair(new Metric("输入", report.input), new Metric("输出", report.output));
        pair(new Metric("缓存读取", report.read), new Metric("缓存写入", report.write));
    }

    private void performance(UsageReport report) {
        title("请求表现");
        pair(new Metric("平均首字", report.first), new Metric("平均耗时", report.duration));
        pair(new Metric("会话 TPS（估算）", report.sessionSpeed), new Metric("生成 TPS", report.generationSpeed));
        pair(new Metric("缓存命中率", report.cacheRate), new Metric("未定价请求", report.unpriced));
    }

    private record Metric(String name, String value) {}

    private void pair(Metric left, Metric right) {
        LinearLayout row = u.add(content, u.row(), M, W);
        u.pad(row, 4, 6);
        metric(row, left.name(), left.value());
        metric(row, right.name(), right.value());
    }

    private void metric(LinearLayout parent, String name, String value) {
        LinearLayout col = u.add(parent, u.col(), 0, W, 1);
        u.add(col, u.text(name, 12, u.textSecondary, false), M, W);
        u.gap(col, 3);
        u.add(col, u.text(value, 15, u.ink, true), M, W);
    }

    private void chart(List<UsageReport.Bucket> buckets) {
        title("Token 趋势");
        TextView selected = u.add(content, u.text("", 12.5f, u.accent, true), M, W);
        u.pad(selected, 4, 0, 4, 6);
        HorizontalScrollView scroll = u.add(content, new HorizontalScrollView(u.a), M, W);
        scroll.setFillViewport(true);
        LinearLayout bars = u.row();
        bars.setGravity(Gravity.BOTTOM);
        scroll.addView(bars, new FrameLayout.LayoutParams(W, W));
        long max = buckets.stream().mapToLong(UsageReport.Bucket::tokens).max().getAsLong();
        for (UsageReport.Bucket bucket : buckets) {
            int height = max == 0 ? 0 : (int) Math.round((double) BAR_HEIGHT * bucket.tokens() / max);
            LinearLayout column = bar(bars, bucket, height);
            column.setOnClickListener(v -> {
                u.hapticTap(v);
                selectBar(column, selected, bucket);
            });
        }
        int last = buckets.size() - 1;
        selectBar((LinearLayout) bars.getChildAt(last), selected, buckets.get(last));
        scroll.post(() -> scroll.scrollTo(bars.getWidth(), 0));
    }

    private LinearLayout bar(LinearLayout bars, UsageReport.Bucket bucket, int height) {
        LinearLayout column = u.add(bars, u.col(), BUCKET_WIDTH, W, 1);
        column.setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        column.setMinimumHeight(u.dp(BAR_HEIGHT + 28));
        column.setContentDescription(bucket.label() + "，" + number(bucket.tokens()) + " Token");
        int size = bucket.tokens() > 0 ? Math.max(2, height) : 0;
        View fill = u.add(column, new View(u.a), 20, size);
        fill.setBackground(u.topRounded(u.ok, 6));
        fill.setAlpha(.4f);
        u.gap(column, 5);
        u.add(column, u.label(bucket.label(), 11, u.muted, false), W, W);
        return column;
    }

    private void selectBar(LinearLayout column, TextView selected, UsageReport.Bucket bucket) {
        if (selected.getTag() instanceof View old) old.setAlpha(.4f);
        View fill = column.getChildAt(0);
        selected.setTag(fill);
        fill.setAlpha(1f);
        selected.setText(u.a.getString(R.string.usage_bucket, bucket.label(), number(bucket.tokens())));
    }

    private void breakdown(UsageReport report) {
        title("用量明细");
        LinearLayout tabs = u.add(content, u.row(), M, W);
        tabs.setBackground(u.card(u.surface, 19, u.hairline));
        u.pad(tabs, 3, 3);
        LinearLayout rows = u.add(content, u.col(), M, W);
        List<List<UsageReport.Row>> groups = java.util.Arrays.asList(report.models, report.providers, report.agents);
        String[] titles = {"模型", "供应商", "Agent"};
        for (int i = 0; i < titles.length; i++) {
            List<UsageReport.Row> group = groups.get(i);
            TextView button = tab(tabs, titles[i], i == 0);
            button.setOnClickListener(v -> {
                u.hapticTap(v);
                for (int n = 0; n < tabs.getChildCount(); n++) {
                    TextView child = (TextView) tabs.getChildAt(n);
                    highlight(child, child == button);
                }
                groupRows(rows, group);
            });
        }
        groupRows(rows, report.models);
        note("按电脑当地时间统计。费用按电脑默认价格估算，不含用量面板的自定义单价。", u.muted);
    }

    private void groupRows(LinearLayout rows, List<UsageReport.Row> groups) {
        rows.removeAllViews();
        for (int i = 0; i < groups.size(); i++) {
            if (i > 0) u.add(rows, u.dividerView(), M, 1);
            UsageReport.Row group = groups.get(i);
            LinearLayout row = u.add(rows, u.row(), M, W);
            u.pad(row, 4, 12);
            LinearLayout info = u.add(row, u.col(), 0, W, 1);
            u.add(info, u.text(group.name(), 14.5f, u.ink, true), M, W);
            u.gap(info, 3);
            u.add(info, u.text(group.detail(), 12.5f, u.textSecondary, false), M, W);
            u.gap(row, 8);
            u.add(row, u.text(number(group.tokens()), 14.5f, u.ink, true), W, W);
        }
    }

    private void title(String value) {
        TextView label = u.add(content, u.text(value, 15.5f, u.ink, true), M, W);
        u.pad(label, 4, 18, 0, 8);
    }

    private void note(String value, int color) {
        TextView text = u.add(content, u.text(value, 13, color, false), M, W);
        u.pad(text, 4, 10);
    }
}
