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

/** A computer-wide usage sheet. Queries are explicit and scoped to this dialog's lifetime. */
final class UsagePanel {
    private static final int BUTTON_HEIGHT = 42, BAR_HEIGHT = 62, BUCKET_WIDTH = 52;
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
        u.pad(body, 8, 0);
        LinearLayout heading = u.add(body, u.row(), M, W);
        status = u.add(heading, u.label(host, 13, u.muted, false), 0, W, 1);
        refresh = u.add(heading, u.action("refresh", "刷新用量", () -> load(range)), BUTTON_HEIGHT, BUTTON_HEIGHT);
        ranges = u.add(body, u.row(), M, W);
        ranges.setBackground(u.shape(u.soft, 16, 0));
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
                if (choice != range) load(choice);
            });
        }
        u.enable(refresh, false);
        // Keep the time selector under the finger while the new report is loading.
        content.setMinimumHeight(content.getHeight());
        content.removeAllViews();
        note("正在读取电脑上的用量…", u.muted);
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
                note("所选时间内没有可显示的请求。", u.muted);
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

    /** Keep retry beside the error instead of navigating out of the sheet. */
    private void failure(String reason) {
        note(reason, u.danger);
        u.add(content, u.button("重新读取", false, () -> load(range)), M, BUTTON_HEIGHT);
    }

    /** Shared segmented range and breakdown controls, with equal-width hit targets. */
    private TextView tab(LinearLayout parent, String title, boolean active) {
        TextView view = u.add(parent, u.label(title, 14, active ? u.accent : u.muted, active), 0, BUTTON_HEIGHT, 1);
        view.setGravity(Gravity.CENTER);
        highlight(view, active);
        return view;
    }

    /** Synchronize selection, color and typography for visual and accessibility feedback. */
    private void highlight(TextView view, boolean active) {
        view.setSelected(active);
        view.setBackground(u.ripple(active ? u.bg : 0, 13, 0));
        view.setTextColor(active ? u.accent : u.muted);
        view.setTypeface(Typeface.create(active ? "sans-serif-medium" : "sans-serif", Typeface.NORMAL));
    }

    /** Lead with the exact token total, then the request and billing context. */
    private void overview(UsageReport report) {
        LinearLayout box = u.add(content, u.col(), M, W);
        box.setBackground(u.shape(u.tint, 18, 0));
        u.pad(box, 16, 14);
        u.add(box, u.label("Token 总量", 13, u.accent, true), M, W);
        u.add(box, u.text(number(report.total), 28, u.ink, true), M, W);
        u.gap(box, 10);
        LinearLayout row = u.add(box, u.row(), M, W);
        metric(row, "请求次数", number(report.requests));
        metric(row, "成功率", report.successRate);
        metric(row, "估算费用", report.price);
        u.gap(content, 14);
        pair(new Metric("输入", report.input), new Metric("输出", report.output));
        pair(new Metric("缓存读取", report.read), new Metric("缓存写入", report.write));
    }

    /** Show latency separately from throughput and distinguish estimates from measured speeds. */
    private void performance(UsageReport report) {
        title("请求表现");
        pair(new Metric("平均首字", report.first), new Metric("平均耗时", report.duration));
        pair(new Metric("会话 TPS（估算）", report.sessionSpeed), new Metric("生成 TPS", report.generationSpeed));
        pair(new Metric("缓存命中率", report.cacheRate), new Metric("未定价请求", report.unpriced));
    }

    private record Metric(String name, String value) {}

    /** Lay out equally sized values without truncating long token or currency totals. */
    private void pair(Metric left, Metric right) {
        LinearLayout row = u.add(content, u.row(), M, W);
        u.pad(row, 6, 5);
        metric(row, left.name(), left.value());
        metric(row, right.name(), right.value());
    }

    /** Each value can wrap independently at large system font sizes. */
    private void metric(LinearLayout parent, String name, String value) {
        LinearLayout col = u.add(parent, u.col(), 0, W, 1);
        u.add(col, u.text(name, 12, u.muted, false), M, W);
        u.gap(col, 3);
        u.add(col, u.text(value, 15, u.ink, true), M, W);
    }

    /** Show the latest period first in view. Tapping any bar reads its exact total. */
    private void chart(List<UsageReport.Bucket> buckets) {
        title("Token 趋势");
        TextView selected = u.add(content, u.text("", 13, u.accent, true), M, W);
        u.pad(selected, 6, 0);
        HorizontalScrollView scroll = u.add(content, new HorizontalScrollView(u.a), M, W);
        scroll.setFillViewport(true);
        LinearLayout bars = u.row();
        bars.setGravity(Gravity.BOTTOM);
        scroll.addView(bars, new FrameLayout.LayoutParams(W, W));
        long max = buckets.stream().mapToLong(UsageReport.Bucket::tokens).max().getAsLong();
        for (UsageReport.Bucket bucket : buckets) {
            int height = max == 0 ? 0 : (int) Math.round((double) BAR_HEIGHT * bucket.tokens() / max);
            LinearLayout column = bar(bars, bucket, height);
            column.setOnClickListener(v -> selectBar(column, selected, bucket));
        }
        int last = buckets.size() - 1;
        selectBar((LinearLayout) bars.getChildAt(last), selected, buckets.get(last));
        scroll.post(() -> scroll.scrollTo(bars.getWidth(), 0));
    }

    /** Scale each bar against the highest bucket, keeping zero values empty. */
    private LinearLayout bar(LinearLayout bars, UsageReport.Bucket bucket, int height) {
        LinearLayout column = u.add(bars, u.col(), BUCKET_WIDTH, W, 1);
        column.setGravity(Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        column.setMinimumHeight(u.dp(BAR_HEIGHT + 28));
        column.setContentDescription(bucket.label() + "，" + number(bucket.tokens()) + " Token");
        int size = bucket.tokens() > 0 ? Math.max(1, height) : 0;
        View fill = u.add(column, new View(u.a), 20, size);
        fill.setBackground(u.shape(u.accent, 5, 0));
        fill.setAlpha(.42f);
        u.gap(column, 5);
        u.add(column, u.label(bucket.label(), 11, u.muted, false), W, W);
        return column;
    }

    /** Update the highlight and accessible value without rebuilding the chart. */
    private void selectBar(LinearLayout column, TextView selected, UsageReport.Bucket bucket) {
        if (selected.getTag() instanceof View old) old.setAlpha(.42f);
        View fill = column.getChildAt(0);
        selected.setTag(fill);
        fill.setAlpha(1f);
        selected.setText(u.a.getString(R.string.usage_bucket, bucket.label(), number(bucket.tokens())));
    }

    /** Reuse the same report when switching grouping dimensions. */
    private void breakdown(UsageReport report) {
        title("用量明细");
        LinearLayout tabs = u.add(content, u.row(), M, W);
        tabs.setBackground(u.shape(u.soft, 16, 0));
        u.pad(tabs, 3, 3);
        LinearLayout rows = u.add(content, u.col(), M, W);
        List<List<UsageReport.Row>> groups = java.util.Arrays.asList(report.models, report.providers, report.agents);
        String[] titles = {"模型", "供应商", "Agent"};
        for (int i = 0; i < titles.length; i++) {
            List<UsageReport.Row> group = groups.get(i);
            TextView button = tab(tabs, titles[i], i == 0);
            button.setOnClickListener(v -> {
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

    /** Render all groups in the same order as the host dashboard. */
    private void groupRows(LinearLayout rows, List<UsageReport.Row> groups) {
        rows.removeAllViews();
        for (UsageReport.Row group : groups) {
            LinearLayout row = u.add(rows, u.row(), M, W);
            u.pad(row, 6, 12);
            LinearLayout info = u.add(row, u.col(), 0, W, 1);
            u.add(info, u.text(group.name(), 14, u.ink, true), M, W);
            u.gap(info, 3);
            u.add(info, u.text(group.detail(), 12, u.muted, false), M, W);
            u.gap(row, 6);
            u.add(row, u.text(number(group.tokens()), 14, u.ink, true), W, W);
        }
    }

    private void title(String value) {
        TextView label = u.add(content, u.text(value, 16, u.ink, true), M, W);
        u.pad(label, 6, 18, 0, 8);
    }

    private void note(String value, int color) {
        TextView text = u.add(content, u.text(value, 13, color, false), M, W);
        u.pad(text, 6, 10);
    }
}
